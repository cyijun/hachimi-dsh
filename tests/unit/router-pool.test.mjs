import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createHachimiAcpRouter } from '../../packages/dsh-hachimi/router.mjs';
import { createSessionStore } from '../../packages/dsh-hachimi/session.mjs';
import {
  enablePoolMode,
  evaluatePoolStatus,
  readAccountCooldowns,
  scanAllLeases,
  setPoolAccountConfig,
  writeActiveAccount,
  writeGemAuth,
} from '../../packages/gem-runtime/index.ts';

function setupPoolRoot() {
  const root = mkdtempSync(join(tmpdir(), 'hachimi-pool-router-'));
  const privDir = join(root, 'private');
  mkdirSync(privDir, { recursive: true, mode: 0o700 });
  const guardPath = join(privDir, 'guard.json');
  writeFileSync(
    guardPath,
    JSON.stringify(
      {
        egressId: 'eg-alpha',
        transport: 'http-connect',
        host: '198.51.100.11',
        port: 8101,
        expectedIp: '203.0.113.11',
        locale: 'en-US',
        timezone: 'UTC',
        exits: {
          'eg-beta': {
            transport: 'http-connect',
            host: '198.51.100.12',
            port: 8102,
            expectedIp: '203.0.113.12',
            locale: 'en-US',
            timezone: 'UTC',
          },
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  try {
    chmodSync(guardPath, 0o600);
  } catch {}

  writeGemAuth(root, 'alpha@example.com', {
    account: 'alpha@example.com',
    egressId: 'eg-alpha',
    deviceId: 'dev-alpha',
    access_token: 'SECRET_ALPHA_ACCESS',
    refresh_token: 'SECRET_ALPHA_REFRESH',
    expires_at: Date.now() + 3600_000,
  });
  writeGemAuth(root, 'beta@example.com', {
    account: 'beta@example.com',
    egressId: 'eg-beta',
    deviceId: 'dev-beta',
    access_token: 'SECRET_BETA_ACCESS',
    refresh_token: 'SECRET_BETA_REFRESH',
    expires_at: Date.now() + 3600_000,
  });
  writeActiveAccount(root, 'alpha@example.com');
  return root;
}

function startMockRouter({ hachimiRoot, stateDir, runnerFactory, config = {}, nextSessionId }) {
  let sidCounter = 0;
  let inCtrl;
  const readable = new ReadableStream({
    start(c) {
      inCtrl = c;
    },
  });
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
  const sessionStore = createSessionStore(stateDir);
  const router = createHachimiAcpRouter({
    wire: { readable, writable },
    config: { hachimiRoot, permissionMode: 'ask', ...config },
    sessionStore,
    runnerFactory,
    cancelDrainMs: 150,
  });
  const dshWriter = router.writable.getWriter();
  (async () => {
    const reader = router.readable.getReader();
    try {
      while (true) {
        const { done, value: msg } = await reader.read();
        if (done) break;
        if (msg.method === 'session/new') {
          const sid = nextSessionId ? nextSessionId() : `sess-${++sidCounter}`;
          await dshWriter.write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: sid,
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
      const timer = setTimeout(() => reject(new Error('Timed out waiting for ACP message')), timeoutMs);
      waiters.push({
        pred,
        resolve(m) {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };

  return {
    send: (m) => inCtrl.enqueue(m),
    waitFor,
    received,
    sessionStore,
    close: async () => {
      try {
        inCtrl.close();
      } catch {}
      await router.closeAll();
    },
  };
}

describe('router.mjs pool scheduling: session affinity, leases, first-turn overflow, /hachimi-account, and single fallback', () => {
  it('assigns new sessions least-loaded + LRU, persists account binding, preserves affinity across session/load, and releases leases', async () => {
    const hachimiRoot = setupPoolRoot();
    const stateDir = mkdtempSync(join(tmpdir(), 'hachimi-pool-sess-'));
    assert.equal(enablePoolMode(hachimiRoot).ok, true);

    const turnControllers = new Map();
    const calls = [];
    let proc1;
    let proc2;

    const makeFactory = () => ({ sessionId, officialAuth, onEvent }) => ({
      async startTurn(env) {
        const text = env.message.content[0].text;
        calls.push({ sessionId, account: officialAuth.accountEmail, egressId: officialAuth.egressId, text });
        onEvent({
          type: 'conversation_id',
          conversationId: `conv_${sessionId}_${officialAuth.accountEmail}`,
          requestId: 'r1',
          responseId: 'rc1',
        });
        if (text === 'hold') {
          onEvent({ type: 'text_delta', delta: `holding-${officialAuth.accountEmail}` });
          await new Promise((resolve) => {
            turnControllers.set(sessionId, () => {
              onEvent({ type: 'result', is_error: false });
              resolve();
            });
          });
          return;
        }
        onEvent({ type: 'text_delta', delta: `ok-${officialAuth.accountEmail}` });
        onEvent({ type: 'result', is_error: false });
      },
      close() {},
    });

    try {
      proc1 = startMockRouter({ hachimiRoot, stateDir, runnerFactory: makeFactory() });

      // Session 1 starts and holds a lease on alpha@example.com
      proc1.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const s1 = (await proc1.waitFor((m) => m.id === 1)).result.sessionId;

      proc1.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: s1, prompt: [{ type: 'text', text: 'hold' }] },
      });
      await proc1.waitFor((m) => m.method === 'session/update' && m.params?.update?.content?.text === 'holding-alpha@example.com');

      // While s1 is running, lease count on alpha@example.com must be 1
      assert.equal(scanAllLeases(hachimiRoot).byAccount['alpha@example.com']?.length, 1);
      assert.equal(proc1.sessionStore.get(s1)?.account, 'alpha@example.com');

      // Session 2 starts while s1 holds alpha -> least-loaded must schedule beta@example.com
      proc1.send({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const s2 = (await proc1.waitFor((m) => m.id === 3)).result.sessionId;
      proc1.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/prompt',
        params: { sessionId: s2, prompt: [{ type: 'text', text: 'quick' }] },
      });
      const r2 = await proc1.waitFor((m) => m.id === 4);
      assert.equal(r2.result.stopReason, 'end_turn');
      assert.equal(proc1.sessionStore.get(s2)?.account, 'beta@example.com');

      // Check /hachimi-account output includes pool mode, session bound account, live leases, egress health, cooldown
      proc1.send({
        jsonrpc: '2.0',
        id: 5,
        method: 'session/prompt',
        params: { sessionId: s2, prompt: [{ type: 'text', text: '/hachimi-account' }] },
      });
      const acctRes = await proc1.waitFor((m) => m.id === 5);
      assert.equal(acctRes.result.stopReason, 'end_turn');
      const acctText = proc1.received.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('### Hachimi Accounts'),
      )?.params.update.content.text;
      assert.ok(acctText);
      assert.match(acctText, /Pool mode: `pool`/);
      assert.match(acctText, /Session bound account: `beta@example\.com`/);
      assert.match(acctText, /leases: `1\/14`/);
      assert.match(acctText, /leases: `0\/14`/);
      assert.match(acctText, /independent: `ok`/);
      assert.match(acctText, /cooldown: `none`/);
      assert.equal(acctText.includes('SECRET_ALPHA'), false);

      // Finish s1 turn -> all leases released
      turnControllers.get(s1)();
      assert.equal((await proc1.waitFor((m) => m.id === 2)).result.stopReason, 'end_turn');
      assert.equal(scanAllLeases(hachimiRoot).total, 0);

      // Follow-up turn on s2 MUST strictly stay on beta@example.com even though alpha is older in LRU
      proc1.send({
        jsonrpc: '2.0',
        id: 6,
        method: 'session/prompt',
        params: { sessionId: s2, prompt: [{ type: 'text', text: 'followup-same-proc' }] },
      });
      assert.equal((await proc1.waitFor((m) => m.id === 6)).result.stopReason, 'end_turn');
      assert.equal(calls.at(-1).account, 'beta@example.com');

      await proc1.close();

      // Cross-process session/load on s2 MUST strictly keep beta@example.com
      proc2 = startMockRouter({ hachimiRoot, stateDir, runnerFactory: makeFactory() });
      proc2.send({
        jsonrpc: '2.0',
        id: 10,
        method: 'session/load',
        params: { sessionId: s2, cwd: '/tmp', mcpServers: [] },
      });
      await proc2.waitFor((m) => m.id === 10);

      proc2.send({
        jsonrpc: '2.0',
        id: 11,
        method: 'session/prompt',
        params: { sessionId: s2, prompt: [{ type: 'text', text: 'followup-after-load' }] },
      });
      assert.equal((await proc2.waitFor((m) => m.id === 11)).result.stopReason, 'end_turn');
      assert.equal(calls.at(-1).account, 'beta@example.com');
      assert.equal(scanAllLeases(hachimiRoot).total, 0);

      // Explicit /hachimi-account use alpha@example.com overrides session binding
      proc2.send({
        jsonrpc: '2.0',
        id: 12,
        method: 'session/prompt',
        params: { sessionId: s2, prompt: [{ type: 'text', text: '/hachimi-account use alpha@example.com' }] },
      });
      assert.equal((await proc2.waitFor((m) => m.id === 12)).result.stopReason, 'end_turn');
      assert.equal(proc2.sessionStore.get(s2)?.account, 'alpha@example.com');

      proc2.send({
        jsonrpc: '2.0',
        id: 13,
        method: 'session/prompt',
        params: { sessionId: s2, prompt: [{ type: 'text', text: 'after-explicit-use' }] },
      });
      assert.equal((await proc2.waitFor((m) => m.id === 13)).result.stopReason, 'end_turn');
      assert.equal(calls.at(-1).account, 'alpha@example.com');
      assert.equal(scanAllLeases(hachimiRoot).total, 0);
    } finally {
      if (proc1) await proc1.close().catch(() => {});
      if (proc2) await proc2.close().catch(() => {});
      rmSync(hachimiRoot, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('overflows first turn on RESOURCE_EXHAUSTED with 60s cooldown, but NEVER switches once gemConvId exists', async () => {
    const hachimiRoot = setupPoolRoot();
    const stateDir = mkdtempSync(join(tmpdir(), 'hachimi-pool-overflow-'));
    assert.equal(enablePoolMode(hachimiRoot).ok, true);

    const attempts = [];
    let proc;
    const runnerFactory = ({ officialAuth, onEvent }) => ({
      async startTurn(env) {
        const text = env.message.content[0].text;
        attempts.push({ account: officialAuth.accountEmail, text });
        if (text === 'first-turn' && officialAuth.accountEmail === 'alpha@example.com') {
          // Fail BEFORE conversation_id is established with 15-task concurrency limit / RESOURCE_EXHAUSTED
          onEvent({
            type: 'result',
            is_error: true,
            errors: ['RESOURCE_EXHAUSTED: maximum 15 concurrent tasks reached'],
          });
          return;
        }
        if (text === 'first-turn' && officialAuth.accountEmail === 'beta@example.com') {
          onEvent({
            type: 'conversation_id',
            conversationId: 'c_beta_established',
            requestId: 'r_b1',
            responseId: 'rc_b1',
          });
          onEvent({ type: 'text_delta', delta: 'succeeded-on-beta' });
          onEvent({ type: 'result', is_error: false });
          return;
        }
        if (text === 'second-turn-hits-limit') {
          // Already has gemConvId! Must NEVER switch account even on 429 / RESOURCE_EXHAUSTED
          onEvent({
            type: 'result',
            is_error: true,
            errors: ['HTTP 429 RESOURCE_EXHAUSTED'],
          });
          return;
        }
      },
      close() {},
    });

    try {
      proc = startMockRouter({
        hachimiRoot,
        stateDir,
        runnerFactory,
        config: { poolCooldownMs: 60_000 },
      });

      proc.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const sid = (await proc.waitFor((m) => m.id === 1)).result.sessionId;

      // Turn 1: alpha hits RESOURCE_EXHAUSTED -> cooled down 60s -> overflows automatically to beta!
      proc.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'first-turn' }] },
      });
      const r1 = await proc.waitFor((m) => m.id === 2);
      assert.equal(r1.result.stopReason, 'end_turn');
      assert.deepEqual(attempts, [
        { account: 'alpha@example.com', text: 'first-turn' },
        { account: 'beta@example.com', text: 'first-turn' },
      ]);
      // Session binding updated to beta@example.com with gemConvId persisted
      const saved = proc.sessionStore.get(sid);
      assert.equal(saved.account, 'beta@example.com');
      assert.equal(saved.gemConvId, 'c_beta_established');

      // Cooldown recorded on alpha@example.com
      const cds = readAccountCooldowns(hachimiRoot);
      assert.ok(cds['alpha@example.com']);
      assert.ok(cds['alpha@example.com'].until > Date.now() + 30_000);

      // Zero leaked leases after overflow & completion
      assert.equal(scanAllLeases(hachimiRoot).total, 0);

      // /hachimi-account shows cooldown countdown for alpha@example.com
      proc.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: '/hachimi-account' }] },
      });
      await proc.waitFor((m) => m.id === 3);
      const acctUpdate = proc.received.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('### Hachimi Accounts'),
      );
      assert.match(acctUpdate.params.update.content.text, /cooldown: `\d+s`/);

      // Turn 2: already has gemConvId -> RESOURCE_EXHAUSTED must NOT switch to another account!
      proc.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'second-turn-hits-limit' }] },
      });
      const r2 = await proc.waitFor((m) => m.id === 4);
      assert.ok(r2.error);
      assert.match(r2.error.message, /RESOURCE_EXHAUSTED/);
      assert.deepEqual(attempts.slice(2), [{ account: 'beta@example.com', text: 'second-turn-hits-limit' }]);
      assert.equal(proc.sessionStore.get(sid).account, 'beta@example.com');
      assert.equal(scanAllLeases(hachimiRoot).total, 0);
    } finally {
      if (proc) await proc.close().catch(() => {});
      rmSync(hachimiRoot, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('maintains 100% single-mode backward compatibility via active-account.json even without pool config or guard.json', async () => {
    const hachimiRoot = mkdtempSync(join(tmpdir(), 'hachimi-single-compat-'));
    const stateDir = mkdtempSync(join(tmpdir(), 'hachimi-single-sess-'));
    let proc;
    const seen = [];

    try {
      // No guard.json, no account-pool.json -> single mode must work seamlessly via active-account.json
      writeGemAuth(hachimiRoot, 'solo@example.com', {
        account: 'solo@example.com',
        egressId: null,
        access_token: 'tok',
        refresh_token: 'ref',
        expires_at: Date.now() + 3600_000,
      });
      writeActiveAccount(hachimiRoot, 'solo@example.com');

      assert.equal(evaluatePoolStatus(hachimiRoot).mode, 'single');

      proc = startMockRouter({
        hachimiRoot,
        stateDir,
        runnerFactory: ({ officialAuth, onEvent }) => ({
          async startTurn() {
            seen.push(officialAuth.accountEmail);
            onEvent({ type: 'text_delta', delta: 'solo-ok' });
            onEvent({ type: 'result', is_error: false });
          },
          close() {},
        }),
      });

      proc.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const sid = (await proc.waitFor((m) => m.id === 1)).result.sessionId;

      proc.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'hello' }] },
      });
      const res = await proc.waitFor((m) => m.id === 2);
      assert.equal(res.result.stopReason, 'end_turn');
      assert.deepEqual(seen, ['solo@example.com']);
      assert.equal(scanAllLeases(hachimiRoot).total, 0);
    } finally {
      if (proc) await proc.close().catch(() => {});
      rmSync(hachimiRoot, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('releases lease cleanly when a turn is cancelled mid-flight in pool mode', async () => {
    const hachimiRoot = setupPoolRoot();
    const stateDir = mkdtempSync(join(tmpdir(), 'hachimi-pool-cancel-'));
    assert.equal(enablePoolMode(hachimiRoot).ok, true);
    assert.equal(setPoolAccountConfig(hachimiRoot, 'beta@example.com', { enabled: false }).ok, true);

    let proc;
    try {
      proc = startMockRouter({
        hachimiRoot,
        stateDir,
        runnerFactory: ({ onEvent }) => ({
          async startTurn() {
            onEvent({ type: 'text_delta', delta: 'started' });
          },
          async softInterrupt() {
            return true;
          },
          close() {},
        }),
      });

      proc.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
      const sid = (await proc.waitFor((m) => m.id === 1)).result.sessionId;

      proc.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: sid, prompt: [{ type: 'text', text: 'long-task' }] },
      });
      await proc.waitFor((m) => m.method === 'session/update' && m.params?.update?.content?.text === 'started');
      assert.equal(scanAllLeases(hachimiRoot).byAccount['alpha@example.com']?.length, 1);

      proc.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } });
      const res = await proc.waitFor((m) => m.id === 2);
      assert.equal(res.result.stopReason, 'cancelled');
      assert.equal(scanAllLeases(hachimiRoot).total, 0);
    } finally {
      if (proc) await proc.close().catch(() => {});
      rmSync(hachimiRoot, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('strictly obeys enabledAccounts whitelist in pool mode (3 logged-in accounts, only 2 selected) and displays whitelist in /hachimi-account', async () => {
    const hachimiRoot = setupPoolRoot();
    const stateDir = mkdtempSync(join(tmpdir(), 'hachimi-pool-wl-router-'));
    // Add 3rd valid independent-egress account gamma@example.com
    const guardPath = join(hachimiRoot, 'private', 'guard.json');
    writeFileSync(
      guardPath,
      JSON.stringify(
        {
          egressId: 'eg-alpha',
          transport: 'http-connect',
          host: '198.51.100.11',
          port: 8101,
          expectedIp: '203.0.113.11',
          locale: 'en-US',
          timezone: 'UTC',
          exits: {
            'eg-beta': {
              transport: 'http-connect',
              host: '198.51.100.12',
              port: 8102,
              expectedIp: '203.0.113.12',
              locale: 'en-US',
              timezone: 'UTC',
            },
            'eg-gamma': {
              transport: 'http-connect',
              host: '198.51.100.13',
              port: 8103,
              expectedIp: '203.0.113.13',
              locale: 'en-US',
              timezone: 'UTC',
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    try {
      chmodSync(guardPath, 0o600);
    } catch {}
    writeGemAuth(hachimiRoot, 'gamma@example.com', {
      account: 'gamma@example.com',
      egressId: 'eg-gamma',
      deviceId: 'dev-gamma',
      access_token: 'SECRET_GAMMA_ACCESS',
      refresh_token: 'SECRET_GAMMA_REFRESH',
      expires_at: Date.now() + 3600_000,
    });

    assert.equal(enablePoolMode(hachimiRoot, { accounts: ['alpha@example.com', 'beta@example.com'] }).ok, true);

    const scheduledAccounts = [];
    let proc;
    try {
      proc = startMockRouter({
        hachimiRoot,
        stateDir,
        runnerFactory: ({ officialAuth, onEvent }) => ({
          async startTurn() {
            scheduledAccounts.push(officialAuth.accountEmail);
            onEvent({ type: 'text_delta', delta: `ran-${officialAuth.accountEmail}` });
            onEvent({ type: 'result', is_error: false });
          },
          close() {},
        }),
      });

      // Run 4 fresh sessions -> should alternate ONLY alpha and beta, NEVER gamma
      for (let i = 1; i <= 4; i++) {
        proc.send({ jsonrpc: '2.0', id: i * 10, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
        const sid = (await proc.waitFor((m) => m.id === i * 10)).result.sessionId;
        proc.send({
          jsonrpc: '2.0',
          id: i * 10 + 1,
          method: 'session/prompt',
          params: { sessionId: sid, prompt: [{ type: 'text', text: `msg-${i}` }] },
        });
        assert.equal((await proc.waitFor((m) => m.id === i * 10 + 1)).result.stopReason, 'end_turn');
      }

      assert.equal(scheduledAccounts.includes('gamma@example.com'), false, 'gamma must never be scheduled');
      assert.deepEqual(new Set(scheduledAccounts), new Set(['alpha@example.com', 'beta@example.com']));

      // /hachimi-account reflects multi-select pool mode & enabled whitelist
      proc.send({
        jsonrpc: '2.0',
        id: 99,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: '/hachimi-account' }] },
      });
      await proc.waitFor((m) => m.id === 99);
      const acctUpdate = proc.received.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('### Hachimi Accounts'),
      );
      assert.ok(acctUpdate);
      assert.match(acctUpdate.params.update.content.text, /Pool mode: `pool` \(多选并发池/);
      assert.match(acctUpdate.params.update.content.text, /Pool enabled accounts \(2\): `alpha@example\.com`, `beta@example\.com`/);
    } finally {
      if (proc) await proc.close().catch(() => {});
      rmSync(hachimiRoot, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('schedules multiple accounts sharing the same egressId by default (requireIndependentEgress=false) in pool mode', async () => {
    const hachimiRoot = setupPoolRoot();
    const stateDir = mkdtempSync(join(tmpdir(), 'hachimi-pool-shared-router-'));
    // Re-bind beta@example.com to the SAME egressId eg-alpha as alpha@example.com
    writeGemAuth(hachimiRoot, 'beta@example.com', {
      account: 'beta@example.com',
      egressId: 'eg-alpha',
      deviceId: 'dev-beta',
      access_token: 'SECRET_BETA_ACCESS',
      refresh_token: 'SECRET_BETA_REFRESH',
      expires_at: Date.now() + 3600_000,
    });

    const enabled = enablePoolMode(hachimiRoot, { accounts: ['alpha@example.com', 'beta@example.com'] });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.status.requireIndependentEgress, false);
    assert.equal(enabled.status.eligibleCount, 2);
    assert.match(enabled.status.sharedEgressNotice || '', /eg-alpha/);

    const scheduled = [];
    let proc;
    try {
      proc = startMockRouter({
        hachimiRoot,
        stateDir,
        runnerFactory: ({ officialAuth, onEvent }) => ({
          async startTurn() {
            scheduled.push({ account: officialAuth.accountEmail, egressId: officialAuth.egressId });
            onEvent({ type: 'text_delta', delta: `shared-${officialAuth.accountEmail}` });
            onEvent({ type: 'result', is_error: false });
          },
          close() {},
        }),
      });

      for (let i = 1; i <= 2; i++) {
        proc.send({ jsonrpc: '2.0', id: i * 10, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
        const sid = (await proc.waitFor((m) => m.id === i * 10)).result.sessionId;
        proc.send({
          jsonrpc: '2.0',
          id: i * 10 + 1,
          method: 'session/prompt',
          params: { sessionId: sid, prompt: [{ type: 'text', text: `shared-msg-${i}` }] },
        });
        assert.equal((await proc.waitFor((m) => m.id === i * 10 + 1)).result.stopReason, 'end_turn');
      }

      assert.deepEqual(
        scheduled.map((x) => x.account),
        ['alpha@example.com', 'beta@example.com'],
      );
      assert.deepEqual(
        scheduled.map((x) => x.egressId),
        ['eg-alpha', 'eg-alpha'],
      );

      proc.send({
        jsonrpc: '2.0',
        id: 88,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: '/hachimi-account' }] },
      });
      await proc.waitFor((m) => m.id === 88);
      const acctUpdate = proc.received.find(
        (m) => m.method === 'session/update' && m.params?.update?.content?.text?.includes('### Hachimi Accounts'),
      );
      assert.ok(acctUpdate);
      assert.match(acctUpdate.params.update.content.text, /requireIndependentEgress: `false`/);
      assert.match(acctUpdate.params.update.content.text, /Shared egress info: .*eg-alpha/);
    } finally {
      if (proc) await proc.close().catch(() => {});
      rmSync(hachimiRoot, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
