import { assert, mockHost, test } from 'orca/testing'
import { buildStatusBarItem, createQuotaController, resolveGemCliPath } from './worker'
import type { CliRunner } from './worker'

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

test('only polls the active/selected account, loads pure-local pool concurrency, and switches cleanly', async () => {
  const calls: string[][] = []
  let active = 'a@example.com'

  const runCli: CliRunner = async (args) => {
    calls.push(args)
    if (args[0] === 'auth' && args[1] === 'list') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          { account: 'a@example.com', egressId: 'us-agy', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: active === 'a@example.com' },
          { account: 'b@example.com', egressId: 'jp-8765', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: active === 'b@example.com' }
        ])
      }
    }
    if (args[0] === 'pool' && args[1] === 'status' && args[2] === '--json') {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          mode: 'pool',
          defaultMaxConcurrent: 14,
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
            }
          ]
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
          egressId: target === 'a@example.com' ? 'us-agy' : 'jp-8765',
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
    schedulePolling: false
  })

  await ctrl.start()
  const state1 = await ctrl.getState()
  assert.equal(state1.selectedAccount, 'a@example.com')
  assert.equal(state1.snapshot?.fiveHour?.usedPercent, 12)
  assert.equal(state1.pollIntervalMinutes, 5)
  assert.equal(state1.pool?.mode, 'pool')
  assert.equal(state1.pool?.totalActiveLeases, 5)
  assert.equal(state1.pool?.accountsByEmail['a@example.com']?.activeLeases, 3)
  assert.equal(state1.pool?.accountsByEmail['a@example.com']?.maxConcurrent, 14)
  assert.equal(state1.pool?.accountsByEmail['b@example.com']?.activeLeases, 2)
  assert.equal(state1.pool?.accountsByEmail['b@example.com']?.cooldownRemainingMs, 45000)
  assert.equal(state1.cloudActivity?.sessionsOk, true)
  assert.equal(state1.cloudActivity?.totalCount, 275)
  assert.equal(state1.cloudActivity?.activeCount, 4)
  assert.equal(state1.cloudActivity?.recentActiveCount, 6)
  assert.equal(state1.cloudActivity?.devicesOk, true)
  assert.equal(state1.cloudActivity?.deviceCount, 2)
  assert.deepEqual(
    state1.cloudActivity?.devices.map((d) => d.host),
    ['studio-mac', 'gpu-node']
  )

  // Verify b@example.com was NEVER polled for quota, sessions, or devices over the network on startup.
  const initialQuotaCalls = calls.filter((c) => c[0] === 'quota')
  const initialSessionCalls = calls.filter((c) => c[0] === 'sessions')
  const initialDeviceCalls = calls.filter((c) => c[0] === 'devices')
  assert.deepEqual(initialQuotaCalls, [['quota', '--account', 'a@example.com', '--json']])
  assert.deepEqual(initialSessionCalls.map((c) => c[2]), ['a@example.com'])
  assert.deepEqual(initialDeviceCalls.map((c) => c[2]), ['a@example.com'])

  // reloadAccountsOnly is 100% local: zero quota, sessions, or devices network calls.
  await ctrl.reloadAccountsOnly()
  assert.equal(calls.filter((c) => c[0] === 'quota').length, 1)
  assert.equal(calls.filter((c) => c[0] === 'sessions').length, 1)
  assert.equal(calls.filter((c) => c[0] === 'devices').length, 1)

  // Switch to b@example.com.
  const state2 = await ctrl.selectAccount('b@example.com')
  assert.equal(active, 'b@example.com')
  assert.equal(state2.selectedAccount, 'b@example.com')
  assert.equal(state2.snapshot?.account, 'b@example.com')
  assert.equal(state2.snapshot?.fiveHour?.usedPercent, 88)
  assert.equal(state2.cloudActivity?.totalCount, 42)
  assert.equal(state2.cloudActivity?.activeCount, 1)
  assert.deepEqual(state2.cloudActivity?.devices.map((d) => d.host), ['laptop-b'])
  // Cached snapshot & cloud activity for a@example.com stay available for display only.
  assert.equal(state2.cacheByAccount['a@example.com']?.fiveHour?.usedPercent, 12)
  assert.equal(state2.cloudCacheByAccount['a@example.com']?.totalCount, 275)

  // Manual refresh only polls b@example.com across quota, sessions, and devices.
  await ctrl.refreshSelected({ reloadAccounts: true })
  const allQuotaTargets = calls.filter((c) => c[0] === 'quota').map((c) => c[2])
  const allSessionTargets = calls.filter((c) => c[0] === 'sessions').map((c) => c[2])
  const allDeviceTargets = calls.filter((c) => c[0] === 'devices').map((c) => c[2])
  assert.deepEqual(allQuotaTargets, ['a@example.com', 'b@example.com', 'b@example.com'])
  assert.deepEqual(allSessionTargets, ['a@example.com', 'b@example.com', 'b@example.com'])
  assert.deepEqual(allDeviceTargets, ['a@example.com', 'b@example.com', 'b@example.com'])

  // Status bar reflects warning tone at 88% and omits hover tooltip text.
  const item = buildStatusBarItem(state2)
  assert.equal(item.tone, 'warning')
  assert.equal(item.tooltip, '')
  assert.ok(item.text.includes('88%'))
  ctrl.dispose()
})

