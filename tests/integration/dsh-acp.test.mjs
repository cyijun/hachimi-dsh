import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const DSH_HACHIMI_ENTRY = join(REPO_ROOT, 'packages', 'dsh-hachimi', 'index.mjs');
const GEM_RUNTIME_ENTRY = join(REPO_ROOT, 'packages', 'gem-runtime', 'index.ts');
const DSH_BIN = join(homedir(), '.local', 'bin', 'dsh');

function startAcpClient({ patchFile, cwd, homeDir, dshHome, extraEnv = {} }) {
  const proc = spawn(DSH_BIN, ['acp', '--patch', patchFile], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: homeDir,
      DSH_HOME: dshHome,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stderrLines = [];
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => stderrLines.push(chunk));

  const messages = [];
  const waiters = [];
  const rl = createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const w = waiters.splice(i, 1)[0];
        w.resolve(msg);
      }
    }
  });

  let nextId = 1;

  function sendRaw(obj) {
    proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  function waitFor(pred, timeoutMs = 15000, fromIndex = 0) {
    for (let i = fromIndex; i < messages.length; i++) {
      if (pred(messages[i])) return Promise.resolve(messages[i]);
    }
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`ACP wait timed out after ${timeoutMs}ms. stderr:\n${stderrLines.join('')}`));
      }, timeoutMs);
      waiters.push({
        pred,
        resolve(m) {
          clearTimeout(timer);
          resolvePromise(m);
        },
      });
    });
  }

  async function call(method, params = {}, timeoutMs = 15000) {
    const id = nextId++;
    sendRaw({ jsonrpc: '2.0', id, method, params });
    const resp = await waitFor((m) => m.id === id && m.method === undefined, timeoutMs);
    if (resp.error) {
      const err = new Error(`ACP error ${resp.error.code}: ${resp.error.message}`);
      err.rpcError = resp.error;
      throw err;
    }
    return resp.result;
  }

  function notify(method, params = {}) {
    sendRaw({ jsonrpc: '2.0', method, params });
  }

  async function stop() {
    rl.close();
    try {
      proc.stdin.end();
    } catch {}
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((r) => {
        const t = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          r();
        }, 3000);
        proc.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  return { proc, messages, stderrLines, sendRaw, waitFor, call, notify, stop };
}

