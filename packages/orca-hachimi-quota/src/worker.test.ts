import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, test } from 'orca/testing'
import {
  backupAndCommentCordisHardcode,
  buildStatusBarItem,
  computeEffectivePollIntervalMinutes,
  computeEgressConflicts,
  computeJitteredDelayMs,
  computeRateLimitBackoffMinutes,
  createQuotaController,
  detectCordisHardcodeWarning,
  resolveGemCliPath,
  sanitizeText
} from './worker'
import type { CliRunner, LoginChildHandle, LoginSpawner } from './worker'

function makeMockOrca(
  storageInit: Record<string, unknown> = {},
  settingsInit: Record<string, unknown> = { pollIntervalMinutes: 30 }
) {
  const storage = new Map<string, unknown>(Object.entries(storageInit))
  const settingsStore: Record<string, unknown> = { ...settingsInit }
  const settingsWrites: Array<{ key: string; value: unknown }> = []
  const posts: Array<{ event: string; payload: unknown }> = []
  const statusUpdates: unknown[] = []
  const orca = {
    storage: {
      get: async (k: string) => storage.get(k) ?? null,
      set: async (k: string, v: unknown) => {
        storage.set(k, v)
      },
      delete: async (k: string) => {
        storage.delete(k)
      },
      keys: async () => [...storage.keys()],
      onDidChange: () => ({ dispose() {} })
    },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (key: string, value: unknown) => {
        settingsStore[key] = value
        settingsWrites.push({ key, value })
      },
      onDidChange: () => ({ dispose() {} })
    },
    panels: {
      handle: () => ({ dispose() {} }),
      post: (event: string, payload: unknown) => {
        posts.push({ event, payload })
      }
    },
    host: {
      has: () => true,
      call: async (method: string, params: unknown) => {
        if (method === 'statusBar.update') statusUpdates.push(params)
        return { ok: true }
      }
    }
  }
  return {
    orca: orca as unknown as Parameters<typeof createQuotaController>[0],
    posts,
    statusUpdates,
    storage,
    settingsStore,
    settingsWrites
  }
}

function makeFakeLoginChild() {
  const stdoutListeners: Array<(c: string) => void> = []
  const stderrListeners: Array<(c: string) => void> = []
  const exitListeners: Array<(code: number | null, signal: string | null) => void> = []
  const errorListeners: Array<(err: Error) => void> = []
  const stdinChunks: string[] = []
  let stdinEnded = false
  const killSignals: string[] = []

  const handle: LoginChildHandle = {
    onStdout: (cb) => stdoutListeners.push(cb),
    onStderr: (cb) => stderrListeners.push(cb),
    onExit: (cb) => exitListeners.push(cb),
    onError: (cb) => errorListeners.push(cb),
    writeStdin: (t) => stdinChunks.push(t),
    endStdin: () => {
      stdinEnded = true
    },
    kill: (sig = 'SIGTERM') => {
      killSignals.push(sig)
    }
  }

  return {
    handle,
    stdinChunks,
    isStdinEnded: () => stdinEnded,
    killSignals,
    emitStdout: (s: string) => stdoutListeners.forEach((fn) => fn(s)),
    emitStderr: (s: string) => stderrListeners.forEach((fn) => fn(s)),
    emitExit: (code: number | null, signal: string | null = null) =>
      exitListeners.forEach((fn) => fn(code, signal)),
    emitError: (err: Error) => errorListeners.forEach((fn) => fn(err))
  }
}