test('handles empty account list and pool status failures gracefully without crashing', async () => {
  const host = mockHost()
  assert.ok(host)
  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    runCli: async (args) => {
      if (args[0] === 'auth' && args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' }
      if (args[0] === 'pool' && args[1] === 'status') return { code: 2, stdout: '', stderr: 'Unknown command: pool' }
      return { code: 1, stdout: '', stderr: 'should not query quota' }
    },
    schedulePolling: false
  })
  await ctrl.start()
  const state = await ctrl.getState()
  assert.equal(state.selectedAccount, null)
  assert.equal(state.accounts.length, 0)
  assert.equal(state.pool, null)
  assert.equal(state.pollIntervalMinutes, 5)
  const item = buildStatusBarItem(state)
  assert.equal(item.tone, 'warning')
  assert.equal(item.tooltip, '')
  assert.equal(item.text, 'Janus 无账号')
  ctrl.dispose()
})

test('surfaces independent egress conflict from local pool status without polling unselected accounts', async () => {
  const quotaCalls: string[] = []
  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    runCli: async (args) => {
      if (args[0] === 'auth' && args[1] === 'list') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            { account: 'a@example.com', egressId: 'eg-shared', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true },
            { account: 'b@example.com', egressId: 'eg-shared', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: false }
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
            totalActiveLeases: 1,
            totalCapacity: 0,
            enabledCount: 2,
            eligibleCount: 0,
            warnings: [
              'a@example.com: ineligible (shared egressId "eg-shared" with b@example.com)',
              'b@example.com: ineligible (shared egressId "eg-shared" with a@example.com)'
            ],
            accounts: [
              {
                account: 'a@example.com',
                enabled: true,
                eligible: false,
                ineligibleReasons: ['shared egressId "eg-shared" with b@example.com'],
                egressId: 'eg-shared',
                independentEgress: { ok: false, reason: 'shared egressId "eg-shared" with b@example.com' },
                activeLeases: 1,
                maxConcurrent: 14,
                cooldownRemainingMs: 0
              },
              {
                account: 'b@example.com',
                enabled: true,
                eligible: false,
                ineligibleReasons: ['shared egressId "eg-shared" with a@example.com'],
                egressId: 'eg-shared',
                independentEgress: { ok: false, reason: 'shared egressId "eg-shared" with a@example.com' },
                activeLeases: 0,
                maxConcurrent: 14,
                cooldownRemainingMs: 0
              }
            ]
          })
        }
      }
      if (args[0] === 'quota' && args[1] === '--account') {
        quotaCalls.push(args[2])
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            account: args[2],
            tierName: 'Ultra',
            reading: { status: 'allowed', windows: { five_hour: { utilization: 0.1, resetsAt: 1798061051 } } }
          })
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    },
    now: () => 1798050000000,
    schedulePolling: false
  })

  await ctrl.start()
  const state = await ctrl.getState()
  assert.deepEqual(quotaCalls, ['a@example.com'])
  assert.equal(state.pool?.mode, 'pool')
  assert.equal(state.pool?.accountsByEmail['a@example.com']?.independentEgressOk, false)
  assert.match(state.pool?.accountsByEmail['b@example.com']?.independentEgressReason ?? '', /shared egressId/)
  assert.equal(state.pool?.warnings.length, 2)
  ctrl.dispose()
})

