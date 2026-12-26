import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  accountCooldownsPath,
  accountLeasesDir,
  accountPoolConfigPath,
  acquirePoolLease,
  clearAccountCooldown,
  clearAllAccountCooldowns,
  clearCooldowns,
  disablePoolMode,
  enablePoolMode,
  evaluatePoolStatus,
  isJanusConcurrencyLimitError,
  listConfiguredEgresses,
  POOL_DEFAULT_MAX_CONCURRENT,
  probeConfiguredEgress,
  probeEgressEndpoint,
  readAccountCooldowns,
  readGemAuth,
  readPoolConfig,
  recordPoolAccountUsed,
  savePoolConfig,
  scanAccountLeases,
  scanAllLeases,
  selectPoolAccount,
  setAccountCooldown,
  setGemAccountEgress,
  setPoolAccountConfig,
  setPoolEnabledAccounts,
  setPoolGlobalSettings,
  upsertGuardEgress,
  validatePoolSelection,
  writeActiveAccount,
  writeGemAuth,
  writePoolConfig,
} from '../../packages/gem-runtime/index.ts';
import * as gemPoolMjs from '../../packages/gem-runtime/gem/gem-pool.mjs';
import * as gemAuthMjs from '../../packages/gem-runtime/gem/gem-auth.mjs';
import { runGemCli } from '../../packages/gem-runtime/gem/gem-cli.ts';

function writeGuard(root, doc) {
  const privDir = join(root, 'private');
  mkdirSync(privDir, { recursive: true, mode: 0o700 });
  const fp = join(privDir, 'guard.json');
  writeFileSync(fp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(fp, 0o600);
  } catch {}
}

function writeTestAuth(root, account, egressId) {
  writeGemAuth(root, account, {
    account,
    egressId,
    deviceId: `dev-${account}`,
    access_token: `TEST_ACCESS_TOKEN_${account}`,
    refresh_token: `TEST_REFRESH_TOKEN_${account}`,
    expires_at: Date.now() + 3600_000,
  });
}

function makeStandardGuard() {
  return {
    egressId: 'eg-a',
    transport: 'http-connect',
    host: '198.51.100.1',
    port: 8001,
    expectedIp: '203.0.113.1',
    locale: 'en-US',
    timezone: 'UTC',
    exits: {
      'eg-b': {
        transport: 'http-connect',
        host: '198.51.100.2',
        port: 8002,
        expectedIp: '203.0.113.2',
        locale: 'en-US',
        timezone: 'UTC',
      },
      'eg-c-same-endpoint': {
        transport: 'http-connect',
        host: '198.51.100.1',
        port: 8001,
        expectedIp: '203.0.113.3',
        locale: 'en-US',
        timezone: 'UTC',
      },
      'eg-d-same-ip': {
        transport: 'http-connect',
        host: '198.51.100.4',
        port: 8004,
        expectedIp: '203.0.113.2',
        locale: 'en-US',
        timezone: 'UTC',
      },
    },
  };
}