test('default 30m refresh + legacy 5m migration + ±20% jitter + multi-device (2/3 devices) adaptive throttling', async () => {
  // Pure math checks
  assert.deepEqual(computeEffectivePollIntervalMinutes(30, 0), { effectiveMinutes: 30, multiDeviceThrottled: false })
  assert.deepEqual(computeEffectivePollIntervalMinutes(30, 1), { effectiveMinutes: 30, multiDeviceThrottled: false })
  assert.deepEqual(computeEffectivePollIntervalMinutes(30, 2), { effectiveMinutes: 45, multiDeviceThrottled: true })
  assert.deepEqual(computeEffectivePollIntervalMinutes(30, 3), { effectiveMinutes: 60, multiDeviceThrottled: true })
  assert.deepEqual(computeEffectivePollIntervalMinutes(60, 3), { effectiveMinutes: 90, multiDeviceThrottled: true })
  assert.deepEqual(computeEffectivePollIntervalMinutes(0, 4), { effectiveMinutes: 0, multiDeviceThrottled: false })

  // ±20% jitter bounds
  assert.equal(computeJitteredDelayMs(30 * 60_000, () => 0), 24 * 60_000)
  assert.equal(computeJitteredDelayMs(30 * 60_000, () => 0.5), 30 * 60_000)
  assert.equal(computeJitteredDelayMs(30 * 60_000, () => 1), 36 * 60_000)

  // 429 exponential backoff curve
  assert.equal(computeRateLimitBackoffMinutes(1), 45)
  assert.equal(computeRateLimitBackoffMinutes(2), 60)
  assert.equal(computeRateLimitBackoffMinutes(3), 90)
  assert.equal(computeRateLimitBackoffMinutes(5), 90)

  // Smooth migration from legacy v0.4 5-minute default to 30m + timer scheduling with ±20% jitter
  const scheduledDelays: number[] = []
  let latestTimerCb: (() => void) | null = null
  const calls: string[][] = []
  const nowMs = 1_798_050_000_000

  const env = makeMockOrca({}, { pollIntervalMinutes: 5 })
  const ctrl = createQuotaController(env.orca, {
    now: () => nowMs,
    rng: () => 0.25, // 0.8 + 0.25 * 0.4 = 0.9x
    schedulePolling: true,
    setTimer: (fn, ms) => {
      scheduledDelays.push(ms)
      latestTimerCb = fn
      return scheduledDelays.length as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: () => {},
    cordisPatchPath: null,
    runCli: async (args) => {
      calls.push(args)
      if (args[0] === 'auth' && args[1] === 'list') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            { account: 'a@example.com', egressId: 'us-agy', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true }
          ])
        }
      }
      if (args[0] === 'pool' && args[1] === 'status') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            mode: 'single',
            defaultMaxConcurrent: 14,
            requireIndependentEgress: false,
            enabledAccounts: null,
            configuredEgresses: [],
            totalActiveLeases: 0,
            totalCapacity: 14,
            enabledCount: 1,
            eligibleCount: 1,
            warnings: [],
            accounts: []
          })
        }
      }
      if (args[0] === 'quota') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            account: args[2],
            tierName: 'Ultra',
            reading: { status: 'allowed', windows: { five_hour: { utilization: 0.1 } } }
          })
        }
      }
      if (args[0] === 'sessions') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            account: args[2],
            totalCount: 20,
            activeCount: 1,
            recentActiveCount: 2,
            sessions: [{ cid: 'c1', title: 'Test task', status: 'active', updatedAtMs: nowMs - 60_000, deviceHost: 'mac-1' }]
          })
        }
      }
      if (args[0] === 'devices') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            account: args[2],
            deviceCount: 3,
            devices: [
              { host: 'mac-1', updatedAtMs: nowMs - 10_000, toolDeclCount: 8 },
              { host: 'mac-2', updatedAtMs: nowMs - 3_600_000, toolDeclCount: 4 },
              { host: 'old-host', updatedAtMs: nowMs - 48 * 3_600_000, toolDeclCount: 0 } // > 24h old!
            ]
          })
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  await ctrl.start()
  const st1 = await ctrl.getState()
  assert.equal(st1.pollIntervalMinutes, 30, 'legacy 5m default must migrate to 30m')
  assert.equal(st1.refreshPolicy.effectiveIntervalMinutes, 30)
  assert.equal(env.settingsStore.pollIntervalMinutes, 30)
  // 30m * 0.9 = 27m
  assert.equal(scheduledDelays.at(-1), 27 * 60_000)

  // Background startup & timer MUST NEVER call sessions or devices!
  assert.equal(calls.filter((c) => c[0] === 'sessions').length, 0)
  assert.equal(calls.filter((c) => c[0] === 'devices').length, 0)

  // Simulate background timer firing -> still ZERO sessions/devices calls!
  assert.ok(latestTimerCb)
  latestTimerCb!()
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(calls.filter((c) => c[0] === 'sessions').length, 0)
  assert.equal(calls.filter((c) => c[0] === 'devices').length, 0)
  assert.equal(calls.filter((c) => c[0] === 'quota').length, 2)

  // Now trigger on-demand cloud.query -> 2 active devices within 24h (old-host excluded) -> throttles to 45m!
  const afterCloud = await ctrl.queryCloudActivity('a@example.com')
  assert.equal(calls.filter((c) => c[0] === 'sessions').length, 1)
  assert.equal(calls.filter((c) => c[0] === 'devices').length, 1)
  assert.equal(afterCloud.cloudActivity?.activeDeviceCount24h, 2)
  assert.equal(afterCloud.cloudActivity?.sessions[0]?.title, 'Test task')
  assert.equal(afterCloud.refreshPolicy.activeDeviceCount, 2)
  assert.equal(afterCloud.refreshPolicy.effectiveIntervalMinutes, 45)
  assert.equal(afterCloud.refreshPolicy.multiDeviceThrottled, true)
  // 45m * 0.9 = 40.5m
  assert.equal(scheduledDelays.at(-1), Math.round(45 * 60_000 * 0.9))

  // Switch to manual-only (0) -> clears timer and sets effectiveIntervalMinutes = 0
  const manualState = await ctrl.setPollInterval(0)
  assert.equal(manualState.pollIntervalMinutes, 0)
  assert.equal(manualState.refreshPolicy.effectiveIntervalMinutes, 0)
  assert.equal(manualState.refreshPolicy.nextRefreshAtMs, null)

  ctrl.dispose()
})