describe('Real DSH 0.3.0-rc.4 ACP integration (isolated temp HOME/DSH_HOME)', () => {
  it('loads production packages/dsh-hachimi/index.mjs directly and advertises hachimi catalog, thought_level, and image capability', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hachimi-dsh-prod-'));
    const dshHome = join(tmp, '.dsh');
    const stateDir = join(tmp, 'hachimi-sessions');
    const workDir = join(tmp, 'work');
    mkdirSync(workDir, { recursive: true });

    const patchFile = join(tmp, 'patch.json');
    writeFileSync(
      patchFile,
      JSON.stringify([
        { id: 'acp', disabled: true },
        {
          insert: [
            {
              id: 'dsh-hachimi-acp',
              name: DSH_HACHIMI_ENTRY,
              inject: ['acpAppStartup'],
              config: {
                provider: 'deepseek-official',
                model: 'deepseek-v4-flash',
                permissionMode: 'ask',
                stateDir,
              },
            },
          ],
        },
      ]),
    );

    const client = startAcpClient({ patchFile, cwd: workDir, homeDir: tmp, dshHome });
    try {
      const init = await client.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      assert.equal(init.agentInfo.name, 'deepseek-harness-acp');
      assert.equal(init.agentCapabilities.promptCapabilities.image, true);
      assert.equal(init.agentCapabilities.loadSession, true);

      const created = await client.call('session/new', { cwd: workDir, mcpServers: [] });
      const sid = created.sessionId;
      assert.ok(sid);

      const modelOpt = created.configOptions.find((o) => o.id === 'model');
      const hachimiGroup = modelOpt.options.find((g) => g.group === 'hachimi');
      assert.ok(hachimiGroup, 'hachimi provider group must be listed');
      assert.deepEqual(
        hachimiGroup.options.map((o) => JSON.parse(o.value)[1]),
        ['neon', 'carbon', 'helium', 'auto'],
      );

      // Selecting hachimi/carbon exposes native reasoning_effort (thought_level)
      const setCarbon = await client.call('session/set_config_option', {
        sessionId: sid,
        configId: 'model',
        value: '["hachimi","carbon"]',
      });
      const effortOpt = setCarbon.configOptions.find((o) => o.id === 'reasoning_effort');
      assert.ok(effortOpt, 'reasoning_effort option must appear for hachimi/carbon');
      assert.equal(effortOpt.category, 'thought_level');
      assert.deepEqual(
        effortOpt.options.map((o) => o.value),
        ['high', 'medium', 'low'],
      );

      // Selecting hachimi/auto omits reasoning_effort
      const setAuto = await client.call('session/set_config_option', {
        sessionId: sid,
        configId: 'model',
        value: '["hachimi","auto"]',
      });
      assert.equal(
        setAuto.configOptions.find((o) => o.id === 'reasoning_effort'),
        undefined,
      );

      await client.call('session/close', { sessionId: sid });
    } finally {
      await client.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('verifies model switching (hachimi <-> control/local), permission allow/deny, cancel, session/load resume, and /hachimi-quota on real DSH 0.3.0-rc.4', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hachimi-dsh-e2e-'));
    const dshHome = join(tmp, '.dsh');
    const stateDir = join(tmp, 'hachimi-sessions');
    const workDir = join(tmp, 'work');
    const traceFile = join(tmp, 'runner-trace.jsonl');
    mkdirSync(workDir, { recursive: true });

    // Test-only harness plugin wrapping production applyHachimiAcp + a test-only control/local adapter
    const harnessPlugin = join(tmp, 'harness-plugin.mjs');
    writeFileSync(
      harnessPlugin,
      `
import { appendFileSync } from 'node:fs';
import { applyHachimiAcp, Config, inject } from ${JSON.stringify(pathToFileURL(DSH_HACHIMI_ENTRY).href)};
import { loadDshDeps } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'packages', 'dsh-hachimi', 'dsh-deps.mjs')).href)};
import { LocalToolRuntime } from ${JSON.stringify(pathToFileURL(GEM_RUNTIME_ENTRY).href)};

const { llm } = await loadDshDeps();
const TRACE = process.env.HACHIMI_E2E_TRACE;
const trace = (entry) => appendFileSync(TRACE, JSON.stringify(entry) + '\\n');

export const name = 'dsh-hachimi-e2e-harness';
export { Config, inject };

export function apply(ctx, config) {
  // Register test-only control/local adapter to exercise real DSH Agent Loop round-trip
  class ControlAdapter extends llm.LlmAdapter {
    providerInfo(provider) {
      return { id: provider, name: 'Control Local' };
    }
    async listModels(provider) {
      return [{ id: 'local', provider, name: 'Control Local' }];
    }
    async resolveModel(provider, id) {
      return { provider, id, name: 'Control Local' };
    }
    async *stream(req) {
      if (req.model !== 'local') throw new Error('unexpected DSH model: ' + req.model);
      const text = 'DSH default loop reply';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: 'stop' };
    }
  }
  ctx.llm.registerAdapter(['control'], new ControlAdapter());

  const runnerFactory = ({ sessionId, cwd, model, resume, officialAuth, beforeToolExecute, onEvent }) => {
    let curModel = officialAuth?.gemModel || model || 'neon';
    let curEffort = officialAuth?.gemEffort || 'high';
    let activeCancelled = false;
    let activeTimer = null;

    trace({ event: 'runner_created', sessionId, cwd, model: curModel, effort: curEffort, resume });

    const rt = new LocalToolRuntime({
      cwd,
      beforeToolExecute,
      onEvent(ev) {
        onEvent(ev);
      },
    });

    return {
      async applyLive(opts) {
        if (opts?.gemModel) curModel = opts.gemModel;
        if (opts?.gemEffort) curEffort = opts.gemEffort;
        return { ok: true, model: curModel, label: curModel, effort: curEffort, effortLabel: curEffort };
      },
      async startTurn(env) {
        activeCancelled = false;
        const text = env.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\\n').trim();
        trace({ event: 'startTurn', sessionId, model: curModel, effort: curEffort, text });

        // Persist Janus conversation identity
        onEvent({
          type: 'conversation_id',
          conversationId: 'c_janus_' + sessionId.slice(0, 8),
          requestId: 'r_req_1',
          responseId: 'rc_resp_1',
        });

        if (text.startsWith('WRITE:')) {
          const fileName = text.slice('WRITE:'.length).trim();
          const res = await rt.execute('write_to_file', {
            TargetFile: fileName,
            Content: 'written-by-hachimi:' + curModel,
          });
          onEvent({ type: 'text_delta', delta: res.ok ? 'write_ok' : 'write_denied:' + res.error });
          onEvent({ type: 'result', is_error: false });
          return;
        }

        if (text === 'SLOW_CANCEL') {
          onEvent({ type: 'text_delta', delta: 'slow-start' });
          activeTimer = setTimeout(() => {
            if (!activeCancelled) {
              onEvent({ type: 'text_delta', delta: 'STALE_AFTER_CANCEL' });
              onEvent({ type: 'result', is_error: false });
            }
          }, 5000);
          return;
        }

        onEvent({ type: 'text_delta', delta: 'hachimi:' + curModel + ':' + curEffort + ':' + text });
        onEvent({ type: 'result', is_error: false });
      },
      async softInterrupt() {
        activeCancelled = true;
        if (activeTimer) clearTimeout(activeTimer);
        trace({ event: 'softInterrupt', sessionId });
        // Emit a rogue late chunk to prove router suppresses trailing chunks
        onEvent({ type: 'text_delta', delta: 'ROGUE_TRAILING_CHUNK' });
        return true;
      },
      close() {
        if (activeTimer) clearTimeout(activeTimer);
        rt.cleanup();
      },
    };
  };

  const quotaFn = async ({ account, force }) => {
    trace({ event: 'quota_called', account, force });
    return {
      ok: true,
      text: '### Hachimi Gemini Quota\\n- 5-hour window: **18%** used\\n- 7-day window: **9%** used',
    };
  };

  return applyHachimiAcp(ctx, config, { runnerFactory, quotaFn });
}
`,
    );

    const patchFile = join(tmp, 'patch.json');
    writeFileSync(
      patchFile,
      JSON.stringify([
        { id: 'acp', disabled: true },
        {
          insert: [
            {
              id: 'dsh-hachimi-e2e',
              name: harnessPlugin,
              inject: ['acpAppStartup'],
              config: {
                provider: 'deepseek-official',
                model: 'deepseek-v4-flash',
                permissionMode: 'ask',
                stateDir,
              },
            },
          ],
        },
      ]),
    );

    const client1 = startAcpClient({
      patchFile,
      cwd: workDir,
      homeDir: tmp,
      dshHome,
      extraEnv: { HACHIMI_E2E_TRACE: traceFile },
    });

    let sid;
    try {
      const init = await client1.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      assert.equal(init.agentInfo.name, 'deepseek-harness-acp');
      assert.equal(init.agentCapabilities.promptCapabilities.image, true);

      // (1) List hachimi (4 models) + control (1 model)
      const created = await client1.call('session/new', { cwd: workDir, mcpServers: [] });
      sid = created.sessionId;
      const modelOpt = created.configOptions.find((o) => o.id === 'model');
      const groups = Object.fromEntries(modelOpt.options.map((g) => [g.group, g.options.map((o) => JSON.parse(o.value)[1])]));
      assert.deepEqual(groups.hachimi, ['neon', 'carbon', 'helium', 'auto']);
      assert.deepEqual(groups.control, ['local']);

      // (2) Same-session round-trip switching: hachimi/carbon -> control/local -> hachimi/neon
      await client1.call('session/set_config_option', {
        sessionId: sid,
        configId: 'model',
        value: '["hachimi","carbon"]',
      });
      const idx1 = client1.messages.length;
      const r1 = await client1.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'hello1' }],
      });
      assert.equal(r1.stopReason, 'end_turn');
      const t1 = client1.messages
        .slice(idx1)
        .filter((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk')
        .map((m) => m.params.update.content.text)
        .join('');
      assert.equal(t1, 'hachimi:carbon:high:hello1');

      await client1.call('session/set_config_option', {
        sessionId: sid,
        configId: 'model',
        value: '["control","local"]',
      });
      const idx2 = client1.messages.length;
      const r2 = await client1.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'hello2' }],
      });
      assert.equal(r2.stopReason, 'end_turn');
      const t2 = client1.messages
        .slice(idx2)
        .filter((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk')
        .map((m) => m.params.update.content.text)
        .join('');
      assert.equal(t2, 'DSH default loop reply');

      await client1.call('session/set_config_option', {
        sessionId: sid,
        configId: 'model',
        value: '["hachimi","neon"]',
      });
      await client1.call('session/set_config_option', {
        sessionId: sid,
        configId: 'reasoning_effort',
        value: 'medium',
      });
      const idx3 = client1.messages.length;
      const r3 = await client1.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'hello3' }],
      });
      assert.equal(r3.stopReason, 'end_turn');
      const t3 = client1.messages
        .slice(idx3)
        .filter((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk')
        .map((m) => m.params.update.content.text)
        .join('');
      assert.equal(t3, 'hachimi:neon:medium:hello3');

      // (3) Mutating tool call triggers session/request_permission over ACP wire: deny -> blocked, allow -> executed
      const deniedFile = join(workDir, 'denied.txt');
      const denyPromptPromise = client1.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: `WRITE:${deniedFile}` }],
      });
      const permDenyReq = await client1.waitFor((m) => m.method === 'session/request_permission');
      assert.equal(permDenyReq.params.sessionId, sid);
      assert.equal(permDenyReq.params.toolCall.kind, 'edit');
      client1.sendRaw({
        jsonrpc: '2.0',
        id: permDenyReq.id,
        result: { outcome: { outcome: 'selected', optionId: 'reject-once' } },
      });
      const denyRes = await denyPromptPromise;
      assert.equal(denyRes.stopReason, 'end_turn');
      assert.equal(existsSync(deniedFile), false, 'Denied file write must NOT touch disk');

      const allowedFile = join(workDir, 'allowed.txt');
      const allowIdx = client1.messages.length;
      const allowPromptPromise = client1.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: `WRITE:${allowedFile}` }],
      });
      const permAllowReq = await client1.waitFor(
        (m) => m.method === 'session/request_permission',
        15000,
        allowIdx,
      );
      client1.sendRaw({
        jsonrpc: '2.0',
        id: permAllowReq.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
      });
      const allowRes = await allowPromptPromise;
      assert.equal(allowRes.stopReason, 'end_turn');
      assert.equal(readFileSync(allowedFile, 'utf8'), 'written-by-hachimi:neon');

      // (4) session/cancel mid-turn invokes interrupt() and returns cancelled with zero trailing chunks
      const cancelIdx = client1.messages.length;
      const slowPromptPromise = client1.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'SLOW_CANCEL' }],
      });
      await client1.waitFor(
        (m) =>
          m.method === 'session/update' &&
          m.params?.update?.content?.text === 'slow-start',
        15000,
        cancelIdx,
      );
      client1.notify('session/cancel', { sessionId: sid });
      const cancelRes = await slowPromptPromise;
      assert.equal(cancelRes.stopReason, 'cancelled');
      await new Promise((r) => setTimeout(r, 100));
      const trailingTexts = client1.messages
        .slice(cancelIdx)
        .filter((m) => m.method === 'session/update')
        .map((m) => m.params?.update?.content?.text || '');
      assert.equal(trailingTexts.includes('ROGUE_TRAILING_CHUNK'), false);
      assert.equal(trailingTexts.includes('STALE_AFTER_CANCEL'), false);

      // (6) /hachimi-quota returns quota output directly without calling startTurn
      const traceBeforeQuota = readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const startTurnsBeforeQuota = traceBeforeQuota.filter((e) => e.event === 'startTurn').length;
      const quotaIdx = client1.messages.length;
      const quotaRes = await client1.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: '/hachimi-quota' }],
      });
      assert.equal(quotaRes.stopReason, 'end_turn');
      const quotaText = client1.messages
        .slice(quotaIdx)
        .filter((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk')
        .map((m) => m.params.update.content.text)
        .join('');
      assert.match(quotaText, /Hachimi Gemini Quota/);
      assert.match(quotaText, /18%/);
      const traceAfterQuota = readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(traceAfterQuota.filter((e) => e.event === 'startTurn').length, startTurnsBeforeQuota);
      assert.ok(traceAfterQuota.some((e) => e.event === 'quota_called'));

      // Close session cleanly before testing cross-process session/load resume
      await client1.call('session/close', { sessionId: sid });
    } finally {
      await client1.stop();
    }

    // (5) Restart a brand new DSH ACP process and verify session/load preserves gemConvId / model / effort / cwd
    const persistedJson = JSON.parse(readFileSync(join(stateDir, `${sid}.json`), 'utf8'));
    assert.equal(persistedJson.gemConvId, `c_janus_${sid.slice(0, 8)}`);
    assert.equal(persistedJson.model, 'neon');
    assert.equal(persistedJson.effort, 'medium');
    assert.equal(persistedJson.cwd, workDir);

    const client2 = startAcpClient({
      patchFile,
      cwd: workDir,
      homeDir: tmp,
      dshHome,
      extraEnv: { HACHIMI_E2E_TRACE: traceFile },
    });
    try {
      await client2.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const loaded = await client2.call('session/load', { sessionId: sid, cwd: workDir, mcpServers: [] });
      const loadedModel = loaded.configOptions.find((o) => o.id === 'model');
      assert.equal(loadedModel.currentValue, '["hachimi","neon"]');

      const idxResumed = client2.messages.length;
      const resumedPrompt = await client2.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'after-resume' }],
      });
      assert.equal(resumedPrompt.stopReason, 'end_turn');
      const resumedText = client2.messages
        .slice(idxResumed)
        .filter((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk')
        .map((m) => m.params.update.content.text)
        .join('');
      assert.equal(resumedText, 'hachimi:neon:medium:after-resume');

      const allTrace = readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const secondRunnerCreate = allTrace.filter((e) => e.event === 'runner_created').at(-1);
      assert.equal(secondRunnerCreate.resume, true, 'Resumed session must launch runner with resume=true');
      assert.equal(secondRunnerCreate.model, 'neon');
      assert.equal(secondRunnerCreate.effort, 'medium');
      assert.equal(secondRunnerCreate.cwd, workDir);
      assert.ok(allTrace.some((e) => e.event === 'softInterrupt'));

      await client2.call('session/close', { sessionId: sid });
    } finally {
      await client2.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
