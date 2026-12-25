import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, test } from 'orca/testing'
import {
  buildStatusBarItem,
  computeEgressConflicts,
  createQuotaController,
  detectCordisHardcodeWarning,
  resolveGemCliPath,
  sanitizeText
} from './worker'
import type { CliRunner, LoginChildHandle, LoginSpawner } from './worker'

function makeMockOrca(storageInit: Record<string, unknown> = {}) {
  const storage = new Map<string, unknown>(Object.entries(storageInit))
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
      get: async () => ({ pollIntervalMinutes: 5 }),
      set: async () => {},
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
  return { orca: orca as unknown as Parameters<typeof createQuotaController>[0], posts, statusUpdates, storage }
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

test('single mode polls ONLY 1 account (zero extra requests); pool mode polls quota for all enabled accounts (skipping unchecked) while sessions/devices stay on inspected account only', async () => {
  const calls: string[][] = []
  let active = 'a@example.com'
  let poolMode: 'single' | 'pool' = 'single'
  let enabledAccounts: string[] | null = ['a@example.com', 'b@example.com']

  const runCli: CliRunner = async (args) => {
    calls.push(args)
    if (args[0] === 'auth' && args[1] === 'list') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          { account: 'a@example.com', egressId: 'us-agy', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: active === 'a@example.com' },
          { account: 'b@example.com', egressId: 'jp-8765', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: active === 'b@example.com' },
          { account: 'c@example.com', egressId: 'us-agy', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: active === 'c@example.com' }
        ])
      }
    }
    if (args[0] === 'pool' && args[1] === 'status' && args[2] === '--json') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          mode: poolMode,
          defaultMaxConcurrent: 14,
          requireIndependentEgress: false,
          enabledAccounts,
          configuredEgresses: [
            { egressId: 'us-agy', type: 'http-connect', host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.1', label: 'US', country: 'US', region: 'US', tz: 'America/Los_Angeles', isDefault: true },
            { egressId: 'jp-8765', type: 'http-connect', host: '198.51.100.2', port: 8002, expectedIp: '203.0.113.2', label: 'JP', country: 'JP', region: 'JP', tz: 'Asia/Tokyo', isDefault: false }
          ],
          totalActiveLeases: 5,
          totalCapacity: 28,
          enabledCount: 2,
          eligibleCount: 2,
          warnings: [],
          accounts: [
            {
              account: 'a@example.com',
              enabled: true,
              eligible: true,
              ineligibleReasons: [],
              egressId: 'us-agy',
              endpoint: '198.51.100.1:8001',
              expectedIp: '203.0.113.1',
              independentEgress: { ok: true, reason: null },
              activeLeases: 3,
              maxConcurrent: 14,
              cooldownUntil: null,
              cooldownRemainingMs: 0,
              cooldownReason: null
            },
            {
              account: 'b@example.com',
              enabled: true,
              eligible: true,
              ineligibleReasons: [],
              egressId: 'jp-8765',
              endpoint: '198.51.100.2:8002',
              expectedIp: '203.0.113.2',
              independentEgress: { ok: true, reason: null },
              activeLeases: 2,
              maxConcurrent: 14,
              cooldownUntil: 1798050045000,
              cooldownRemainingMs: 45000,
              cooldownReason: 'RESOURCE_EXHAUSTED'
            },
            {
              account: 'c@example.com',
              enabled: false,
              eligible: false,
              ineligibleReasons: ['disabled in pool config'],
              egressId: 'us-agy',
              endpoint: '198.51.100.1:8001',
              expectedIp: '203.0.113.1',
              independentEgress: { ok: true, reason: null },
              activeLeases: 0,
              maxConcurrent: 14,
              cooldownUntil: null,
              cooldownRemainingMs: 0,
              cooldownReason: null
            }
          ]
        })
      }
    }
    if (args[0] === 'pool' && args[1] === 'disable') {
      poolMode = 'single'
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          status: {
            mode: 'single',
            defaultMaxConcurrent: 14,
            requireIndependentEgress: false,
            enabledAccounts,
            configuredEgresses: [],
            totalActiveLeases: 5,
            totalCapacity: 28,
            enabledCount: 2,
            eligibleCount: 2,
            warnings: [],
            accounts: []
          }
        })
      }
    }
    if (args[0] === 'auth' && args[1] === 'use') {
      active = args[2]
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, activeAccount: active }) }
    }
    if (args[0] === 'quota' && args[1] === '--account') {
      const target = args[2]
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          account: target,
          egressId: target === 'b@example.com' ? 'jp-8765' : 'us-agy',
          exitIp: '203.0.113.1',
          tierName: 'Ultra',
          pools: [
            { poolType: 1, utilization: target === 'a@example.com' ? 0.12 : 0.88, resetsAt: 1798061051, remaining: 40000, total: 48000 },
            { poolType: 2, utilization: target === 'a@example.com' ? 0.05 : 0.41, resetsAt: 1798611851, remaining: 900000, total: 967680 }
          ],
          reading: {
            status: 'allowed',
            windows: {
              five_hour: { utilization: target === 'a@example.com' ? 0.12 : 0.88, resetsAt: 1798061051 },
              seven_day: { utilization: target === 'a@example.com' ? 0.05 : 0.41, resetsAt: 1798611851 }
            }
          }
        })
      }
    }
    if (args[0] === 'sessions' && args[1] === '--account') {
      const target = args[2]
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          account: target,
          totalCount: target === 'a@example.com' ? 275 : 42,
          agentCount: target === 'a@example.com' ? 214 : 30,
          chatCount: target === 'a@example.com' ? 61 : 12,
          truncated: false,
          activeCount: target === 'a@example.com' ? 4 : 1,
          activeCheckMethod: 'list_conversation_turns_completeness',
          recentActiveCount: target === 'a@example.com' ? 6 : 2,
          sessions: []
        })
      }
    }
    if (args[0] === 'devices' && args[1] === '--account') {
      const target = args[2]
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          account: target,
          deviceCount: target === 'a@example.com' ? 2 : 1,
          devices:
            target === 'a@example.com'
              ? [
                  { host: 'studio-mac', deviceId: 'uuid-hidden-1', updatedAtMs: 1798050000000, toolDeclCount: 8 },
                  { host: 'gpu-node', deviceId: 'uuid-hidden-2', updatedAtMs: 1798049900000, toolDeclCount: 0 }
                ]
              : [{ host: 'laptop-b', deviceId: 'uuid-hidden-3', updatedAtMs: 1798050000000, toolDeclCount: 4 }]
        })
      }
    }
    return { code: 1, stdout: '', stderr: 'unexpected call' }
  }

  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    runCli,
    now: () => 1798050000000,
    schedulePolling: false,
    cordisPatchPath: null
  })

  // 1. Single mode startup: strictly polls ONLY a@example.com (zero extra requests!)
  await ctrl.start()
  const state1 = await ctrl.getState()
  assert.equal(state1.selectedAccount, 'a@example.com')
  assert.equal(state1.selectionMode, 'single')
  assert.equal(state1.quotaByAccount['a@example.com']?.status, 'ok')
  assert.equal(state1.quotaByAccount['a@example.com']?.fiveHourRemainingPercent, 88)
  assert.equal(state1.quotaByAccount['a@example.com']?.sevenDayRemainingPercent, 95)
  assert.equal(state1.quotaByAccount['b@example.com'], undefined)
  assert.deepEqual(calls.filter((c) => c[0] === 'quota').map((c) => c[2]), ['a@example.com'])
  assert.deepEqual(calls.filter((c) => c[0] === 'sessions').map((c) => c[2]), ['a@example.com'])
  assert.deepEqual(calls.filter((c) => c[0] === 'devices').map((c) => c[2]), ['a@example.com'])

  // 2. reloadAccountsOnly is 100% local (zero network requests)
  await ctrl.reloadAccountsOnly()
  assert.equal(calls.filter((c) => c[0] === 'quota').length, 1)

  // 3. Switch to single account b@example.com -> calls auth use + pool disable, polls ONLY b@example.com
  const state2 = await ctrl.setSingleAccount('b@example.com')
  assert.equal(active, 'b@example.com')
  assert.equal(state2.selectionMode, 'single')
  assert.equal(state2.selectedAccount, 'b@example.com')
  assert.equal(state2.quotaByAccount['b@example.com']?.fiveHourRemainingPercent, 12)
  assert.equal(state2.quotaByAccount['b@example.com']?.sevenDayRemainingPercent, 59)
  assert.ok(calls.some((c) => c[0] === 'pool' && c[1] === 'disable'))

  const item = buildStatusBarItem(state2)
  assert.equal(item.tone, 'warning')
  assert.equal(item.tooltip, '')
  assert.ok(item.text.includes('88%'))

  // 4. Pool mode refresh: polls quota for ALL enabled accounts [b, a], SKIPS unchecked c@example.com,
  //    and polls sessions/devices ONLY for the single inspected account b@example.com!
  poolMode = 'pool'
  calls.length = 0
  const poolRefreshed = await ctrl.refreshSelected({ reloadAccounts: true })
  assert.equal(poolRefreshed.selectionMode, 'pool')
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.status, 'ok')
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.fiveHourRemainingPercent, 88)
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.fiveHour?.usedPercent, 12)
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.fiveHour?.resetsAtMs, 1798061051000)
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.sevenDay?.usedPercent, 5)
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.sevenDay?.resetsAtMs, 1798611851000)
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.tierName, 'Ultra')
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.egressId, 'us-agy')
  assert.equal(poolRefreshed.quotaByAccount['a@example.com']?.quotaStatus, 'allowed')
  assert.equal(poolRefreshed.quotaByAccount['b@example.com']?.status, 'ok')
  assert.equal(poolRefreshed.quotaByAccount['b@example.com']?.fiveHourRemainingPercent, 12)
  assert.equal(poolRefreshed.quotaByAccount['b@example.com']?.fiveHour?.usedPercent, 88)
  assert.equal(poolRefreshed.quotaByAccount['b@example.com']?.sevenDay?.usedPercent, 41)
  assert.equal(poolRefreshed.quotaByAccount['b@example.com']?.egressId, 'jp-8765')
  assert.equal(poolRefreshed.quotaByAccount['c@example.com'], undefined)
  assert.deepEqual(new Set(calls.filter((c) => c[0] === 'quota').map((c) => c[2])), new Set(['a@example.com', 'b@example.com']))
  assert.deepEqual(calls.filter((c) => c[0] === 'sessions').map((c) => c[2]), ['b@example.com'])
  assert.deepEqual(calls.filter((c) => c[0] === 'devices').map((c) => c[2]), ['b@example.com'])

  const poolStatusBar = buildStatusBarItem(poolRefreshed)
  assert.equal(poolStatusBar.tooltip, '')
  assert.ok(poolStatusBar.text.includes('5/28'))
  ctrl.dispose()
})