test('pool mode polls serially with random stagger (1500-3000ms), supports 429 exponential backoff, and supports single-card refreshAccount', async () => {
  let inflightQuota = 0
  let maxObservedConcurrency = 0
  const sleepCalls: number[] = []
  const quotaOrder: string[] = []
  let failWith429On: string | null = null
  const nowMs = 1_798_050_000_000

  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    now: () => nowMs,
    rng: () => 0.5, // midpoint of [1500, 3000] => 2250ms
    staggerRangeMs: [1500, 3000],
    sleep: async (ms) => {
      sleepCalls.push(ms)
    },
    schedulePolling: false,
    cordisPatchPath: null,
    runCli: async (args) => {
      if (args[0] === 'auth' && args[1] === 'list') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            { account: 'a@example.com', egressId: 'eg-1', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true },
            { account: 'b@example.com', egressId: 'eg-1', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false },
            { account: 'c@example.com', egressId: 'eg-1', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false },
            { account: 'off@example.com', egressId: 'eg-1', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false }
          ])
        }
      }
      if (args[0] === 'pool' && args[1] === 'status') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            mode: 'pool',
            defaultMaxConcurrent: 14,
            requireIndependentEgress: false,
            enabledAccounts: ['a@example.com', 'b@example.com', 'c@example.com'],
            configuredEgresses: [
              { egressId: 'eg-1', type: 'http-connect', host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.1', label: 'E1', country: 'US', region: 'US', tz: 'UTC', isDefault: true }
            ],
            totalActiveLeases: 1,
            totalCapacity: 42,
            enabledCount: 3,
            eligibleCount: 3,
            warnings: [],
            accounts: []
          })
        }
      }
      if (args[0] === 'quota') {
        const acct = args[2]
        quotaOrder.push(acct)
        inflightQuota += 1
        maxObservedConcurrency = Math.max(maxObservedConcurrency, inflightQuota)
        await new Promise((r) => setTimeout(r, 5))
        inflightQuota -= 1
        if (failWith429On === acct) {
          return { code: 1, stdout: '', stderr: 'HTTP 429 RESOURCE_EXHAUSTED: too many requests' }
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            account: acct,
            tierName: 'Ultra',
            reading: {
              status: 'allowed',
              windows: {
                five_hour: { utilization: acct === 'a@example.com' ? 0.2 : acct === 'b@example.com' ? 0.4 : 0.6, resetsAt: 1798061051 },
                seven_day: { utilization: 0.1, resetsAt: 1798611851 }
              }
            }
          })
        }
      }
      if (args[0] === 'sessions' || args[0] === 'devices') {
        throw new Error(`background/pool refresh must NEVER call ${args[0]}`)
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  await ctrl.start()
  assert.equal(maxObservedConcurrency, 1, 'pool quota refresh must be strictly serial')
  assert.deepEqual(quotaOrder, ['a@example.com', 'b@example.com', 'c@example.com'])
  assert.deepEqual(sleepCalls, [2250, 2250], 'must stagger between accounts in 1500..3000ms range')
  assert.equal((await ctrl.getState()).quotaByAccount['off@example.com'], undefined)

  // Single-card independent refreshAccount: ONLY queries b@example.com, ZERO stagger sleep!
  quotaOrder.length = 0
  sleepCalls.length = 0
  const afterSingle = await ctrl.refreshAccount('b@example.com')
  assert.deepEqual(quotaOrder, ['b@example.com'])
  assert.deepEqual(sleepCalls, [])
  assert.equal(afterSingle.quotaByAccount['b@example.com']?.fiveHourUsedPercent, 40)

  // 429 exponential backoff: 1st hit -> 45m backoff & immediately stops remaining accounts in batch!
  quotaOrder.length = 0
  failWith429On = 'a@example.com'
  const after429First = await ctrl.refreshSelected({ reloadAccounts: false })
  assert.deepEqual(quotaOrder, ['a@example.com'], 'must stop batch immediately on 429 instead of hammering b/c')
  assert.equal(after429First.refreshPolicy.consecutiveRateLimits, 1)
  assert.equal(after429First.refreshPolicy.backoffUntilMs, nowMs + 45 * 60_000)

  // 2nd consecutive 429 -> 60m backoff
  const after429Second = await ctrl.refreshAccount('a@example.com')
  assert.equal(after429Second.refreshPolicy.consecutiveRateLimits, 2)
  assert.equal(after429Second.refreshPolicy.backoffUntilMs, nowMs + 60 * 60_000)

  // 3rd consecutive 429 -> 90m backoff
  const after429Third = await ctrl.refreshAccount('a@example.com')
  assert.equal(after429Third.refreshPolicy.consecutiveRateLimits, 3)
  assert.equal(after429Third.refreshPolicy.backoffUntilMs, nowMs + 90 * 60_000)

  // Recovery on success resets backoff
  failWith429On = null
  const recovered = await ctrl.refreshAccount('a@example.com')
  assert.equal(recovered.refreshPolicy.consecutiveRateLimits, 0)
  assert.equal(recovered.refreshPolicy.backoffUntilMs, null)

  ctrl.dispose()
})

