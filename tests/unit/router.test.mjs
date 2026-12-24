import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createHachimiAcpRouter } from '../../packages/dsh-hachimi/router.mjs';
import {
  queryHachimiQuota,
  queryHachimiSessions,
  resolveEffectiveGemAccount,
} from '../../packages/dsh-hachimi/quota.mjs';
import { createSessionStore } from '../../packages/dsh-hachimi/session.mjs';
import {
  launchGem,
  readActiveAccount,
  writeActiveAccount,
  writeGemAuth,
} from '../../packages/gem-runtime/index.ts';

function createMockHarness({ runnerFactory, quotaFn, sessionsFn, config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-router-'));
  const sessionStore = createSessionStore(join(dir, 'sessions'));

  let clientInCtrl;
  const clientToAgent = new ReadableStream({
    start(c) {
      clientInCtrl = c;
    },
  });

  const receivedByClient = [];
  const clientWaiters = [];
  const agentToClient = new WritableStream({
    write(msg) {
      receivedByClient.push(msg);
      for (let i = clientWaiters.length - 1; i >= 0; i--) {
        if (clientWaiters[i].pred(msg)) {
          const w = clientWaiters.splice(i, 1)[0];
          w.resolve(msg);
        }
      }
    },
  });

  const router = createHachimiAcpRouter({
    wire: { readable: clientToAgent, writable: agentToClient },
    config: { hachimiRoot: join(dir, 'hachimi-root'), permissionMode: 'ask', ...config },
    sessionStore,
    runnerFactory,
    quotaFn,
    sessionsFn,
    cancelDrainMs: 200,
  });

  // Minimal fake downstream dsh-acp loop
  const dshWriter = router.writable.getWriter();
  const dshReceived = [];
  const dshModels = new Map();
  (async () => {
    const reader = router.readable.getReader();
    try {
      while (true) {
        const { done, value: msg } = await reader.read();
        if (done) break;
        dshReceived.push(msg);
        if (msg.method === 'initialize') {
          await dshWriter.write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { promptCapabilities: { image: false } },
            },
          });
        } else if (msg.method === 'session/new') {
          const sid = 'sess-mock-1';
          dshModels.set(sid, '["hachimi","carbon"]');
          await dshWriter.write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: sid,
              configOptions: [
                { id: 'model', currentValue: '["hachimi","carbon"]' },
                { id: 'reasoning_effort', currentValue: 'high' },
              ],
            },
          });
        } else if (msg.method === 'session/resume') {
          const sid = msg.params.sessionId;
          await dshWriter.write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                { id: 'model', currentValue: dshModels.get(sid) || '["hachimi","carbon"]' },
                { id: 'reasoning_effort', currentValue: 'medium' },
              ],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          const sid = msg.params.sessionId;
          if (msg.params.configId === 'model') dshModels.set(sid, msg.params.value);
          await dshWriter.write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                { id: 'model', currentValue: dshModels.get(sid) || '["hachimi","carbon"]' },
                { id: 'reasoning_effort', currentValue: msg.params.configId === 'reasoning_effort' ? msg.params.value : 'high' },
              ],
            },
          });
        } else if (msg.method === 'session/close') {
          await dshWriter.write({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }
    } catch {}
  })();

  function send(msg) {
    clientInCtrl.enqueue(msg);
  }

  function waitFor(pred, timeoutMs = 3000) {
    const existing = receivedByClient.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for ACP message')), timeoutMs);
      clientWaiters.push({
        pred,
        resolve(m) {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  async function cleanup() {
    try {
      clientInCtrl.close();
    } catch {}
    await router.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }

  return { send, waitFor, receivedByClient, dshReceived, sessionStore, router, cleanup };
}

describe('router.mjs: lifecycle, cancellation, stale frame drop, /hachimi-quota, and errors', () => {
  it('patches initialize capabilities, translates session/load, and handles /hachimi-quota without calling startTurn', async () => {
    let startTurnCalls = 0;
    const h = createMockHarness({
      runnerFactory: () => ({
        startTurn: async () => {
          startTurnCalls++;
        },
        close: () => {},
      }),
      quotaFn: async ({ force }) => ({
        ok: true,
        text: `### Hachimi Gemini Quota\n- Force: ${force}\n- 5h: 12%`,
      }),
    });

    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      const initRes = await h.waitFor((m) => m.id === 1);
      assert.equal(initRes.result.agentCapabilities.promptCapabilities.image, true);
      assert.equal(initRes.result.agentCapabilities.loadSession, true);

      h.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const newRes = await h.waitFor((m) => m.id === 2);
      const sid = newRes.result.sessionId;

      // /hachimi-quota should emit formatted quota and NEVER call runner.startTurn
      h.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-quota --force' }] },
      });
      const qRes = await h.waitFor((m) => m.id === 3);
      assert.equal(qRes.result.stopReason, 'end_turn');
      assert.equal(startTurnCalls, 0);
      const quotaChunk = h.receivedByClient.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('Hachimi Gemini Quota'),
      );
      assert.ok(quotaChunk);
      assert.match(quotaChunk.params.update.content.text, /Force: true/);

      // session/load translates to session/resume downstream
      h.send({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId: sid, cwd: '/tmp', mcpServers: [] } });
      const loadRes = await h.waitFor((m) => m.id === 4);
      assert.ok(Array.isArray(loadRes.result.configOptions));
      assert.ok(h.dshReceived.some((m) => m.id === 4 && m.method === 'session/resume'));
    } finally {
      await h.cleanup();
    }
  });

  it('cancels mid-turn cleanly, invokes softInterrupt, suppresses late trailing chunks, and surfaces turn errors', async () => {
    let interruptCount = 0;
    let savedOnEvent = null;
    const h = createMockHarness({
      runnerFactory: ({ onEvent }) => {
        savedOnEvent = onEvent;
        return {
          async startTurn(env) {
            const text = env.message.content[0].text;
            if (text === 'slow') {
              onEvent({ type: 'text_delta', delta: 'chunk-1' });
            } else if (text === 'fail') {
              onEvent({ type: 'result', is_error: true, errors: ['Gemini: upstream quota exceeded'] });
            }
          },
          async softInterrupt() {
            interruptCount++;
            // Simulate a late rogue chunk arriving during/after interrupt
            savedOnEvent({ type: 'text_delta', delta: 'STALE_CHUNK_MUST_BE_DROPPED' });
            return true;
          },
          close() {},
        };
      },
    });

    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const sid = (await h.waitFor((m) => m.id === 1)).result.sessionId;

      h.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'slow' }] },
      });
      await h.waitFor((m) => m.method === 'session/update' && m.params?.update?.content?.text === 'chunk-1');

      // Send session/cancel mid-turn
      h.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } });
      const cancelRes = await h.waitFor((m) => m.id === 2);
      assert.equal(cancelRes.result.stopReason, 'cancelled');
      assert.equal(interruptCount, 1);

      // Emit another stale chunk after cancellation
      savedOnEvent({ type: 'text_delta', delta: 'ANOTHER_STALE_CHUNK' });
      await new Promise((r) => setTimeout(r, 30));
      const allTexts = h.receivedByClient
        .filter((m) => m.method === 'session/update')
        .map((m) => m.params?.update?.content?.text || '');
      assert.equal(allTexts.includes('STALE_CHUNK_MUST_BE_DROPPED'), false);
      assert.equal(allTexts.includes('ANOTHER_STALE_CHUNK'), false);

      // Error surfacing
      h.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'fail' }] },
      });
      const errRes = await h.waitFor((m) => m.id === 3);
      assert.ok(errRes.error);
      assert.match(errRes.error.message, /upstream quota exceeded/);
    } finally {
      await h.cleanup();
    }
  });

  it('routes session/request_permission over ACP wire and handles allow vs deny', async () => {
    const toolOutcomes = [];
    const h = createMockHarness({
      runnerFactory: ({ onEvent, beforeToolExecute }) => ({
        async startTurn(env) {
          const cmd = env.message.content[0].text;
          onEvent({ type: 'tool_start', callId: 'call_perm_1', name: 'run_command', args: { CommandLine: cmd } });
          const decision = await beforeToolExecute({
            callId: 'call_perm_1',
            name: 'run_command',
            args: { CommandLine: cmd },
            cwd: '/tmp',
          });
          toolOutcomes.push(decision);
          onEvent({
            type: 'tool_end',
            callId: 'call_perm_1',
            name: 'run_command',
            ok: decision.allowed,
            result: decision.allowed ? { stdout: 'executed' } : undefined,
            error: decision.allowed ? undefined : decision.reason,
          });
          onEvent({ type: 'result', is_error: false });
        },
        close() {},
      }),
    });

    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const sid = (await h.waitFor((m) => m.id === 1)).result.sessionId;

      // Turn 1: Deny
      h.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'rm -rf /tmp/nope' }] },
      });
      const permReq1 = await h.waitFor((m) => m.method === 'session/request_permission');
      assert.equal(permReq1.params.toolCall.toolCallId, 'call_perm_1');
      h.send({ jsonrpc: '2.0', id: permReq1.id, result: { outcome: { outcome: 'selected', optionId: 'reject-once' } } });
      const res1 = await h.waitFor((m) => m.id === 2);
      assert.equal(res1.result.stopReason, 'end_turn');
      assert.equal(toolOutcomes[0].allowed, false);

      // Turn 2: Allow
      h.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'echo hello' }] },
      });
      const permReq2 = await h.waitFor((m) => m.method === 'session/request_permission' && m.id !== permReq1.id);
      h.send({ jsonrpc: '2.0', id: permReq2.id, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
      const res2 = await h.waitFor((m) => m.id === 3);
      assert.equal(res2.result.stopReason, 'end_turn');
      assert.equal(toolOutcomes[1].allowed, true);
    } finally {
      await h.cleanup();
    }
  });

  it('handles /hachimi-account list & use with zero Gemini turns, preserves running turns, and applies resolution precedence', async () => {
    const hachimiRoot = mkdtempSync(join(tmpdir(), 'hachimi-acct-router-'));
    const launchedAccounts = [];
    let closedRunners = 0;
    let savedOnEvent = null;
    let startTurnCalls = 0;
    const quotaAccountsSeen = [];

    writeGemAuth(hachimiRoot, 'alice@example.com', {
      account: 'alice@example.com',
      egressId: 'eg-alice',
      deviceId: 'dev-alice',
      access_token: 'SECRET_TOKEN_ALICE_DO_NOT_LEAK',
      refresh_token: 'SECRET_REFRESH_ALICE_DO_NOT_LEAK',
      expires_at: Date.now() + 3600_000,
    });
    writeGemAuth(hachimiRoot, 'bob@example.com', {
      account: 'bob@example.com',
      egressId: 'eg-bob',
      deviceId: 'dev-bob',
      access_token: 'SECRET_TOKEN_BOB_DO_NOT_LEAK',
      refresh_token: 'SECRET_REFRESH_BOB_DO_NOT_LEAK',
      expires_at: Date.now() + 7200_000,
    });

    // active-account.json should override config.account
    writeActiveAccount(hachimiRoot, 'alice@example.com');

    const h = createMockHarness({
      config: { hachimiRoot, account: 'cfg-fallback@example.com' },
      runnerFactory: ({ officialAuth, onEvent }) => {
        launchedAccounts.push(officialAuth.accountEmail);
        savedOnEvent = onEvent;
        return {
          async startTurn(env) {
            startTurnCalls++;
            const text = env.message.content[0].text;
            if (text === 'slow-turn') {
              onEvent({ type: 'text_delta', delta: 'working-on-alice' });
            } else {
              onEvent({ type: 'text_delta', delta: `reply-from-${officialAuth.accountEmail}` });
              onEvent({ type: 'result', is_error: false });
            }
          },
          close() {
            closedRunners++;
          },
        };
      },
      quotaFn: async ({ account }) => {
        quotaAccountsSeen.push(account);
        return { ok: true, text: `### Hachimi Gemini Quota\n- Account: \`${account}\`` };
      },
    });

    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const sid = (await h.waitFor((m) => m.id === 1)).result.sessionId;

      // 1. /hachimi-account list -> zero Gemini turns, shows both accounts & active flag, leaks zero tokens
      h.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-account' }] },
      });
      const listRes = await h.waitFor((m) => m.id === 2);
      assert.equal(listRes.result.stopReason, 'end_turn');
      assert.equal(startTurnCalls, 0);
      const listMsg = h.receivedByClient.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('### Hachimi Accounts'),
      );
      assert.ok(listMsg);
      assert.match(listMsg.params.update.content.text, /alice@example\.com.*\(active\)/);
      assert.match(listMsg.params.update.content.text, /bob@example\.com/);
      assert.match(listMsg.params.update.content.text, /eg-alice/);
      assert.equal(listMsg.params.update.content.text.includes('SECRET_TOKEN'), false);
      assert.equal(listMsg.params.update.content.text.includes('SECRET_REFRESH'), false);

      // 2. /hachimi-quota with no explicit account resolves active-account.json over config.account
      h.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-quota' }] },
      });
      await h.waitFor((m) => m.id === 3);
      assert.equal(quotaAccountsSeen[0], 'alice@example.com');

      // Explicit per-turn override wins over active-account.json
      h.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-quota bob@example.com' }] },
      });
      await h.waitFor((m) => m.id === 4);
      assert.equal(quotaAccountsSeen[1], 'bob@example.com');

      // 3. /hachimi-account use nonexistent fails gracefully without modifying active-account.json
      h.send({
        jsonrpc: '2.0',
        id: 5,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-account use ghost@example.com' }] },
      });
      const badUseRes = await h.waitFor((m) => m.id === 5);
      assert.equal(badUseRes.result.stopReason, 'end_turn');
      assert.equal(readActiveAccount(hachimiRoot), 'alice@example.com');
      assert.equal(startTurnCalls, 0);

      // 4. Start a running turn on alice@example.com, then switch via /hachimi-account use bob@example.com mid-turn
      h.send({
        jsonrpc: '2.0',
        id: 6,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'slow-turn' }] },
      });
      await h.waitFor((m) => m.method === 'session/update' && m.params?.update?.content?.text === 'working-on-alice');
      assert.deepEqual(launchedAccounts, ['alice@example.com']);

      h.send({
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-account use bob@example.com' }] },
      });
      const switchRes = await h.waitFor((m) => m.id === 7);
      assert.equal(switchRes.result.stopReason, 'end_turn');
      assert.equal(readActiveAccount(hachimiRoot), 'bob@example.com');
      assert.equal(closedRunners, 0, 'must not kill running runner during mid-turn account switch');
      const switchUpdate = h.receivedByClient.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('Hachimi Active Account Updated'),
      );
      assert.ok(switchUpdate);
      assert.match(switchUpdate.params.update.content.text, /new turns and new sessions/i);

      // Finish the running turn on alice@example.com cleanly
      savedOnEvent({ type: 'result', is_error: false });
      const turn1Res = await h.waitFor((m) => m.id === 6);
      assert.equal(turn1Res.result.stopReason, 'end_turn');

      // 5. Next turn rotates the idle runner and runs on bob@example.com
      h.send({
        jsonrpc: '2.0',
        id: 8,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'next-turn' }] },
      });
      const turn2Res = await h.waitFor((m) => m.id === 8);
      assert.equal(turn2Res.result.stopReason, 'end_turn');
      assert.equal(closedRunners, 1);
      assert.deepEqual(launchedAccounts, ['alice@example.com', 'bob@example.com']);
      assert.ok(
        h.receivedByClient.some(
          (m) => m.method === 'session/update' && m.params?.update?.content?.text === 'reply-from-bob@example.com',
        ),
      );

      // 6. Direct quota.mjs precedence verification
      assert.equal(
        resolveEffectiveGemAccount({ root: hachimiRoot, configAccount: 'cfg@example.com' }),
        'bob@example.com',
      );
      const probed = [];
      const qRes = await queryHachimiQuota({
        root: hachimiRoot,
        configAccount: 'cfg@example.com',
        probeFn: async (acct) => {
          probed.push(acct);
          return { ok: true, tier: 'ultra', reading: { status: 'allowed', unifiedWindows: {} } };
        },
      });
      assert.equal(qRes.ok, true);
      assert.equal(probed[0], 'bob@example.com');
    } finally {
      await h.cleanup();
      rmSync(hachimiRoot, { recursive: true, force: true });
    }
  });

  it('persists gemConvId across processes via real launchGem and streams status/thoughts as agent_thought_chunk with messageId', async () => {
    const sharedDir = mkdtempSync(join(tmpdir(), 'hachimi-persist-e2e-'));
    const stateDir = join(sharedDir, 'sessions');
    const hachimiRoot = join(sharedDir, 'hachimi-root');
    writeGemAuth(hachimiRoot, 'persist@example.com', {
      account: 'persist@example.com',
      egressId: 'test-egress',
      refreshToken: 'dummy-refresh',
      accessToken: 'dummy-access',
      expiresAt: Date.now() + 3600_000,
    });
    writeActiveAccount(hachimiRoot, 'persist@example.com');

    const observedRunTurnOpts = [];
    const makeRunnerFactory = () => (opts) =>
      launchGem({
        ...opts,
        runTurnImpl: async (turnOpts) => {
          observedRunTurnOpts.push({
            conversationId: turnOpts.conversationId,
            parentRequestId: turnOpts.parentRequestId,
            parentResponseId: turnOpts.parentResponseId,
          });
          turnOpts.onEvent?.({
            type: 'conversation_id',
            conversationId: 'c_persisted_e2e',
            requestId: 'r_persisted_1',
            responseId: '',
          });
          turnOpts.onEvent?.({
            type: 'status',
            title: 'Diagnostics',
            subtitle: 'Running local probe',
            narration: 'Checking directory status before executing tool',
            goalStepText: 'Inspect target directory',
            goalStepStatus: 1,
            text: 'Checking directory status before executing tool',
            toolLabel: '',
          });
          turnOpts.onEvent?.({ type: 'tool_start', callId: 'c_tool_1', name: 'run_command', args: { CommandLine: 'echo ok' } });
          turnOpts.onEvent?.({ type: 'tool_end', callId: 'c_tool_1', name: 'run_command', ok: true, result: { stdout: 'ok\n' } });
          turnOpts.onEvent?.({ type: 'thinking', delta: 'Tool succeeded, drafting summary.', full: 'Tool succeeded, drafting summary.', header: '' });
          turnOpts.onEvent?.({ type: 'text_delta', delta: 'Done!', full: 'Done!' });
          return {
            text: 'Done!',
            thoughts: 'Tool succeeded, drafting summary.',
            conversationId: 'c_persisted_e2e',
            requestId: 'r_persisted_1',
            responseId: 'rc_persisted_1',
            model: 'Neon High',
            exitIp: '203.0.113.10',
            toolConsents: [],
          };
        },
      });

    // Helper to spin up a fresh router against the SAME persistent stateDir (simulating process restart)
    const startRouter = () => {
      let inCtrl;
      const readable = new ReadableStream({ start(c) { inCtrl = c; } });
      const received = [];
      const waiters = [];
      const writable = new WritableStream({
        write(msg) {
          received.push(msg);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(msg)) waiters.splice(i, 1)[0].resolve(msg);
          }
        },
      });
      const store = createSessionStore(stateDir);
      const router = createHachimiAcpRouter({
        wire: { readable, writable },
        config: { hachimiRoot, permissionMode: 'ask' },
        sessionStore: store,
        runnerFactory: makeRunnerFactory(),
      });
      const dshWriter = router.writable.getWriter();
      (async () => {
        const reader = router.readable.getReader();
        try {
          while (true) {
            const { done, value: msg } = await reader.read();
            if (done) break;
            if (msg.method === 'session/new') {
              await dshWriter.write({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'sess-e2e-persist',
                  configOptions: [
                    { id: 'model', currentValue: '["hachimi","neon"]' },
                    { id: 'reasoning_effort', currentValue: 'high' },
                  ],
                },
              });
            } else if (msg.method === 'session/resume') {
              await dshWriter.write({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  configOptions: [
                    { id: 'model', currentValue: '["hachimi","neon"]' },
                    { id: 'reasoning_effort', currentValue: 'high' },
                  ],
                },
              });
            }
          }
        } catch {}
      })();
      const waitFor = (pred, timeoutMs = 4000) => {
        const existing = received.find(pred);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for ACP response')), timeoutMs);
          waiters.push({ pred, resolve(m) { clearTimeout(timer); resolve(m); } });
        });
      };
      return {
        send: (m) => inCtrl.enqueue(m),
        waitFor,
        received,
        store,
        close: async () => { try { inCtrl.close(); } catch {} await router.closeAll(); },
      };
    };

    const proc1 = startRouter();
    let proc2 = null;
    try {
      proc1.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: sharedDir, mcpServers: [] } });
      await proc1.waitFor((m) => m.id === 1);

      proc1.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: 'sess-e2e-persist', prompt: [{ type: 'text', text: 'first turn' }] },
      });
      const r1 = await proc1.waitFor((m) => m.id === 2);
      assert.equal(r1.result.stopReason, 'end_turn');

      // Verify ACP updates include agent_thought_chunk with messageId before and after tool_call
      const updates = proc1.received
        .filter((m) => m.method === 'session/update')
        .map((m) => m.params.update);
      const thoughts = updates.filter((u) => u.sessionUpdate === 'agent_thought_chunk');
      assert.ok(thoughts.length >= 2, `expected >=2 agent_thought_chunk updates, got ${thoughts.length}`);
      for (const th of thoughts) {
        assert.ok(typeof th.messageId === 'string' && th.messageId.length > 0, 'agent_thought_chunk must carry messageId');
      }
      assert.match(thoughts[0].content.text, /Checking directory status/);
      assert.match(thoughts.at(-1).content.text, /Tool succeeded, drafting summary/);

      // Verify gemConvId, lastReqId, lastRespId persisted in sessionStore JSON on disk!
      const saved = proc1.store.get('sess-e2e-persist');
      assert.equal(saved.gemConvId, 'c_persisted_e2e');
      assert.equal(saved.lastReqId, 'r_persisted_1');
      assert.equal(saved.lastRespId, 'rc_persisted_1');

      await proc1.close();

      // Simulate a fresh process: delete gem-sessions.json to prove stateDir alone restores cross-process!
      rmSync(join(hachimiRoot, 'gem-sessions.json'), { force: true });

      proc2 = startRouter();
      proc2.send({
        jsonrpc: '2.0',
        id: 10,
        method: 'session/load',
        params: { sessionId: 'sess-e2e-persist', cwd: sharedDir, mcpServers: [] },
      });
      await proc2.waitFor((m) => m.id === 10);

      proc2.send({
        jsonrpc: '2.0',
        id: 11,
        method: 'session/prompt',
        params: { sessionId: 'sess-e2e-persist', prompt: [{ type: 'text', text: 'second turn after restart' }] },
      });
      const r2 = await proc2.waitFor((m) => m.id === 11);
      assert.equal(r2.result.stopReason, 'end_turn');

      assert.equal(observedRunTurnOpts.length, 2);
      assert.deepEqual(observedRunTurnOpts[1], {
        conversationId: 'c_persisted_e2e',
        parentRequestId: 'r_persisted_1',
        parentResponseId: 'rc_persisted_1',
      });
    } finally {
      await proc1.close().catch(() => {});
      if (proc2) await proc2.close().catch(() => {});
      rmSync(sharedDir, { recursive: true, force: true });
    }
  });

  it('handles /hachimi-sessions [--account <email>] with zero Gemini turns even on non-hachimi models', async () => {
    let startTurnCalls = 0;
    const seenSessionCalls = [];
    const h = createMockHarness({
      runnerFactory: () => ({
        startTurn: async () => {
          startTurnCalls++;
        },
        close: () => {},
      }),
      sessionsFn: async (opts) => {
        seenSessionCalls.push(opts);
        return {
          ok: true,
          account: opts.account || 'default@example.com',
          text: [
            '### Hachimi Cross-Device Sessions',
            `- Account: \`${opts.account || 'default@example.com'}\``,
            '- Total cloud conversations: **120** (agent: `90`, chat: `30`)',
            '- Cross-device active (in-progress): **3** (`list_conversation_turns_completeness`, checked `4/4`)',
            '- Registered devices: **2** — `mac-a`, `mac-b`',
          ].join('\n'),
        };
      },
    });

    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const newRes = await h.waitFor((m) => m.id === 1);
      const sid = newRes.result.sessionId;

      // Switch to a non-hachimi model to verify /hachimi-sessions still intercepts cleanly
      h.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/set_config_option',
        params: { sessionId: sid, configId: 'model', value: '["deepseek-account","deepseek-v4-pro"]' },
      });
      await h.waitFor((m) => m.id === 2);

      h.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-sessions --account custom@example.com' }] },
      });
      const sRes = await h.waitFor((m) => m.id === 3);
      assert.equal(sRes.result.stopReason, 'end_turn');
      assert.equal(startTurnCalls, 0);
      assert.equal(seenSessionCalls.length, 1);
      assert.equal(seenSessionCalls[0].account, 'custom@example.com');

      const chunk = h.receivedByClient.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('Hachimi Cross-Device Sessions'),
      );
      assert.ok(chunk);
      assert.match(chunk.params.update.content.text, /custom@example\.com/);
      assert.match(chunk.params.update.content.text, /Total cloud conversations: \*\*120\*\*/);
    } finally {
      await h.cleanup();
    }
  });

  it('queryHachimiSessions formats sessions + devices and degrades gracefully when devices lookup fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hachimi-sessions-quota-'));
    try {
      writeGemAuth(root, 'ops@example.com', {
        account: 'ops@example.com',
        access_token: 'tok-a',
        refresh_token: 'tok-r',
        egressId: 'eg-ops',
      });

      const res = await queryHachimiSessions({
        root,
        account: 'ops@example.com',
        listConversationsFn: async () => ({
          ok: true,
          account: 'ops@example.com',
          egressId: 'eg-ops',
          exitIp: '203.0.113.5',
          totalCount: 55,
          agentCount: 40,
          chatCount: 15,
          truncated: true,
          activeCount: 2,
          activeCheckMethod: 'list_conversation_turns_completeness',
          activeCheckedCount: 3,
          activeCandidateCount: 3,
          recentActiveCount: 3,
          recentWindowMs: 600000,
          sessions: [
            { cid: 'c_1', title: 'Task One', updatedAtMs: 1798124900000, status: 'in_progress', responseId: 'rc_1', deviceHost: 'mac-ops' },
            { cid: 'c_2', title: 'Task Two', updatedAtMs: 1798124800000, status: 'complete', responseId: 'rc_2' },
          ],
        }),
        listDevicesFn: async () => {
          throw new Error('devices RPC unavailable');
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.account, 'ops@example.com');
      assert.match(res.text, /\*\*55\+\*\*/);
      assert.match(res.text, /Cross-device active \(in-progress\): \*\*2\*\*/);
      assert.match(res.text, /Recently active \(10m\): \*\*3\*\*/);
      assert.match(res.text, /Registered devices: unavailable \(devices RPC unavailable\)/);
      assert.match(res.text, /`\[in_progress\]` \*\*Task One\*\*/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