test('setPoolMode allows shared egress by default with ZERO network requests, rejects shared egress only when requireIndependentEgress=true, and inspectAccount polls ONLY inspected account', async () => {
  const calls: string[][] = []
  let mode: 'single' | 'pool' = 'single'
  let requireIndependentEgress = false
  let enabledAccounts: string[] | null = null

  const makePoolJson = () => {
    const sharedGroup =
      enabledAccounts && enabledAccounts.includes('a@example.com') && enabledAccounts.includes('dup@example.com')
        ? [
            {
              reason: 'shared_egress_id',
              key: 'eg-a',
              accounts: ['a@example.com', 'dup@example.com'],
              detail: 'a@example.com、dup@example.com 共用出口 eg-a'
            }
          ]
        : []
    return {
      mode,
      defaultMaxConcurrent: 14,
      requireIndependentEgress,
      enabledAccounts,
      configuredEgresses: [
        { egressId: 'eg-a', type: 'http-connect', host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.1', label: 'A', country: 'US', region: 'US', tz: 'UTC', isDefault: true },
        { egressId: 'eg-b', type: 'http-connect', host: '198.51.100.2', port: 8002, expectedIp: '203.0.113.2', label: 'B', country: 'JP', region: 'JP', tz: 'UTC', isDefault: false }
      ],
      sharedEgressGroups: sharedGroup,
      sharedEgressNotice: sharedGroup[0]?.detail ?? null,
      totalActiveLeases: 1,
      totalCapacity: enabledAccounts ? enabledAccounts.length * 14 : 14,
      enabledCount: enabledAccounts ? enabledAccounts.length : 1,
      eligibleCount: enabledAccounts ? enabledAccounts.length : 1,
      warnings: [],
      accounts: [
        {
          account: 'a@example.com',
          enabled: !enabledAccounts || enabledAccounts.includes('a@example.com'),
          eligible: true,
          ineligibleReasons: [],
          egressId: 'eg-a',
          endpoint: '198.51.100.1:8001',
          expectedIp: '203.0.113.1',
          independentEgress: { ok: true, reason: null },
          activeLeases: 1,
          maxConcurrent: 14,
          cooldownRemainingMs: 0
        },
        {
          account: 'b@example.com',
          enabled: !enabledAccounts || enabledAccounts.includes('b@example.com'),
          eligible: true,
          ineligibleReasons: [],
          egressId: 'eg-b',
          endpoint: '198.51.100.2:8002',
          expectedIp: '203.0.113.2',
          independentEgress: { ok: true, reason: null },
          activeLeases: 0,
          maxConcurrent: 14,
          cooldownRemainingMs: 0
        },
        {
          account: 'dup@example.com',
          enabled: Boolean(enabledAccounts?.includes('dup@example.com')),
          eligible: !requireIndependentEgress,
          ineligibleReasons: [],
          egressId: 'eg-a',
          endpoint: '198.51.100.1:8001',
          expectedIp: '203.0.113.1',
          independentEgress: { ok: !requireIndependentEgress, reason: null },
          activeLeases: 0,
          maxConcurrent: 14,
          cooldownRemainingMs: 0
        }
      ]
    }
  }

  const runCli: CliRunner = async (args) => {
    calls.push(args)
    if (args[0] === 'auth' && args[1] === 'list') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          { account: 'a@example.com', egressId: 'eg-a', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true },
          { account: 'b@example.com', egressId: 'eg-b', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false },
          { account: 'dup@example.com', egressId: 'eg-a', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false }
        ])
      }
    }
    if (args[0] === 'pool' && args[1] === 'status') {
      return { code: 0, stderr: '', stdout: JSON.stringify(makePoolJson()) }
    }
    if (args[0] === 'pool' && args[1] === 'enable') {
      const idx = args.indexOf('--accounts')
      const requested = idx !== -1 ? args[idx + 1].split(',') : []
      if (requireIndependentEgress && requested.includes('a@example.com') && requested.includes('dup@example.com')) {
        return {
          code: 1,
          stderr: '',
          stdout: JSON.stringify({
            ok: false,
            error: 'Pool selection validation failed: shared egressId "eg-a" between a@example.com and dup@example.com',
            conflicts: [
              {
                accounts: ['a@example.com', 'dup@example.com'],
                reason: 'shared_egress_id',
                detail: 'shared egressId "eg-a" between a@example.com and dup@example.com'
              }
            ]
          })
        }
      }
      mode = 'pool'
      enabledAccounts = requested
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, status: makePoolJson() }) }
    }
    if (args[0] === 'quota' && args[1] === '--account') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          account: args[2],
          tierName: 'Ultra',
          reading: { status: 'allowed', windows: { five_hour: { utilization: args[2] === 'b@example.com' ? 0.55 : 0.1, resetsAt: 1798061051 } } }
        })
      }
    }
    if (args[0] === 'sessions') {
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, account: args[2], totalCount: 10, activeCount: 1, recentActiveCount: 2, sessions: [] }) }
    }
    if (args[0] === 'devices') {
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, account: args[2], deviceCount: 1, devices: [{ host: 'mac-1', updatedAtMs: 1798050000000, toolDeclCount: 3 }] }) }
    }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }

  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, { runCli, now: () => 1798050000000, schedulePolling: false, cordisPatchPath: null })
  await ctrl.start()
  assert.equal(calls.filter((c) => c[0] === 'quota').length, 1)

  // Default mode (requireIndependentEgress=false): shared-egress selection [a, dup] SUCCEEDS,
  // auto-backfills quota for newly checked dup@example.com (with ZERO sessions/devices calls and ZERO calls to unchecked b@example.com!)
  const sharedRes = await ctrl.setPoolMode(['a@example.com', 'dup@example.com'])
  assert.equal(sharedRes.selectionMode, 'pool')
  assert.equal(sharedRes.requireIndependentEgress, false)
  assert.deepEqual(sharedRes.enabledAccounts, ['a@example.com', 'dup@example.com'])
  assert.equal(sharedRes.lastError, null)
  assert.equal(sharedRes.egressConflicts['dup@example.com'], undefined)
  assert.match(sharedRes.sharedEgressNotice ?? '', /共用出口 eg-a/)
  assert.equal(sharedRes.quotaByAccount['a@example.com']?.status, 'ok')
  assert.equal(sharedRes.quotaByAccount['dup@example.com']?.status, 'ok')
  assert.equal(sharedRes.quotaByAccount['b@example.com'], undefined)
  assert.equal(calls.filter((c) => c[0] === 'sessions').length, 1, 'setPoolMode must NOT trigger extra sessions calls')
  assert.equal(calls.filter((c) => c[0] === 'devices').length, 1, 'setPoolMode must NOT trigger extra devices calls')

  // Switch to [a, b] -> backfills b@example.com quota; then turn on strict requireIndependentEgress=true -> [a, dup] rejected without breaking [a, b]
  const abRes = await ctrl.setPoolMode(['a@example.com', 'b@example.com'])
  assert.equal(abRes.quotaByAccount['b@example.com']?.fiveHourRemainingPercent, 45)
  requireIndependentEgress = true
  await ctrl.reloadAccountsOnly()
  const strictState = await ctrl.getState()
  assert.equal(strictState.requireIndependentEgress, true)
  assert.ok(strictState.egressConflicts['dup@example.com']?.some((r) => r.includes('共用出口 eg-a')))

  const conflictRes = await ctrl.setPoolMode(['a@example.com', 'dup@example.com'])
  assert.match(conflictRes.lastError ?? '', /shared egressId/i)
  assert.deepEqual(conflictRes.enabledAccounts, ['a@example.com', 'b@example.com'])

  // Inspect b@example.com in pool mode -> polls ONLY b@example.com (quota + sessions/devices) without altering enabledAccounts or activeAccount
  calls.length = 0
  const inspected = await ctrl.inspectAccount('b@example.com')
  assert.equal(inspected.selectedAccount, 'b@example.com')
  assert.equal(inspected.activeAccount, 'a@example.com')
  assert.deepEqual(inspected.enabledAccounts, ['a@example.com', 'b@example.com'])
  assert.equal(inspected.snapshot?.fiveHour?.usedPercent, 55)
  assert.deepEqual(calls.filter((c) => c[0] === 'quota').map((c) => c[2]), ['b@example.com'])
  assert.deepEqual(calls.filter((c) => c[0] === 'sessions').map((c) => c[2]), ['b@example.com'])
  assert.deepEqual(calls.filter((c) => c[0] === 'devices').map((c) => c[2]), ['b@example.com'])

  // Subsequent refreshSelected in pool mode keeps inspecting b@example.com, refreshes quota for BOTH enabled accounts [b, a] (never unchecked dup), and queries sessions/devices ONLY for b@example.com
  calls.length = 0
  await ctrl.refreshSelected({ reloadAccounts: true })
  assert.equal((await ctrl.getState()).selectedAccount, 'b@example.com')
  assert.deepEqual(new Set(calls.filter((c) => c[0] === 'quota').map((c) => c[2])), new Set(['a@example.com', 'b@example.com']))
  assert.deepEqual(calls.filter((c) => c[0] === 'sessions').map((c) => c[2]), ['b@example.com'])
  assert.deepEqual(calls.filter((c) => c[0] === 'devices').map((c) => c[2]), ['b@example.com'])

  ctrl.dispose()
})