test('cold-start cache hydration & restart debounce skips immediate network fetch when cache is fresh (< effectiveIntervalMs * 0.5)', async () => {
  const nowMs = 1_798_050_000_000
  const fetched10MinAgo = nowMs - 10 * 60_000 // < 15m (half of 30m)
  const quotaCalls: string[] = []
  const scheduledDelays: number[] = []

  const env = makeMockOrca(
    {
      hachimiQuotaState: {
        pollSettingsSchemaVersion: 2,
        selectedAccount: 'a@example.com',
        lastSuccessAtMs: fetched10MinAgo,
        cacheByAccount: {
          'a@example.com': {
            ok: true,
            account: 'a@example.com',
            fetchedAtMs: fetched10MinAgo,
            egressId: 'us-agy',
            exitIp: '203.0.113.10',
            tierName: 'Ultra',
            status: 'allowed',
            fiveHour: { usedPercent: 18, utilization: 0.18, resetsAtMs: nowMs + 3600_000, remaining: 39000, total: 48000 },
            sevenDay: { usedPercent: 7, utilization: 0.07, resetsAtMs: nowMs + 86400_000, remaining: 900000, total: 967680 },
            error: null
          }
        },
        cloudCacheByAccount: {},
        pool: null
      }
    },
    { pollIntervalMinutes: 30 }
  )

  const ctrl = createQuotaController(env.orca, {
    now: () => nowMs,
    rng: () => 0.5, // 1.0x
    schedulePolling: true,
    setTimer: (_fn, ms) => {
      scheduledDelays.push(ms)
      return 1 as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: () => {},
    cordisPatchPath: null,
    runCli: async (args) => {
      if (args[0] === 'auth' && args[1] === 'list') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            { account: 'a@example.com', egressId: 'us-agy', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true }
          ])
        }
      }
      if (args[0] === 'pool' && args[1] === 'status') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            mode: 'single',
            defaultMaxConcurrent: 14,
            requireIndependentEgress: false,
            enabledAccounts: null,
            configuredEgresses: [],
            totalActiveLeases: 0,
            totalCapacity: 14,
            enabledCount: 1,
            eligibleCount: 1,
            warnings: [],
            accounts: []
          })
        }
      }
      if (args[0] === 'quota') {
        quotaCalls.push(args[2])
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, account: args[2] }) }
      }
      return { code: 1, stdout: '', stderr: '' }
    }
  })

  await ctrl.start()
  const st = await ctrl.getState()
  assert.equal(quotaCalls.length, 0, 'must skip immediate network request when cache is fresh (< 0.5 * effectiveInterval)')
  assert.equal(st.snapshot?.fiveHour?.usedPercent, 18, 'must immediately hydrate cached snapshot')
  // Remaining time = 30m - 10m = 20m (with rng=0.5 => 1.0x)
  assert.equal(scheduledDelays.at(-1), 20 * 60_000)
  ctrl.dispose()
})