describe('gem-pool.ts: config, lease ledger, zombie reaper, independent egress, and scheduler', () => {
  it('defaults to single mode with defaultMaxConcurrent=14 and writes 0600 atomic files', () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-cfg-'));
    try {
      const def = readPoolConfig(root);
      assert.equal(def.mode, 'single');
      assert.equal(def.defaultMaxConcurrent, 14);
      assert.equal(POOL_DEFAULT_MAX_CONCURRENT, 14);
      assert.deepEqual(def.accounts, {});

      writePoolConfig(root, {
        mode: 'pool',
        accounts: { 'a@example.com': { enabled: true, maxConcurrent: 12 } },
      });
      const cfgPath = accountPoolConfigPath(root);
      assert.equal(existsSync(cfgPath), true);
      if (process.platform !== 'win32') {
        assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
      }

      const reloaded = readPoolConfig(root);
      assert.equal(reloaded.mode, 'pool');
      assert.equal(reloaded.defaultMaxConcurrent, 14);
      assert.deepEqual(reloaded.accounts['a@example.com'], { enabled: true, maxConcurrent: 12 });

      // Cooldown file is also 0600 atomic
      const nowMs = 1_700_000_000_000;
      setAccountCooldown(root, 'a@example.com', { durationMs: 60_000, reason: '429', now: nowMs });
      const cdPath = accountCooldownsPath(root);
      if (process.platform !== 'win32') {
        assert.equal(statSync(cdPath).mode & 0o777, 0o600);
      }
      const activeCd = readAccountCooldowns(root, { now: nowMs + 10_000 });
      assert.equal(activeCd['a@example.com']?.until, nowMs + 60_000);
      const expiredCd = readAccountCooldowns(root, { now: nowMs + 61_000 });
      assert.equal(expiredCd['a@example.com'], undefined);

      setAccountCooldown(root, 'a@example.com', { durationMs: 60_000, reason: 'test', now: nowMs });
      assert.equal(clearAccountCooldown(root, 'a@example.com'), true);
      assert.equal(clearAccountCooldown(root, 'a@example.com'), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces default soft cap 14, writes 0700/0600 lease files, refreshes heartbeat, and releases cleanly', () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-lease-'));
    const handles = [];
    try {
      let fakeNow = 1_700_000_000_000;
      for (let i = 0; i < 14; i++) {
        const res = acquirePoolLease(root, {
          account: 'alpha@example.com',
          sessionId: `sess-${i}`,
          turnId: `turn-${i}`,
          maxConcurrent: POOL_DEFAULT_MAX_CONCURRENT,
          autoHeartbeat: false,
          now: () => fakeNow + i,
        });
        assert.equal(res.acquired, true, `lease ${i} should succeed`);
        if (res.acquired) handles.push(res);
      }

      // 15th concurrent slot must be rejected against soft cap 14
      const fifteenth = acquirePoolLease(root, {
        account: 'alpha@example.com',
        sessionId: 'sess-14',
        turnId: 'turn-14',
        maxConcurrent: POOL_DEFAULT_MAX_CONCURRENT,
        autoHeartbeat: false,
        now: () => fakeNow + 100,
      });
      assert.equal(fifteenth.acquired, false);
      if (!fifteenth.acquired) {
        assert.equal(fifteenth.reason, 'capacity_reached');
        assert.equal(fifteenth.activeLeases, 14);
        assert.equal(fifteenth.maxConcurrent, 14);
      }

      const dir = accountLeasesDir(root, 'alpha@example.com');
      if (process.platform !== 'win32') {
        assert.equal(statSync(dir).mode & 0o777, 0o700);
        assert.equal(statSync(handles[0].filePath).mode & 0o777, 0o600);
      }

      // Refresh heartbeat advances heartbeatAt
      fakeNow += 45_000;
      assert.equal(handles[0].refresh(), true);
      assert.equal(handles[0].record.heartbeatAt, fakeNow);

      // Release one slot -> next acquire succeeds
      assert.equal(handles.pop().release(), true);
      const retry = acquirePoolLease(root, {
        account: 'alpha@example.com',
        sessionId: 'sess-retry',
        turnId: 'turn-retry',
        maxConcurrent: POOL_DEFAULT_MAX_CONCURRENT,
        autoHeartbeat: false,
        now: () => fakeNow,
      });
      assert.equal(retry.acquired, true);
      if (retry.acquired) handles.push(retry);

      // Release all and verify directory is empty
      for (const h of handles) h.release();
      handles.length = 0;
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      for (const h of handles) h.release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reaps zombie leases with dead PIDs (ESRCH) and expired heartbeats (> 120s TTL)', () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-reap-'));
    try {
      // Spawn and wait for a tiny short-lived child process to get a guaranteed-dead PID
      const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      const deadPid = deadChild.pid;
      assert.ok(deadPid && deadPid > 0);

      const nowMs = Date.now();
      const dir = accountLeasesDir(root, 'zombie@example.com');
      mkdirSync(dir, { recursive: true, mode: 0o700 });

      // 1. Healthy live lease acquired first
      const liveLease = acquirePoolLease(root, {
        account: 'zombie@example.com',
        sessionId: 'sess-live',
        turnId: 'liveturn',
        autoHeartbeat: false,
        now: () => nowMs,
      });
      assert.equal(liveLease.acquired, true);

      // 2. Dead PID lease (fresh timestamp, but process is gone)
      const deadFile = join(dir, `${deadPid}-deadturn.json`);
      writeFileSync(
        deadFile,
        JSON.stringify({
          account: 'zombie@example.com',
          pid: deadPid,
          sessionId: 'sess-dead',
          turnId: 'deadturn',
          startedAt: nowMs - 1000,
          heartbeatAt: nowMs - 1000,
        }),
        { mode: 0o600 },
      );

      // 3. Expired heartbeat lease (alive PID = current process, but heartbeatAt > 120s old)
      const staleFile = join(dir, `${process.pid}-staleturn.json`);
      writeFileSync(
        staleFile,
        JSON.stringify({
          account: 'zombie@example.com',
          pid: process.pid,
          sessionId: 'sess-stale',
          turnId: 'staleturn',
          startedAt: nowMs - 200_000,
          heartbeatAt: nowMs - 125_000,
        }),
        { mode: 0o600 },
      );

      const scanned = scanAccountLeases(root, 'zombie@example.com', { now: nowMs, leaseTtlMs: 120_000 });
      assert.equal(scanned.reaped, 2);
      assert.equal(scanned.leases.length, 1);
      assert.equal(scanned.leases[0].turnId, 'liveturn');
      assert.equal(existsSync(deadFile), false);
      assert.equal(existsSync(staleFile), false);

      const all = scanAllLeases(root, { now: nowMs, leaseTtlMs: 120_000 });
      assert.equal(all.total, 1);

      if (liveLease.acquired) liveLease.release();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows shared egress by default (with non-blocking notice + fail-closed guard.json check) and strictly enforces independent egress only when requireIndependentEgress=true', () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-egress-'));
    try {
      writeGuard(root, makeStandardGuard());

      // Default mode (requireIndependentEgress=false): two accounts sharing eg-a are BOTH eligible!
      writeTestAuth(root, 'a@example.com', 'eg-a');
      writeTestAuth(root, 'b@example.com', 'eg-a');
      const stDefault = evaluatePoolStatus(root);
      assert.equal(stDefault.requireIndependentEgress, false);
      assert.equal(stDefault.eligibleCount, 2);
      assert.equal(stDefault.totalCapacity, 28);
      assert.equal(stDefault.accounts.find((x) => x.account === 'a@example.com')?.eligible, true);
      assert.equal(stDefault.accounts.find((x) => x.account === 'b@example.com')?.eligible, true);
      assert.equal(stDefault.warnings.length, 0);
      assert.equal(stDefault.sharedEgressGroups.length, 1);
      assert.equal(stDefault.sharedEgressGroups[0].reason, 'shared_egress_id');
      assert.match(stDefault.sharedEgressNotice || '', /eg-a/);
      assert.equal(enablePoolMode(root, { accounts: ['a@example.com', 'b@example.com'] }).ok, true);

      // Fail-closed: missing egressId & unknown egressId in guard.json are ALWAYS rejected even when requireIndependentEgress=false
      writeTestAuth(root, 'noegress@example.com', null);
      writeTestAuth(root, 'unknown@example.com', 'eg-nonexistent');
      assert.equal(validatePoolSelection(root, ['a@example.com', 'noegress@example.com']).ok, false);
      assert.equal(validatePoolSelection(root, ['a@example.com', 'unknown@example.com']).ok, false);

      // Clean up temporary accounts before testing strict mode (requireIndependentEgress=true)
      writePoolConfig(root, { mode: 'single', requireIndependentEgress: true, enabledAccounts: null, accounts: {} });
      rmSync(join(root, 'private', 'gem-homes', 'noegress@example.com'), { recursive: true, force: true });
      rmSync(join(root, 'private', 'gem-homes', 'unknown@example.com'), { recursive: true, force: true });

      // Case 1 (strict): two accounts sharing the exact same egressId
      const st1 = evaluatePoolStatus(root);
      assert.equal(st1.requireIndependentEgress, true);
      assert.equal(st1.eligibleCount, 0);
      assert.equal(st1.accounts.find((x) => x.account === 'a@example.com')?.eligible, false);
      assert.match(st1.accounts.find((x) => x.account === 'a@example.com')?.independentEgress.reason || '', /shared egressId/);
      assert.equal(enablePoolMode(root).ok, false, 'must refuse enabling pool when zero accounts have independent egress under strict mode');

      // Disabling b makes a eligible
      const disB = setPoolAccountConfig(root, 'b@example.com', { enabled: false });
      assert.equal(disB.ok, true);
      assert.equal(disB.status.eligibleCount, 1);
      assert.equal(disB.status.accounts.find((x) => x.account === 'a@example.com')?.eligible, true);

      // Trying to re-enable b while sharing egressId with a MUST be rejected under strict mode
      const reEnableB = setPoolAccountConfig(root, 'b@example.com', { enabled: true });
      assert.equal(reEnableB.ok, false);
      assert.match(reEnableB.error || '', /shared egressId/);

      // Case 2 (strict): distinct egressIds with SAME proxy host:port
      writeTestAuth(root, 'c@example.com', 'eg-c-same-endpoint');
      const st2 = evaluatePoolStatus(root);
      const acctA = st2.accounts.find((x) => x.account === 'a@example.com');
      const acctC = st2.accounts.find((x) => x.account === 'c@example.com');
      assert.equal(acctA?.eligible, false);
      assert.equal(acctC?.eligible, false);
      assert.match(acctC?.independentEgress.reason || '', /shared proxy endpoint 198\.51\.100\.1:8001/);

      // Disable c, move b to eg-b (clean independent egress), add d with eg-d-same-ip (same expectedIp as eg-b)
      setPoolAccountConfig(root, 'c@example.com', { enabled: false });
      writeTestAuth(root, 'b@example.com', 'eg-b');
      assert.equal(setPoolAccountConfig(root, 'b@example.com', { enabled: true }).ok, true);

      writeTestAuth(root, 'd@example.com', 'eg-d-same-ip');
      const st3 = evaluatePoolStatus(root);
      assert.equal(st3.accounts.find((x) => x.account === 'b@example.com')?.eligible, false);
      assert.equal(st3.accounts.find((x) => x.account === 'd@example.com')?.eligible, false);
      assert.match(
        st3.accounts.find((x) => x.account === 'd@example.com')?.independentEgress.reason || '',
        /shared expectedIp 203\.0\.113\.2/,
      );

      // Case 3: missing egressId & unknown egressId in guard.json
      setPoolAccountConfig(root, 'd@example.com', { enabled: false });
      writeTestAuth(root, 'noegress@example.com', null);
      writeTestAuth(root, 'unknown@example.com', 'eg-nonexistent');

      const st4 = evaluatePoolStatus(root);
      assert.equal(st4.eligibleCount, 2); // a and b are clean!
      assert.equal(st4.accounts.find((x) => x.account === 'noegress@example.com')?.eligible, false);
      assert.match(
        st4.accounts.find((x) => x.account === 'noegress@example.com')?.independentEgress.reason || '',
        /missing explicit egressId/,
      );
      assert.equal(st4.accounts.find((x) => x.account === 'unknown@example.com')?.eligible, false);
      assert.match(
        st4.accounts.find((x) => x.account === 'unknown@example.com')?.independentEgress.reason || '',
        /has no credentials|invalid in guard\.json/,
      );

      // Enabling pool succeeds with 2 eligible accounts and surfaces warnings for the ineligible ones
      const en = enablePoolMode(root);
      assert.equal(en.ok, true);
      assert.equal(en.status.mode, 'pool');
      assert.equal(en.status.eligibleCount, 2);
      assert.ok(en.warnings.some((w) => w.includes('noegress@example.com')));
      assert.ok(en.warnings.some((w) => w.includes('unknown@example.com')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('selects accounts by least-loaded then LRU while skipping ineligible, cooling-down, and saturated accounts', () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-sched-'));
    const leases = [];
    try {
      writeGuard(root, makeStandardGuard());
      writeTestAuth(root, 'a@example.com', 'eg-a');
      writeTestAuth(root, 'b@example.com', 'eg-b');
      assert.equal(enablePoolMode(root).ok, true);
      assert.equal(setPoolAccountConfig(root, 'a@example.com', { maxConcurrent: 2 }).ok, true);
      assert.equal(setPoolAccountConfig(root, 'b@example.com', { maxConcurrent: 2 }).ok, true);

      const t0 = 1_700_000_000_000;
      // Both have 0 leases, never used -> picks a alphabetically
      const pick1 = selectPoolAccount(root, { now: t0 });
      assert.equal(pick1.selected?.account, 'a@example.com');
      recordPoolAccountUsed(root, 'a@example.com', t0);

      // Both still have 0 leases, b was never used (0 < t0) -> LRU picks b
      const pick2 = selectPoolAccount(root, { now: t0 + 10 });
      assert.equal(pick2.selected?.account, 'b@example.com');
      recordPoolAccountUsed(root, 'b@example.com', t0 + 10);

      // Both have 0 leases, a used at t0 < b at t0+10 -> LRU picks a
      const pick3 = selectPoolAccount(root, { now: t0 + 20 });
      assert.equal(pick3.selected?.account, 'a@example.com');

      // Add 1 lease on a -> least-loaded picks b even though a is older in LRU
      const l1 = acquirePoolLease(root, {
        account: 'a@example.com',
        sessionId: 's1',
        turnId: 't1',
        maxConcurrent: 2,
        autoHeartbeat: false,
        now: () => t0 + 20,
      });
      assert.equal(l1.acquired, true);
      if (l1.acquired) leases.push(l1);

      const pick4 = selectPoolAccount(root, { now: t0 + 25 });
      assert.equal(pick4.selected?.account, 'b@example.com');

      // Cool down b -> falls back to a (1/2 leases)
      setAccountCooldown(root, 'b@example.com', { durationMs: 60_000, reason: '429', now: t0 + 30 });
      const pick5 = selectPoolAccount(root, { now: t0 + 35 });
      assert.equal(pick5.selected?.account, 'a@example.com');

      // Fill a's 2nd slot -> no accounts available
      const l2 = acquirePoolLease(root, {
        account: 'a@example.com',
        sessionId: 's2',
        turnId: 't2',
        maxConcurrent: 2,
        autoHeartbeat: false,
        now: () => t0 + 35,
      });
      assert.equal(l2.acquired, true);
      if (l2.acquired) leases.push(l2);

      const pick6 = selectPoolAccount(root, { now: t0 + 40 });
      assert.equal(pick6.selected, null);
      assert.match(pick6.reason || '', /concurrency limit|cooling down/i);
    } finally {
      for (const l of leases) l.release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects Janus concurrency limit / 15-task / RESOURCE_EXHAUSTED / 429 errors accurately', () => {
    assert.equal(isJanusConcurrencyLimitError('RESOURCE_EXHAUSTED: too many active tasks'), true);
    assert.equal(isJanusConcurrencyLimitError('gRPC error grpc-status=8'), true);
    assert.equal(isJanusConcurrencyLimitError('HTTP 429 Too Many Requests'), true);
    assert.equal(isJanusConcurrencyLimitError('Reached maximum 15 concurrent tasks'), true);
    assert.equal(isJanusConcurrencyLimitError('已达 15 个并发上限'), true);
    assert.equal(isJanusConcurrencyLimitError('rate_limited by upstream'), true);
    assert.equal(isJanusConcurrencyLimitError('OAuth token expired'), false);
    assert.equal(isJanusConcurrencyLimitError('permission denied by user'), false);
    assert.equal(isJanusConcurrencyLimitError('network socket closed'), false);
  });

  it('supports gem pool status/enable/disable/set CLI commands with strict validation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-cli-'));
    const run = async (args) => {
      let out = '';
      let err = '';
      const code = await runGemCli([...args, '--root', root], {
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
      });
      return { code, out, err };
    };

    try {
      writeGuard(root, makeStandardGuard());
      writeTestAuth(root, 'a@example.com', 'eg-a');
      writeTestAuth(root, 'b@example.com', 'eg-b');
      writeTestAuth(root, 'dup@example.com', 'eg-a');
      writeActiveAccount(root, 'a@example.com');

      // Status JSON by default (requireIndependentEgress=false) allows all 3 (with non-blocking sharedEgressNotice)
      const st0 = await run(['pool', 'status', '--json']);
      assert.equal(st0.code, 0);
      const parsed0 = JSON.parse(st0.out);
      assert.equal(parsed0.mode, 'single');
      assert.equal(parsed0.requireIndependentEgress, false);
      assert.equal(parsed0.defaultMaxConcurrent, 14);
      assert.equal(parsed0.eligibleCount, 3);
      assert.equal(parsed0.sharedEgressGroups.length, 1);

      // Explicitly enable strict independent egress mode -> now dup & a conflict, only b is eligible
      const strictOn = await run(['pool', 'set', '--require-independent-egress', 'true', '--json']);
      assert.equal(strictOn.code, 0);
      assert.equal(JSON.parse(strictOn.out).status.requireIndependentEgress, true);
      assert.equal(JSON.parse(strictOn.out).status.eligibleCount, 1);

      // Disable dup@example.com -> now a and b are both eligible
      const disDup = await run(['pool', 'set', 'dup@example.com', '--enabled', 'false', '--json']);
      assert.equal(disDup.code, 0);
      assert.equal(JSON.parse(disDup.out).status.eligibleCount, 2);

      // Attempting to re-enable dup fails with clear conflict error under strict mode
      const badEnableDup = await run(['pool', 'set', 'dup@example.com', '--enabled', 'true']);
      assert.equal(badEnableDup.code, 1);
      assert.match(badEnableDup.err, /shared egressId/i);

      // Range validation on --max
      const badMax0 = await run(['pool', 'set', 'a@example.com', '--max', '0']);
      assert.equal(badMax0.code, 2);
      const badMax16 = await run(['pool', 'set', 'a@example.com', '--max', '16']);
      assert.equal(badMax16.code, 2);

      // Valid --max 10
      const okMax = await run(['pool', 'set', 'a@example.com', '--max', '10', '--json']);
      assert.equal(okMax.code, 0);
      assert.equal(JSON.parse(okMax.out).account.maxConcurrent, 10);

      // Enable pool mode
      const en = await run(['pool', 'enable', '--json']);
      assert.equal(en.code, 0);
      const enJson = JSON.parse(en.out);
      assert.equal(enJson.ok, true);
      assert.equal(enJson.status.mode, 'pool');
      assert.equal(enJson.status.totalCapacity, 24); // 10 + 14

      // Human-readable pool status
      const txt = await run(['pool', 'status']);
      assert.equal(txt.code, 0);
      assert.match(txt.out, /Pool mode: pool/);
      assert.match(txt.out, /leases=0\/10/);
      assert.match(txt.out, /leases=0\/14/);

      // Disable pool mode
      const dis = await run(['pool', 'disable', '--json']);
      assert.equal(dis.code, 0);
      assert.equal(JSON.parse(dis.out).status.mode, 'single');
      assert.equal(disablePoolMode(root).status.mode, 'single');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces enabledAccounts whitelist (3 accounts, 2 selected => 3rd never scheduled), strict conflict rejection, and single<->pool transitions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-whitelist-'));
    const leases = [];
    const run = async (args) => {
      let out = '';
      let err = '';
      const code = await runGemCli([...args, '--root', root], {
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
      });
      return { code, out, err };
    };

    try {
      writeGuard(root, {
        egressId: 'eg-a',
        transport: 'http-connect',
        host: '198.51.100.1',
        port: 8001,
        expectedIp: '203.0.113.1',
        locale: 'en-US',
        timezone: 'America/Los_Angeles',
        country: 'US',
        label: 'US-A',
        exits: {
          'eg-b': {
            transport: 'http-connect',
            host: '198.51.100.2',
            port: 8002,
            expectedIp: '203.0.113.2',
            locale: 'ja-JP',
            timezone: 'Asia/Tokyo',
            country: 'JP',
            label: 'JP-B',
          },
          'eg-c': {
            transport: 'http-connect',
            host: '198.51.100.3',
            port: 8003,
            expectedIp: '203.0.113.3',
            locale: 'en-GB',
            timezone: 'Europe/London',
            country: 'GB',
            label: 'UK-C',
          },
          'eg-same-endpoint': {
            transport: 'http-connect',
            host: '198.51.100.1',
            port: 8001,
            expectedIp: '203.0.113.99',
          },
          'eg-same-ip': {
            transport: 'http-connect',
            host: '198.51.100.99',
            port: 8099,
            expectedIp: '203.0.113.2',
          },
        },
      });

      writeTestAuth(root, 'a@example.com', 'eg-a');
      writeTestAuth(root, 'b@example.com', 'eg-b');
      writeTestAuth(root, 'c@example.com', 'eg-c');
      writeTestAuth(root, 'dup-id@example.com', 'eg-a');
      writeTestAuth(root, 'dup-ep@example.com', 'eg-same-endpoint');
      writeTestAuth(root, 'dup-ip@example.com', 'eg-same-ip');
      writeActiveAccount(root, 'a@example.com');

      // Empty array rejected
      const vEmpty = validatePoolSelection(root, []);
      assert.equal(vEmpty.ok, false);
      assert.match(vEmpty.errors[0], /at least 1 account/i);

      // Unauthenticated account rejected
      const vMissing = validatePoolSelection(root, ['ghost@example.com']);
      assert.equal(vMissing.ok, false);
      assert.equal(vMissing.invalidAccounts[0]?.account, 'ghost@example.com');

      // By default (requireIndependentEgress=false), shared egressId / endpoint / expectedIp are ALLOWED with non-blocking sharedEgressGroups
      const vDefaultSharedId = validatePoolSelection(root, ['a@example.com', 'dup-id@example.com']);
      assert.equal(vDefaultSharedId.ok, true);
      assert.equal(vDefaultSharedId.conflicts.length, 0);
      assert.equal(vDefaultSharedId.sharedEgressGroups.length, 1);
      assert.equal(vDefaultSharedId.sharedEgressGroups[0].reason, 'shared_egress_id');

      const vDefaultSharedEp = validatePoolSelection(root, ['a@example.com', 'dup-ep@example.com']);
      assert.equal(vDefaultSharedEp.ok, true);
      assert.equal(vDefaultSharedEp.sharedEgressGroups[0].reason, 'shared_endpoint');

      const vDefaultSharedIp = validatePoolSelection(root, ['b@example.com', 'dup-ip@example.com']);
      assert.equal(vDefaultSharedIp.ok, true);
      assert.equal(vDefaultSharedIp.sharedEgressGroups[0].reason, 'shared_expected_ip');

      // Enabling pool via CLI with shared-egress accounts succeeds by default and schedules both!
      const sharedEn = await run(['pool', 'enable', '--accounts', 'a@example.com,dup-id@example.com', '--json']);
      assert.equal(sharedEn.code, 0);
      const sharedEnJson = JSON.parse(sharedEn.out);
      assert.equal(sharedEnJson.ok, true);
      assert.equal(sharedEnJson.status.eligibleCount, 2);
      assert.equal(sharedEnJson.status.totalCapacity, 28);
      assert.match(sharedEnJson.status.sharedEgressNotice || '', /eg-a/);

      // Under explicit requireIndependentEgress=true, shared egressId / endpoint / expectedIp are strictly rejected
      const vSameId = validatePoolSelection(root, ['a@example.com', 'dup-id@example.com'], { requireIndependentEgress: true });
      assert.equal(vSameId.ok, false);
      assert.equal(vSameId.conflicts.length, 1);
      assert.equal(vSameId.conflicts[0].reason, 'shared_egress_id');
      assert.deepEqual(vSameId.conflicts[0].accounts, ['a@example.com', 'dup-id@example.com']);

      const vSameEp = validatePoolSelection(root, ['a@example.com', 'dup-ep@example.com'], { requireIndependentEgress: true });
      assert.equal(vSameEp.ok, false);
      assert.equal(vSameEp.conflicts[0].reason, 'shared_endpoint');

      const vSameIp = validatePoolSelection(root, ['b@example.com', 'dup-ip@example.com'], { requireIndependentEgress: true });
      assert.equal(vSameIp.ok, false);
      assert.equal(vSameIp.conflicts[0].reason, 'shared_expected_ip');

      // Enable pool via CLI with whitelist [a, b] (3rd valid account c is NOT selected)
      const enRes = await run(['pool', 'enable', '--accounts', 'a@example.com,b@example.com', '--json']);
      assert.equal(enRes.code, 0);
      const enJson = JSON.parse(enRes.out);
      assert.equal(enJson.ok, true);
      assert.equal(enJson.status.mode, 'pool');
      assert.deepEqual(enJson.status.enabledAccounts, ['a@example.com', 'b@example.com']);
      assert.equal(enJson.status.eligibleCount, 2);
      assert.equal(enJson.status.totalCapacity, 28); // only a + b (2 * 14), NOT c
      assert.equal(enJson.status.accounts.find((x) => x.account === 'c@example.com')?.enabled, false);
      assert.equal(enJson.status.accounts.find((x) => x.account === 'c@example.com')?.eligible, false);

      // Attempting to overwrite with a conflicting selection when --require-independent-egress true MUST fail non-zero and preserve [a, b]
      const badSet = await run([
        'pool',
        'set',
        '--accounts',
        'a@example.com,dup-id@example.com',
        '--require-independent-egress',
        'true',
        '--json',
      ]);
      assert.equal(badSet.code, 1);
      const badJson = JSON.parse(badSet.out);
      assert.equal(badJson.ok, false);
      assert.equal(badJson.conflicts[0].reason, 'shared_egress_id');
      assert.deepEqual(readPoolConfig(root).enabledAccounts, ['a@example.com', 'b@example.com']);

      // Empty --accounts flag rejected
      const badEmpty = await run(['pool', 'set', '--accounts', '', '--json']);
      assert.equal(badEmpty.code, 1);
      assert.deepEqual(readPoolConfig(root).enabledAccounts, ['a@example.com', 'b@example.com']);

      // Scheduling with whitelist [a, b] NEVER picks c@example.com even when a & b are cooling down
      const t0 = 1_700_000_000_000;
      const p1 = selectPoolAccount(root, { now: t0 });
      assert.equal(p1.selected?.account, 'a@example.com');
      recordPoolAccountUsed(root, 'a@example.com', t0);
      const p2 = selectPoolAccount(root, { now: t0 + 10 });
      assert.equal(p2.selected?.account, 'b@example.com');
      setAccountCooldown(root, 'a@example.com', { durationMs: 60_000, now: t0 + 20 });
      setAccountCooldown(root, 'b@example.com', { durationMs: 60_000, now: t0 + 20 });
      const p3 = selectPoolAccount(root, { now: t0 + 25 });
      assert.equal(p3.selected, null, 'unchecked c@example.com must NEVER be scheduled');

      // Switching single <-> pool preserves enabledAccounts
      assert.equal((await run(['pool', 'disable', '--json'])).code, 0);
      assert.equal(readPoolConfig(root).mode, 'single');
      assert.deepEqual(readPoolConfig(root).enabledAccounts, ['a@example.com', 'b@example.com']);
      assert.equal((await run(['pool', 'enable', '--json'])).code, 0);
      assert.equal(readPoolConfig(root).mode, 'pool');
      assert.deepEqual(readPoolConfig(root).enabledAccounts, ['a@example.com', 'b@example.com']);

      // savePoolConfig & setPoolEnabledAccounts with null (--clear-accounts) reverts to backward-compat mode
      const cleared = await run(['pool', 'set', '--clear-accounts', '--json']);
      assert.equal(cleared.code, 0);
      assert.equal(readPoolConfig(root).enabledAccounts, null);
      assert.equal(setPoolEnabledAccounts(root, ['c@example.com']).ok, true);
      assert.equal(savePoolConfig(root, { enabledAccounts: ['a@example.com', 'c@example.com'] }).ok, true);
      assert.deepEqual(readPoolConfig(root).enabledAccounts, ['a@example.com', 'c@example.com']);
    } finally {
      for (const l of leases) l.release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('listConfiguredEgresses and gem egress list strip all proxy usernames, passwords, probeAuth, and rateLimit secrets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-egress-safe-'));
    try {
      writeGuard(root, {
        egressId: 'eg-socks-1',
        transport: 'socks5',
        host: '198.51.100.50',
        port: 1080,
        expectedIp: '203.0.113.50',
        username: 'SUPER_SECRET_PROXY_USER',
        password: 'SUPER_SECRET_PROXY_PASSWORD',
        probeAuth: { username: 'PROBE_USER_SECRET', password: 'PROBE_PASS_SECRET' },
        rateLimit: {
          host: '198.51.100.99',
          port: 443,
          servername: 'rl.example.com',
          token: 'RATE_LIMIT_BEARER_SECRET',
          ca: 'PRIVATE_CA_PEM_SECRET',
        },
        locale: 'en-US',
        timezone: 'America/Los_Angeles',
        country: 'US',
        label: 'US Primary',
        exits: {
          'eg-http-2': {
            transport: 'http-connect',
            host: '198.51.100.51',
            port: 8080,
            expectedIp: '203.0.113.51',
            username: 'SECOND_SECRET_USER',
            password: 'SECOND_SECRET_PASS',
            locale: 'ja-JP',
            timezone: 'Asia/Tokyo',
            country: 'JP',
            label: 'JP Secondary',
          },
        },
      });

      const list = listConfiguredEgresses(root);
      assert.equal(list.length, 2);
      assert.equal(list[0].egressId, 'eg-socks-1');
      assert.equal(list[0].type, 'socks5');
      assert.equal(list[0].host, '198.51.100.50');
      assert.equal(list[0].port, 1080);
      assert.equal(list[0].expectedIp, '203.0.113.50');
      assert.equal(list[0].country, 'US');
      assert.equal(list[0].tz, 'America/Los_Angeles');
      assert.equal(list[0].isDefault, true);
      assert.equal(list[1].egressId, 'eg-http-2');
      assert.equal(list[1].type, 'http-connect');
      assert.equal(list[1].isDefault, false);

      let out = '';
      let err = '';
      const code = await runGemCli(['egress', 'list', '--json', '--root', root], {
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
      });
      assert.equal(code, 0);
      assert.equal(err, '');

      const poolStatus = evaluatePoolStatus(root);
      assert.equal(poolStatus.configuredEgresses.length, 2);

      const combined = JSON.stringify(list) + '\n' + out + '\n' + JSON.stringify(poolStatus);
      for (const secret of [
        'SUPER_SECRET_PROXY_USER',
        'SUPER_SECRET_PROXY_PASSWORD',
        'PROBE_USER_SECRET',
        'PROBE_PASS_SECRET',
        'RATE_LIMIT_BEARER_SECRET',
        'PRIVATE_CA_PEM_SECRET',
        'SECOND_SECRET_USER',
        'SECOND_SECRET_PASS',
        '"username"',
        '"password"',
        '"probeAuth"',
        '"rateLimit"',
      ]) {
        assert.equal(combined.includes(secret), false, `Must never leak ${secret}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('upsertGuardEgress and gem egress upsert/probe preserve existing exits & secrets, refuse write on probe failure, and strip credentials from output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-egress-upsert-'));
    const guardPath = join(root, 'private', 'guard.json');
    const mockStartBridge = async () => ({
      host: '127.0.0.1',
      port: 19999,
      upstreamHost: '198.51.100.1',
      upstreamPort: 1080,
      block() {},
      dropAll() {},
      async close() {},
    });

    try {
      // Seed an existing guard.json with sensitive credentials, probeAuth, and rateLimit
      writeGuard(root, {
        egressId: 'jp-primary',
        transport: 'socks5',
        host: '198.51.100.10',
        port: 1080,
        expectedIp: '203.0.113.10',
        username: 'KEEP_PRIMARY_USER',
        password: 'KEEP_PRIMARY_PASSWORD',
        probeAuth: { username: 'KEEP_PROBE_USER', password: 'KEEP_PROBE_PASSWORD' },
        rateLimit: {
          host: '198.51.100.99',
          port: 443,
          servername: 'rl.example.com',
          token: 'KEEP_RL_TOKEN',
          ca: 'KEEP_RL_CA',
        },
        locale: 'ja-JP',
        timezone: 'Asia/Tokyo',
        country: 'JP',
        label: 'JP Primary',
        exits: {
          'us-existing': {
            transport: 'socks5',
            host: '198.51.100.20',
            port: 1081,
            expectedIp: '203.0.113.20',
            username: 'KEEP_US_USER',
            password: 'KEEP_US_PASSWORD',
            locale: 'en-US',
            timezone: 'America/Los_Angeles',
            country: 'US',
            label: 'US Existing',
          },
        },
      });
      const beforeRaw = readFileSync(guardPath, 'utf8');

      // 1. Probe failure MUST refuse to write guard.json
      await assert.rejects(
        () =>
          upsertGuardEgress(root, {
            egressId: 'sg-bad',
            type: 'http-connect',
            host: '198.51.100.30',
            port: 8080,
            startBridgeFn: mockStartBridge,
            probe: async () => {
              throw new Error('connect ECONNREFUSED');
            },
          }),
        /Egress probe failed/i,
      );
      assert.equal(readFileSync(guardPath, 'utf8'), beforeRaw, 'guard.json must remain untouched on probe failure');

      // 2. Successful upsert of a new http-connect exit writes 0600 atomically, preserves everything else, and sanitizes return
      const added = await upsertGuardEgress(root, {
        egressId: 'sg-new',
        type: 'http-connect',
        host: '198.51.100.31',
        port: 8888,
        region: 'SG',
        tz: 'Asia/Singapore',
        startBridgeFn: mockStartBridge,
        probe: async () => '203.0.113.31',
      });
      assert.equal(added.ok, true);
      assert.equal(added.created, true);
      assert.equal(added.probedIp, '203.0.113.31');
      assert.equal(added.egress.egressId, 'sg-new');
      assert.equal(added.egress.expectedIp, '203.0.113.31');
      assert.equal(added.egress.country, 'SG');
      assert.equal(added.egress.tz, 'Asia/Singapore');
      if (process.platform !== 'win32') {
        assert.equal(statSync(guardPath).mode & 0o777, 0o600);
      }

      // 3. Updating existing socks5 exit without passing username/password preserves its credentials & probeAuth
      const updated = await upsertGuardEgress(root, {
        egressId: 'jp-primary',
        type: 'socks5',
        host: '198.51.100.12',
        port: 1082,
        region: 'JP',
        tz: 'Asia/Tokyo',
        startBridgeFn: mockStartBridge,
        probe: async () => '203.0.113.12',
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.created, false);
      assert.equal(updated.probedIp, '203.0.113.12');

      const savedDoc = JSON.parse(readFileSync(guardPath, 'utf8'));
      assert.equal(savedDoc.username, 'KEEP_PRIMARY_USER');
      assert.equal(savedDoc.password, 'KEEP_PRIMARY_PASSWORD');
      assert.deepEqual(savedDoc.probeAuth, { username: 'KEEP_PROBE_USER', password: 'KEEP_PROBE_PASSWORD' });
      assert.equal(savedDoc.rateLimit.token, 'KEEP_RL_TOKEN');
      assert.equal(savedDoc.exits['us-existing'].password, 'KEEP_US_PASSWORD');
      assert.equal(savedDoc.exits['sg-new'].expectedIp, '203.0.113.31');

      // 4. CLI `gem egress upsert` and `gem egress probe` never leak secrets
      let out = '';
      let err = '';
      const upsertCode = await runGemCli(
        [
          'egress',
          'upsert',
          '--id',
          'de-cli',
          '--type',
          'http-connect',
          '--host',
          '198.51.100.40',
          '--port',
          '9000',
          '--region',
          'DE',
          '--tz',
          'Europe/Berlin',
          '--json',
          '--root',
          root,
        ],
        {
          stdout: (s) => { out += s; },
          stderr: (s) => { err += s; },
          upsertEgress: (r, opts) =>
            upsertGuardEgress(r, { ...opts, startBridgeFn: mockStartBridge, probe: async () => '203.0.113.40' }),
        },
      );
      assert.equal(upsertCode, 0, err);
      const cliUpsertJson = JSON.parse(out);
      assert.equal(cliUpsertJson.ok, true);
      assert.equal(cliUpsertJson.egress.egressId, 'de-cli');
      assert.equal(cliUpsertJson.probedIp, '203.0.113.40');

      const probeRes = await probeConfiguredEgress(root, 'jp-primary', {
        startBridgeFn: mockStartBridge,
        probe: async () => '203.0.113.12',
      });
      assert.equal(probeRes.expectedIp, '203.0.113.12');

      let probeOut = '';
      const probeCliCode = await runGemCli(['egress', 'probe', '--egress', 'de-cli', '--json', '--root', root], {
        stdout: (s) => { probeOut += s; },
        stderr: () => {},
        probeConfiguredEgress: (r, id) =>
          probeConfiguredEgress(r, id, { startBridgeFn: mockStartBridge, probe: async () => '203.0.113.40' }),
      });
      assert.equal(probeCliCode, 0);
      assert.equal(JSON.parse(probeOut).expectedIp, '203.0.113.40');

      const allReturned = JSON.stringify({ added, updated, cliUpsertJson, probeRes, probeOut });
      for (const secret of [
        'KEEP_PRIMARY_USER',
        'KEEP_PRIMARY_PASSWORD',
        'KEEP_PROBE_USER',
        'KEEP_PROBE_PASSWORD',
        'KEEP_RL_TOKEN',
        'KEEP_RL_CA',
        'KEEP_US_USER',
        'KEEP_US_PASSWORD',
      ]) {
        assert.equal(allReturned.includes(secret), false, `Must never leak ${secret}`);
      }

      // Check .mjs shim parity
      assert.equal(typeof gemPoolMjs.upsertGuardEgress, 'function');
      assert.equal(typeof gemPoolMjs.probeEgressEndpoint, 'function');
      assert.equal(typeof gemPoolMjs.clearCooldowns, 'function');
      assert.equal(typeof gemPoolMjs.setPoolGlobalSettings, 'function');
      assert.equal(typeof gemAuthMjs.setGemAccountEgress, 'function');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('setGemAccountEgress and gem auth set-egress reject missing egress/account, preserve tokens & deviceId, and never echo secrets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-auth-set-egress-'));
    try {
      writeGuard(root, makeStandardGuard());
      writeGemAuth(root, 'alice@example.com', {
        account: 'alice@example.com',
        egressId: 'eg-a',
        deviceId: 'dev-keep-123',
        clientInstanceId: 'inst-keep-456',
        access_token: 'SECRET_ACCESS_TOKEN_DO_NOT_LEAK',
        refresh_token: 'SECRET_REFRESH_TOKEN_DO_NOT_LEAK',
        tosAccepted: true,
        expires_at: 1_900_000_000_000,
      });

      // Missing egressId rejected
      assert.throws(() => setGemAccountEgress(root, 'alice@example.com', 'nonexistent-egress'), /not configured/i);
      // Missing account rejected
      assert.throws(() => setGemAccountEgress(root, 'ghost@example.com', 'eg-b'), /Account not found/i);

      // CLI rejection for nonexistent egress
      let badOut = '';
      const badCode = await runGemCli(
        ['auth', 'set-egress', 'alice@example.com', '--egress', 'missing-exit', '--json', '--root', root],
        { stdout: (s) => { badOut += s; }, stderr: () => {} },
      );
      assert.equal(badCode, 1);
      assert.equal(JSON.parse(badOut).ok, false);

      // Valid CLI rebind
      let okOut = '';
      let okErr = '';
      const okCode = await runGemCli(
        ['auth', 'set-egress', 'alice@example.com', '--egress', 'eg-b', '--json', '--root', root],
        { stdout: (s) => { okOut += s; }, stderr: (s) => { okErr += s; } },
      );
      assert.equal(okCode, 0, okErr);
      const parsed = JSON.parse(okOut);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.account, 'alice@example.com');
      assert.equal(parsed.previousEgressId, 'eg-a');
      assert.equal(parsed.egressId, 'eg-b');

      // Output MUST NOT contain tokens
      assert.equal(okOut.includes('SECRET_ACCESS_TOKEN_DO_NOT_LEAK'), false);
      assert.equal(okOut.includes('SECRET_REFRESH_TOKEN_DO_NOT_LEAK'), false);

      // Disk auth.json preserves all token & device fields with 0600 permissions
      const after = readGemAuth(root, 'alice@example.com');
      assert.equal(after.egressId, 'eg-b');
      assert.equal(after.access_token, 'SECRET_ACCESS_TOKEN_DO_NOT_LEAK');
      assert.equal(after.refresh_token, 'SECRET_REFRESH_TOKEN_DO_NOT_LEAK');
      assert.equal(after.deviceId, 'dev-keep-123');
      assert.equal(after.clientInstanceId, 'inst-keep-456');
      assert.equal(after.tosAccepted, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gem pool set --max-concurrent validates 1..15, preserves requireIndependentEgress=false default, and gem pool clear-cooldown clears single or all cooldowns', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-max-cd-'));
    const run = async (args) => {
      let out = '';
      let err = '';
      const code = await runGemCli([...args, '--root', root], {
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
      });
      return { code, out, err };
    };
    try {
      writeGuard(root, makeStandardGuard());
      writeTestAuth(root, 'a@example.com', 'eg-a');
      writeTestAuth(root, 'b@example.com', 'eg-b');
      writeActiveAccount(root, 'a@example.com');

      // Invalid max-concurrent bounds rejected
      assert.equal((await run(['pool', 'set', '--max-concurrent', '0', '--json'])).code, 2);
      assert.equal((await run(['pool', 'set', '--max-concurrent', '16', '--json'])).code, 2);
      assert.equal((await run(['pool', 'set', '--max-concurrent', 'abc', '--json'])).code, 2);

      // Valid max-concurrent=8 updates defaultMaxConcurrent and effective capacities, keeping requireIndependentEgress=false
      const setRes = await run(['pool', 'set', '--max-concurrent', '8', '--json']);
      assert.equal(setRes.code, 0, setRes.err);
      const setJson = JSON.parse(setRes.out);
      assert.equal(setJson.ok, true);
      assert.equal(setJson.status.defaultMaxConcurrent, 8);
      assert.equal(setJson.status.requireIndependentEgress, false);
      assert.equal(setJson.status.totalCapacity, 16);
      assert.equal(setJson.status.accounts.every((a) => a.maxConcurrent === 8), true);

      // Global helper also validates 1..15 and supports toggling requireIndependentEgress
      assert.throws(() => setPoolGlobalSettings(root, { maxConcurrent: 0 }), /between 1 and 15/i);
      assert.throws(() => setPoolGlobalSettings(root, { maxConcurrent: 16 }), /between 1 and 15/i);
      const toggleRes = await run(['pool', 'set', '--max-concurrent', '12', '--require-independent-egress', 'true', '--json']);
      assert.equal(toggleRes.code, 0);
      assert.equal(JSON.parse(toggleRes.out).status.requireIndependentEgress, true);
      assert.equal(JSON.parse(toggleRes.out).status.defaultMaxConcurrent, 12);
      assert.equal((await run(['pool', 'set', '--require-independent-egress', 'false', '--json'])).code, 0);
      assert.equal(readPoolConfig(root).requireIndependentEgress, false);

      // Cooldown clearing (single and all)
      const nowMs = Date.now();
      setAccountCooldown(root, 'a@example.com', { durationMs: 60_000, reason: '429', now: nowMs });
      setAccountCooldown(root, 'b@example.com', { durationMs: 60_000, reason: 'RESOURCE_EXHAUSTED', now: nowMs });

      const statusBefore = JSON.parse((await run(['pool', 'status', '--json'])).out);
      assert.ok(statusBefore.accounts.find((x) => x.account === 'a@example.com').cooldownRemainingMs > 0);
      assert.ok(statusBefore.accounts.find((x) => x.account === 'b@example.com').cooldownRemainingMs > 0);

      // Clear single account cooldown
      const clearOne = await run(['pool', 'clear-cooldown', 'a@example.com', '--json']);
      assert.equal(clearOne.code, 0);
      const clearOneJson = JSON.parse(clearOne.out);
      assert.equal(clearOneJson.ok, true);
      assert.deepEqual(clearOneJson.cleared, ['a@example.com']);
      assert.equal(clearOneJson.status.accounts.find((x) => x.account === 'a@example.com').cooldownRemainingMs, 0);
      assert.ok(clearOneJson.status.accounts.find((x) => x.account === 'b@example.com').cooldownRemainingMs > 0);

      // Clear all remaining cooldowns
      setAccountCooldown(root, 'a@example.com', { durationMs: 60_000, reason: '429', now: nowMs });
      const clearAll = await run(['pool', 'clear-cooldown', '--json']);
      assert.equal(clearAll.code, 0);
      const clearAllJson = JSON.parse(clearAll.out);
      assert.equal(clearAllJson.ok, true);
      assert.deepEqual(clearAllJson.cleared, ['a@example.com', 'b@example.com']);
      assert.equal(clearAllJson.status.accounts.every((x) => x.cooldownRemainingMs === 0), true);
      assert.deepEqual(clearAllAccountCooldowns(root), { cleared: [], count: 0 });
      assert.equal(clearCooldowns(root).count, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