test('pool mode isolates single-account quota errors and enforces max 2 concurrent quota fetches', async () => {
  let inflightQuota = 0
  let maxObservedConcurrency = 0
  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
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
            totalActiveLeases: 0,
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
        inflightQuota += 1
        maxObservedConcurrency = Math.max(maxObservedConcurrency, inflightQuota)
        await new Promise((r) => setTimeout(r, 15))
        inflightQuota -= 1
        if (acct === 'b@example.com') {
          return { code: 1, stdout: '', stderr: 'egress timeout for b' }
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
                five_hour: { utilization: acct === 'a@example.com' ? 0.2 : 0.35, resetsAt: 1798061051 },
                seven_day: { utilization: acct === 'a@example.com' ? 0.1 : 0.25, resetsAt: 1798611851 }
              }
            }
          })
        }
      }
      if (args[0] === 'sessions') return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, totalCount: 5, activeCount: 0, recentActiveCount: 0, sessions: [] }) }
      if (args[0] === 'devices') return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, deviceCount: 1, devices: [] }) }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    },
    now: () => 1798050000000,
    schedulePolling: false,
    cordisPatchPath: null
  })

  await ctrl.start()
  const st = await ctrl.getState()
  assert.ok(maxObservedConcurrency <= 2, `expected <= 2 concurrent quota calls, got ${maxObservedConcurrency}`)
  assert.equal(st.quotaByAccount['a@example.com']?.status, 'ok')
  assert.equal(st.quotaByAccount['a@example.com']?.fiveHourRemainingPercent, 80)
  assert.equal(st.quotaByAccount['a@example.com']?.sevenDayRemainingPercent, 90)
  assert.equal(st.quotaByAccount['b@example.com']?.status, 'error')
  assert.match(st.quotaByAccount['b@example.com']?.error ?? '', /egress timeout/)
  assert.equal(st.quotaByAccount['c@example.com']?.status, 'ok')
  assert.equal(st.quotaByAccount['c@example.com']?.fiveHourRemainingPercent, 65)
  assert.equal(st.quotaByAccount['off@example.com'], undefined, 'unchecked account must not be polled')
  assert.equal(st.lastError, null, 'non-inspected account failure must not break inspected account')
  ctrl.dispose()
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
    if (args[0] === 'sessions') return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, totalCount: 1, activeCount: 0, recentActiveCount: 0, sessions: [] }) }
    if (args[0] === 'devices') return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, deviceCount: 1, devices: [] }) }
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

  // Child emits AUTH_URL on stderr
  fakeChild.emitStderr('AUTH_URL=https://accounts.google.com/o/oauth2/auth?state=st1&code_challenge=cc1\n')
  assert.equal(
    (await ctrl.getState()).loginFlow.authUrl,
    'https://accounts.google.com/o/oauth2/auth?state=st1&code_challenge=cc1'
  )

  // Submit pasted callback URL -> writes stdin & transitions to exchanging
  const submitted = await ctrl.submitLoginCallback('http://127.0.0.1:49152/?state=st1&code=code_ok')
  assert.equal(submitted.loginFlow.status, 'exchanging')
  assert.deepEqual(fakeChild.stdinChunks, ['http://127.0.0.1:49152/?state=st1&code=code_ok\n'])
  assert.equal(fakeChild.isStdinEnded(), true)

  // Child exits 0 -> loginFlow succeeds & reloads local accounts ONLY (zero extra quota calls!)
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