test('management RPCs: setAccountEgress, removeAccount, upsertEgress, updatePoolSettings, clearPoolCooldown, and cordis.fixHardcode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cordis-fix-test-'))
  const cordisFile = join(dir, 'cordis.patch.yml')
  writeFileSync(
    cordisFile,
    [
      '- insert:',
      '    - id: dsh-hachimi-acp',
      '      name: /path/to/index.mjs',
      '      config:',
      '        provider: deepseek-account',
      '        account: alpha@example.com',
      '        egressId: us-agy',
      '    - id: other-plugin',
      '      config:',
      '        account: keep-other@example.com'
    ].join('\n') + '\n',
    'utf8'
  )

  const cliCalls: string[][] = []
  let accounts = [
    { account: 'alpha@example.com', egressId: 'us-agy', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true },
    { account: 'beta@example.com', egressId: 'jp-8765', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false }
  ]
  let maxConcurrent = 14
  let requireIndependentEgress = false
  let betaCooldownMs = 45_000

  const makePoolPayload = () => ({
    mode: 'pool',
    defaultMaxConcurrent: maxConcurrent,
    requireIndependentEgress,
    enabledAccounts: accounts.map((a) => a.account),
    configuredEgresses: [
      { egressId: 'us-agy', type: 'http-connect', host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.1', label: 'US', country: 'US', region: 'US', tz: 'UTC', isDefault: true },
      { egressId: 'jp-8765', type: 'http-connect', host: '198.51.100.2', port: 8002, expectedIp: '203.0.113.2', label: 'JP', country: 'JP', region: 'JP', tz: 'Asia/Tokyo', isDefault: false }
    ],
    totalActiveLeases: 1,
    totalCapacity: accounts.length * maxConcurrent,
    enabledCount: accounts.length,
    eligibleCount: accounts.length,
    warnings: [],
    accounts: accounts.map((a) => ({
      account: a.account,
      enabled: true,
      eligible: true,
      ineligibleReasons: [],
      egressId: a.egressId,
      endpoint: '198.51.100.1:8001',
      expectedIp: '203.0.113.1',
      independentEgress: { ok: true, reason: null },
      activeLeases: a.account === 'alpha@example.com' ? 1 : 0,
      maxConcurrent,
      cooldownRemainingMs: a.account === 'beta@example.com' ? betaCooldownMs : 0
    }))
  })

  try {
    const env = makeMockOrca({}, { pollIntervalMinutes: 0 }) // manual-only to isolate management RPCs
    const ctrl = createQuotaController(env.orca, {
      now: () => 1_798_050_000_000,
      schedulePolling: false,
      cordisPatchPath: cordisFile,
      runCli: async (args) => {
        cliCalls.push(args)
        if (args[0] === 'auth' && args[1] === 'list') {
          return { code: 0, stderr: '', stdout: JSON.stringify(accounts) }
        }
        if (args[0] === 'pool' && args[1] === 'status') {
          return { code: 0, stderr: '', stdout: JSON.stringify(makePoolPayload()) }
        }
        if (args[0] === 'auth' && args[1] === 'use') {
          return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, activeAccount: args[2] }) }
        }
        if (args[0] === 'auth' && args[1] === 'set-egress') {
          accounts = accounts.map((a) => (a.account === args[2] ? { ...a, egressId: args[4] } : a))
          return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, account: args[2], egressId: args[4] }) }
        }
        if (args[0] === 'auth' && args[1] === 'remove') {
          accounts = accounts.filter((a) => a.account !== args[2])
          return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, removed: true, account: args[2] }) }
        }
        if (args[0] === 'egress' && args[1] === 'upsert') {
          return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, created: true, probedIp: '203.0.113.88' }) }
        }
        if (args[0] === 'pool' && args[1] === 'set') {
          const maxIdx = args.indexOf('--max-concurrent')
          if (maxIdx !== -1) maxConcurrent = Number(args[maxIdx + 1])
          const reqIdx = args.indexOf('--require-independent-egress')
          if (reqIdx !== -1) requireIndependentEgress = args[reqIdx + 1] === 'true'
          return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, status: makePoolPayload() }) }
        }
        if (args[0] === 'pool' && args[1] === 'clear-cooldown') {
          betaCooldownMs = 0
          return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, cleared: ['beta@example.com'], count: 1, status: makePoolPayload() }) }
        }
        return { code: 1, stdout: '', stderr: 'unexpected' }
      }
    })

    await ctrl.start()
    assert.ok((await ctrl.getState()).cordisHardcodeWarning)

    // 1. cordis.fixHardcode ensures active-account.json via `auth use`, creates .bak-<ts>, comments out hardcoding, clears warning!
    const fixedState = await ctrl.fixCordisHardcode()
    assert.equal(fixedState.cordisHardcodeWarning, null)
    assert.match(fixedState.lastNotice ?? '', /\.bak-/)
    assert.ok(cliCalls.some((c) => c[0] === 'auth' && c[1] === 'use' && c[2] === 'alpha@example.com'))
    const filesInDir = readdirSync(dir)
    const bakFile = filesInDir.find((f) => f.startsWith('cordis.patch.yml.bak-'))
    assert.ok(bakFile && existsSync(join(dir, bakFile)))
    const patchedText = readFileSync(cordisFile, 'utf8')
    assert.match(patchedText, /^\s+# account: alpha@example\.com$/m)
    assert.match(patchedText, /^\s+# egressId: us-agy$/m)
    assert.match(patchedText, /^\s+account: keep-other@example\.com$/m, 'other plugins must remain untouched')

    // 2. setAccountEgress
    const rebound = await ctrl.setAccountEgress('alpha@example.com', 'jp-8765')
    assert.equal(rebound.accounts.find((a) => a.account === 'alpha@example.com')?.egressId, 'jp-8765')
    assert.ok(cliCalls.some((c) => c.join(' ') === 'auth set-egress alpha@example.com --egress jp-8765 --json'))

    // 3. upsertEgress (validates IPv4 & passes array args without storing password)
    const badIp = await ctrl.upsertEgress({ egressId: 'sg-1', type: 'http-connect', host: 'not-an-ip', port: 8080 })
    assert.match(badIp.lastError ?? '', /IPv4/)

    const upserted = await ctrl.upsertEgress({
      egressId: 'sg-1',
      type: 'socks5',
      host: '198.51.100.88',
      port: 1080,
      region: 'SG',
      tz: 'Asia/Singapore',
      username: 'SECRET_SOCKS_USER',
      password: 'SECRET_SOCKS_PASSWORD'
    })
    assert.equal(upserted.lastError, null)
    assert.match(upserted.lastNotice ?? '', /203\.0\.113\.88/)
    const serializedStateAndStorage = JSON.stringify(upserted) + JSON.stringify([...env.storage.entries()])
    assert.equal(serializedStateAndStorage.includes('SECRET_SOCKS_PASSWORD'), false)
    assert.equal(serializedStateAndStorage.includes('SECRET_SOCKS_USER'), false)

    // 4. updatePoolSettings (maxConcurrent range validation + requireIndependentEgress)
    const badMax = await ctrl.updatePoolSettings({ maxConcurrent: 16 })
    assert.match(badMax.lastError ?? '', /1–15/)
    const updatedPool = await ctrl.updatePoolSettings({ maxConcurrent: 10, requireIndependentEgress: true })
    assert.equal(updatedPool.pool?.defaultMaxConcurrent, 10)
    assert.equal(updatedPool.requireIndependentEgress, true)

    // 5. clearPoolCooldown
    const clearedCd = await ctrl.clearPoolCooldown()
    assert.equal(clearedCd.pool?.accountsByEmail['beta@example.com']?.cooldownRemainingMs, 0)
    assert.match(clearedCd.lastNotice ?? '', /已清除 1 个账号/)

    // 6. removeAccount
    const removed = await ctrl.removeAccount('beta@example.com')
    assert.equal(removed.accounts.some((a) => a.account === 'beta@example.com'), false)
    assert.ok(cliCalls.some((c) => c.join(' ') === 'auth remove beta@example.com --yes'))

    ctrl.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manages PKCE login lifecycle: --no-browser paste callback, AUTH_URL extraction, cancel, timeout, dispose cleanup, and secret redaction', async () => {
  const spawnedCalls: string[][] = []
  let fakeChild = makeFakeLoginChild()
  let authAccounts = [
    { account: 'a@example.com', egressId: 'eg-a', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true }
  ]
  const quotaCalls: string[] = []

  const runCli: CliRunner = async (args) => {
    if (args[0] === 'auth' && args[1] === 'list') {
      return { code: 0, stderr: '', stdout: JSON.stringify(authAccounts) }
    }
    if (args[0] === 'pool' && args[1] === 'status') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          mode: 'single',
          defaultMaxConcurrent: 14,
          enabledAccounts: null,
          configuredEgresses: [
            { egressId: 'eg-a', type: 'http-connect', host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.1', label: 'A', country: 'US', region: 'US', tz: 'UTC', isDefault: true },
            { egressId: 'eg-b', type: 'socks5', host: '198.51.100.2', port: 1080, expectedIp: '203.0.113.2', label: 'B', country: 'JP', region: 'JP', tz: 'UTC', isDefault: false }
          ],
          totalActiveLeases: 0,
          totalCapacity: 14,
          enabledCount: 1,
          eligibleCount: 1,
          warnings: [],
          accounts: []
        })
      }
    }
    if (args[0] === 'quota') {
      quotaCalls.push(args[2])
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, account: args[2], reading: { status: 'allowed', windows: { five_hour: { utilization: 0.1 } } } }) }
    }
    return { code: 1, stdout: '', stderr: '' }
  }

  const spawnLogin: LoginSpawner = (args) => {
    spawnedCalls.push(args)
    fakeChild = makeFakeLoginChild()
    return fakeChild.handle
  }

  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    runCli,
    spawnLogin,
    now: () => 1798050000000,
    schedulePolling: false,
    loginTimeoutMs: 60,
    cordisPatchPath: null
  })
  await ctrl.start()
  assert.deepEqual(quotaCalls, ['a@example.com'])

  // 1. Invalid email / egressId rejected before spawning
  const badEmail = await ctrl.startLogin({ account: 'not-an-email', egressId: 'eg-b', noBrowser: true })
  assert.equal(badEmail.loginFlow.status, 'error')
  assert.equal(spawnedCalls.length, 0)

  const badEgress = await ctrl.startLogin({ account: 'new@example.com', egressId: 'eg-unknown', noBrowser: true })
  assert.equal(badEgress.loginFlow.status, 'error')
  assert.equal(spawnedCalls.length, 0)

  // 2. Valid --no-browser login flow
  const started = await ctrl.startLogin({ account: 'new@example.com', egressId: 'eg-b', noBrowser: true })
  assert.equal(started.loginFlow.status, 'awaiting_paste')
  assert.deepEqual(spawnedCalls[0], ['auth', 'login', '--account', 'new@example.com', '--egress', 'eg-b', '--no-browser'])

  fakeChild.emitStderr('AUTH_URL=https://accounts.google.com/o/oauth2/auth?state=st1&code_challenge=cc1\n')
  assert.equal(
    (await ctrl.getState()).loginFlow.authUrl,
    'https://accounts.google.com/o/oauth2/auth?state=st1&code_challenge=cc1'
  )

  const submitted = await ctrl.submitLoginCallback('http://127.0.0.1:49152/?state=st1&code=code_ok')
  assert.equal(submitted.loginFlow.status, 'exchanging')
  assert.deepEqual(fakeChild.stdinChunks, ['http://127.0.0.1:49152/?state=st1&code=code_ok\n'])
  assert.equal(fakeChild.isStdinEnded(), true)

  authAccounts = [
    ...authAccounts,
    { account: 'new@example.com', egressId: 'eg-b', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false }
  ]
  fakeChild.emitExit(0)
  await new Promise((r) => setTimeout(r, 20))
  const afterOk = await ctrl.getState()
  assert.equal(afterOk.loginFlow.status, 'succeeded')
  assert.equal(afterOk.accounts.length, 2)
  assert.deepEqual(quotaCalls, ['a@example.com'], 'login completion must NOT poll new account quota automatically')

  // 3. Cancel active browser login kills subprocess & returns to idle
  await ctrl.startLogin({ account: 'cancel@example.com', egressId: 'eg-b', noBrowser: false })
  const childToCancel = fakeChild
  const cancelled = await ctrl.cancelLogin()
  assert.equal(cancelled.loginFlow.status, 'idle')
  assert.deepEqual(childToCancel.killSignals, ['SIGTERM'])

  // 4. Error redaction & timeout cleanup
  await ctrl.startLogin({ account: 'err@example.com', egressId: 'eg-b', noBrowser: false })
  const fakeAccess = ['ya29', 'TEST_FAKE_VAL'].join('.')
  const fakeRefresh = ['1', '', 'TEST_FAKE_REF'].join('/')
  fakeChild.emitStderr(`OAuth failed: access_token=${fakeAccess} refresh_token=${fakeRefresh} password=mysecret\n`)
  fakeChild.emitExit(1)
  const afterErr = await ctrl.getState()
  assert.equal(afterErr.loginFlow.status, 'error')
  assert.equal(afterErr.loginFlow.error?.includes('TEST_FAKE_VAL'), false)
  assert.equal(afterErr.loginFlow.error?.includes('TEST_FAKE_REF'), false)
  assert.equal(afterErr.loginFlow.error?.includes('mysecret'), false)

  // 5. Timeout kills stuck child
  await ctrl.startLogin({ account: 'slow@example.com', egressId: 'eg-b', noBrowser: false })
  const slowChild = fakeChild
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(slowChild.killSignals, ['SIGTERM'])
  assert.equal((await ctrl.getState()).loginFlow.status, 'error')
  assert.match((await ctrl.getState()).loginFlow.error ?? '', /超时/)

  // 6. Worker dispose kills any running login child
  await ctrl.startLogin({ account: 'disp@example.com', egressId: 'eg-b', noBrowser: false })
  const dispChild = fakeChild
  ctrl.dispose()
  assert.deepEqual(dispChild.killSignals, ['SIGTERM'])
})

