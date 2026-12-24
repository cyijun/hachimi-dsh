import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  disablePoolMode,
  enablePoolMode,
  evaluatePoolStatus,
  isJanusConcurrencyLimitError,
  POOL_DEFAULT_MAX_CONCURRENT,
  readAccountCooldowns,
  readPoolConfig,
  recordPoolAccountUsed,
  scanAccountLeases,
  scanAllLeases,
  selectPoolAccount,
  setAccountCooldown,
  setPoolAccountConfig,
  writeActiveAccount,
  writeGemAuth,
  writePoolConfig,
} from '../../packages/gem-runtime/index.ts';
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

  it('strictly enforces independent egress (missing egressId, missing guard exit, shared egressId, shared host:port, shared expectedIp)', () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-pool-egress-'));
    try {
      writeGuard(root, makeStandardGuard());

      // Case 1: two accounts sharing the exact same egressId
      writeTestAuth(root, 'a@example.com', 'eg-a');
      writeTestAuth(root, 'b@example.com', 'eg-a');
      const st1 = evaluatePoolStatus(root);
      assert.equal(st1.eligibleCount, 0);
      assert.equal(st1.accounts.find((x) => x.account === 'a@example.com')?.eligible, false);
      assert.match(st1.accounts.find((x) => x.account === 'a@example.com')?.independentEgress.reason || '', /shared egressId/);
      assert.equal(enablePoolMode(root).ok, false, 'must refuse enabling pool when zero accounts have independent egress');

      // Disabling b makes a eligible
      const disB = setPoolAccountConfig(root, 'b@example.com', { enabled: false });
      assert.equal(disB.ok, true);
      assert.equal(disB.status.eligibleCount, 1);
      assert.equal(disB.status.accounts.find((x) => x.account === 'a@example.com')?.eligible, true);

      // Trying to re-enable b while sharing egressId with a MUST be rejected
      const reEnableB = setPoolAccountConfig(root, 'b@example.com', { enabled: true });
      assert.equal(reEnableB.ok, false);
      assert.match(reEnableB.error || '', /shared egressId/);

      // Case 2: distinct egressIds with SAME proxy host:port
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

      // Status JSON shows dup & a conflicting, b eligible
      const st0 = await run(['pool', 'status', '--json']);
      assert.equal(st0.code, 0);
      const parsed0 = JSON.parse(st0.out);
      assert.equal(parsed0.mode, 'single');
      assert.equal(parsed0.defaultMaxConcurrent, 14);
      assert.equal(parsed0.eligibleCount, 1);

      // Disable dup@example.com -> now a and b are both eligible
      const disDup = await run(['pool', 'set', 'dup@example.com', '--enabled', 'false', '--json']);
      assert.equal(disDup.code, 0);
      assert.equal(JSON.parse(disDup.out).status.eligibleCount, 2);

      // Attempting to re-enable dup fails with clear conflict error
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
});