test('detectCordisHardcodeWarning detects active account/egressId under dsh-hachimi-acp and ignores comments', () => {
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
        '        # egressId: commented-eg',
        '    - id: other-plugin',
        '      config:',
        '        account: other@example.com'
      ].join('\n'),
      'utf8'
    )
    assert.equal(detectCordisHardcodeWarning(cleanFile), null)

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
    assert.match(warn.message, /cordis\.patch\.yml/)
    assert.equal(warn.message.includes('hardcoded-user@example.com'), false, 'must not expose account email in warning')

    // Missing file returns null cleanly
    assert.equal(detectCordisHardcodeWarning(join(dir, 'nonexistent.yml')), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('handles empty account list, pool status failures, and degrades sessions/devices cleanly', async () => {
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
  assert.equal(state.pool, null)
  assert.equal(state.selectionMode, 'single')
  const item = buildStatusBarItem(state)
  assert.equal(item.tone, 'warning')
  assert.equal(item.tooltip, '')
  assert.equal(item.text, 'Janus 无账号')
  ctrl.dispose()
})

test('computeEgressConflicts allows shared egress by default (blocking only missing/invalid egress) and enforces sharing conflicts only when requireIndependentEgress=true', () => {
  const sampleAccounts = [
    { account: 'a@example.com', egressId: 'eg-a', deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: true },
    { account: 'same-id@example.com', egressId: 'eg-a', deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: false },
    { account: 'same-ep@example.com', egressId: 'eg-ep', deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: false },
    { account: 'same-ip@example.com', egressId: 'eg-ip', deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: false },
    { account: 'none@example.com', egressId: null, deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: false },
    { account: 'clean@example.com', egressId: 'eg-clean', deviceId: null, hasRefreshToken: true, tosAccepted: true, expiresAtMs: null, active: false }
  ]
  const sampleEgresses = [
    { egressId: 'eg-a', type: 'http-connect' as const, host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.1', label: 'A', country: 'US', region: 'US', tz: 'UTC', isDefault: true },
    { egressId: 'eg-ep', type: 'http-connect' as const, host: '198.51.100.1', port: 8001, expectedIp: '203.0.113.9', label: 'EP', country: 'US', region: 'US', tz: 'UTC', isDefault: false },
    { egressId: 'eg-ip', type: 'http-connect' as const, host: '198.51.100.9', port: 8009, expectedIp: '203.0.113.1', label: 'IP', country: 'US', region: 'US', tz: 'UTC', isDefault: false },
    { egressId: 'eg-clean', type: 'http-connect' as const, host: '198.51.100.2', port: 8002, expectedIp: '203.0.113.2', label: 'C', country: 'JP', region: 'JP', tz: 'UTC', isDefault: false }
  ]

  // Default (requireIndependentEgress=false): shared egresses have ZERO conflicts; missing egress still blocked
  const defaultConflicts = computeEgressConflicts(sampleAccounts, null, sampleEgresses, ['a@example.com'], false)
  assert.equal(defaultConflicts['same-id@example.com'], undefined)
  assert.equal(defaultConflicts['same-ep@example.com'], undefined)
  assert.equal(defaultConflicts['same-ip@example.com'], undefined)
  assert.equal(defaultConflicts['clean@example.com'], undefined)
  assert.match(defaultConflicts['none@example.com']?.[0] ?? '', /未绑定有效出口/)

  // Strict (requireIndependentEgress=true): detects shared egressId / endpoint / expectedIp
  const strictConflicts = computeEgressConflicts(sampleAccounts, null, sampleEgresses, ['a@example.com'], true)
  assert.match(strictConflicts['same-id@example.com']?.[0] ?? '', /共用出口 eg-a/)
  assert.match(strictConflicts['same-ep@example.com']?.[0] ?? '', /共用代理地址 198\.51\.100\.1:8001/)
  assert.match(strictConflicts['same-ip@example.com']?.[0] ?? '', /共用出口 IP 203\.0\.113\.1/)
  assert.match(strictConflicts['none@example.com']?.[0] ?? '', /未绑定有效出口/)
  assert.equal(strictConflicts['clean@example.com'], undefined)

  const sampleBearer = `Bearer abc.def ${['ya29', 'fake_tok'].join('.')}`
  assert.equal(sanitizeText(sampleBearer), 'Bearer [REDACTED] [REDACTED_TOKEN]')
})

test('resolveGemCliPath prefers sibling monorepo gem-runtime, then setting, then default workspace path', () => {
  const monorepoGemCli = '/opt/custom/hachimi-dsh/packages/gem-runtime/gem/gem-cli.ts'
  const foundMonorepo = resolveGemCliPath('~/override/gem-cli.ts', {
    moduleUrl: 'file:///opt/custom/hachimi-dsh/packages/orca-hachimi-quota/src/worker.ts',
    cwd: '/tmp',
    home: '/Users/demo',
    existsFn: (p) => p === monorepoGemCli
  })
  assert.equal(foundMonorepo, monorepoGemCli)

  const fromSetting = resolveGemCliPath('~/custom/gem-cli.ts', {
    moduleUrl: 'file:///Users/demo/.orca/plugins/hachimi-quota/src/worker.ts',
    cwd: '/Users/demo/.orca/plugins/hachimi-quota',
    home: '/Users/demo',
    existsFn: () => false
  })
  assert.equal(fromSetting, '/Users/demo/custom/gem-cli.ts')

  const fromDefault = resolveGemCliPath('', {
    moduleUrl: 'file:///Users/demo/.orca/plugins/hachimi-quota/src/worker.ts',
    cwd: '/Users/demo/.orca/plugins/hachimi-quota',
    home: '/Users/demo',
    existsFn: () => false
  })
  assert.equal(fromDefault, '/Users/demo/Documents/workspace/hachimi-dsh/packages/gem-runtime/gem/gem-cli.ts')
})