test('detectCordisHardcodeWarning & backupAndCommentCordisHardcode handle clean and hardcoded YAML safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cordis-warn-test-'))
  try {
    const cleanFile = join(dir, 'clean.yml')
    writeFileSync(
      cleanFile,
      [
        '- insert:',
        '    - id: dsh-hachimi-acp',
        '      name: /path/to/index.mjs',
        '      config:',
        '        provider: deepseek-account',
        '        # account: commented@example.com',
        '        # egressId: commented-eg'
      ].join('\n'),
      'utf8'
    )
    assert.equal(detectCordisHardcodeWarning(cleanFile), null)
    assert.equal(backupAndCommentCordisHardcode(cleanFile).changed, false)

    const hardcodedFile = join(dir, 'hardcoded.yml')
    writeFileSync(
      hardcodedFile,
      [
        '- insert:',
        '    - id: dsh-hachimi-acp',
        '      name: /path/to/index.mjs',
        '      config:',
        '        provider: deepseek-account',
        '        account: hardcoded-user@example.com',
        '        egressId: eg-fixed'
      ].join('\n'),
      'utf8'
    )
    const warn = detectCordisHardcodeWarning(hardcodedFile)
    assert.ok(warn)
    assert.deepEqual(warn.fields, ['account', 'egressId'])
    assert.equal(warn.message.includes('hardcoded-user@example.com'), false)

    const fixed = backupAndCommentCordisHardcode(hardcodedFile, 1_798_050_000_000)
    assert.equal(fixed.changed, true)
    assert.ok(fixed.backupPath && existsSync(fixed.backupPath))
    assert.equal(detectCordisHardcodeWarning(hardcodedFile), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('handles empty account list, computes egress conflicts cleanly, and resolves gemCliPath', async () => {
  const host = mockHost()
  assert.ok(host)
  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    runCli: async (args) => {
      if (args[0] === 'auth' && args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' }
      if (args[0] === 'pool' && args[1] === 'status') return { code: 2, stdout: '', stderr: 'Unknown command: pool' }
      if (args[0] === 'egress' && args[1] === 'list') return { code: 2, stdout: '', stderr: 'Unknown command: egress' }
      return { code: 1, stdout: '', stderr: 'should not query quota' }
    },
    schedulePolling: false,
    cordisPatchPath: null
  })
  await ctrl.start()
  const state = await ctrl.getState()
  assert.equal(state.selectedAccount, null)
  assert.equal(state.accounts.length, 0)
  const item = buildStatusBarItem(state)
  assert.equal(item.tone, 'warning')
  assert.equal(item.tooltip, '')
  assert.equal(item.text, 'Janus 无账号')
  ctrl.dispose()

  const sampleAccounts = [
    { account: 'a@example.com', egressId: 'eg-a', deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: true },
    { account: 'same-id@example.com', egressId: 'eg-a', deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: false },
    { account: 'none@example.com', egressId: null, deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: false }
  ]
  const sampleEgresses = [
    { egressId: 'eg-a', type: 'http-connect' as const, host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.1', label: 'A', country: 'US', region: 'US', tz: 'UTC', isDefault: true }
  ]
  const defaultConflicts = computeEgressConflicts(sampleAccounts, null, sampleEgresses, ['a@example.com'], false)
  assert.equal(defaultConflicts['same-id@example.com'], undefined)
  assert.match(defaultConflicts['none@example.com']?.[0] ?? '', /未绑定有效出口/)
  const strictConflicts = computeEgressConflicts(sampleAccounts, null, sampleEgresses, ['a@example.com'], true)
  assert.match(strictConflicts['same-id@example.com']?.[0] ?? '', /共用出口 eg-a/)

  const sampleBearer = `Bearer abc.def ${['ya29', 'fake_tok'].join('.')}`
  assert.equal(sanitizeText(sampleBearer), 'Bearer [REDACTED] [REDACTED_TOKEN]')

  const monorepoGemCli = '/opt/custom/hachimi-dsh/packages/gem-runtime/gem/gem-cli.ts'
  assert.equal(
    resolveGemCliPath('~/override/gem-cli.ts', {
      moduleUrl: 'file:///opt/custom/hachimi-dsh/packages/orca-hachimi-quota/src/worker.ts',
      cwd: '/tmp',
      home: '/Users/demo',
      existsFn: (p) => p === monorepoGemCli
    }),
    monorepoGemCli
  )
})