test('ignores stale quota response after switching accounts mid-flight', async () => {
  let resolveSlowA!: (val: { code: number; stdout: string; stderr: string }) => void
  let active = 'a@example.com'
  let quotaCalls = 0

  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    runCli: async (args) => {
      if (args[0] === 'auth' && args[1] === 'list') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            { account: 'a@example.com', egressId: 'us-agy', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: active === 'a@example.com' },
            { account: 'b@example.com', egressId: 'jp-8765', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: active === 'b@example.com' }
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
            totalActiveLeases: 0,
            totalCapacity: 28,
            enabledCount: 2,
            eligibleCount: 2,
            warnings: [],
            accounts: []
          })
        }
      }
      if (args[0] === 'auth' && args[1] === 'use') {
        active = args[2]
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, activeAccount: active }) }
      }
      if (args[0] === 'quota' && args[1] === '--account') {
        quotaCalls += 1
        if (args[2] === 'a@example.com') {
          return new Promise((resolve) => {
            resolveSlowA = resolve
          })
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            account: 'b@example.com',
            tierName: 'Ultra',
            reading: { status: 'allowed', windows: { five_hour: { utilization: 0.33, resetsAt: 1798061051 } } }
          })
        }
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    },
    now: () => 1798050000000,
    schedulePolling: false
  })

  const startPromise = ctrl.start()
  // Wait a microtask until A's quota request is in flight.
  await new Promise((r) => setTimeout(r, 10))
  const afterSwitch = await ctrl.selectAccount('b@example.com')
  assert.equal(afterSwitch.selectedAccount, 'b@example.com')
  assert.equal(afterSwitch.snapshot?.fiveHour?.usedPercent, 33)

  // Now let slow A resolve late.
  resolveSlowA({
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      ok: true,
      account: 'a@example.com',
      tierName: 'Ultra',
      reading: { status: 'allowed', windows: { five_hour: { utilization: 0.99, resetsAt: 1798061051 } } }
    })
  })
  await startPromise

  const finalState = await ctrl.getState()
  assert.equal(finalState.selectedAccount, 'b@example.com')
  assert.equal(finalState.snapshot?.account, 'b@example.com')
  assert.equal(finalState.snapshot?.fiveHour?.usedPercent, 33)
  assert.equal(finalState.cacheByAccount['a@example.com'], undefined)
  assert.equal(quotaCalls, 2)
  ctrl.dispose()
})

test('degrades cleanly when sessions/devices fail without affecting quota display or setting lastError', async () => {
  const env = makeMockOrca()
  const ctrl = createQuotaController(env.orca, {
    runCli: async (args) => {
      if (args[0] === 'auth' && args[1] === 'list') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            { account: 'solo@example.com', egressId: 'eg-solo', hasRefreshToken: true, tosAccepted: true, expiresAt: 1799000000000, active: true }
          ])
        }
      }
      if (args[0] === 'pool' && args[1] === 'status') {
        return { code: 0, stderr: '', stdout: JSON.stringify({ mode: 'single', defaultMaxConcurrent: 14, totalActiveLeases: 0, totalCapacity: 14, enabledCount: 1, eligibleCount: 1, warnings: [], accounts: [] }) }
      }
      if (args[0] === 'quota') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            account: 'solo@example.com',
            tierName: 'Ultra',
            reading: { status: 'allowed', windows: { five_hour: { utilization: 0.2, resetsAt: 1798061051 } } }
          })
        }
      }
      if (args[0] === 'sessions') {
        return { code: 1, stdout: '', stderr: 'sessions timeout' }
      }
      if (args[0] === 'devices') {
        throw new Error('devices network error')
      }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    },
    now: () => 1798050000000,
    schedulePolling: false
  })

  await ctrl.start()
  const state = await ctrl.getState()
  assert.equal(state.snapshot?.ok, true)
  assert.equal(state.snapshot?.fiveHour?.usedPercent, 20)
  assert.equal(state.lastError, null)
  assert.equal(state.cloudActivity?.sessionsOk, false)
  assert.equal(state.cloudActivity?.devicesOk, false)
  assert.match(state.cloudActivity?.sessionsError ?? '', /sessions timeout/)
  assert.match(state.cloudActivity?.devicesError ?? '', /devices network error/)
  ctrl.dispose()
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
