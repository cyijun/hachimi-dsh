import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { CloudActivitySnapshot, PoolStatusSnapshot, QuotaState } from './protocol'

function makePool(mode: 'single' | 'pool', opts: { conflictOnB?: boolean; cooldownOnB?: number } = {}): PoolStatusSnapshot {
  return {
    mode,
    defaultMaxConcurrent: 14,
    totalActiveLeases: 3,
    totalCapacity: opts.conflictOnB ? 14 : 28,
    enabledCount: 2,
    eligibleCount: opts.conflictOnB ? 1 : 2,
    fetchedAtMs: 1798050000000,
    warnings: opts.conflictOnB ? ['b@example.com: ineligible (shared expectedIp 203.0.113.10 with a@example.com)'] : [],
    accountsByEmail: {
      'a@example.com': {
        account: 'a@example.com',
        enabled: true,
        eligible: true,
        ineligibleReasons: [],
        egressId: 'us-agy',
        endpoint: '198.51.100.10:8001',
        expectedIp: '203.0.113.10',
        independentEgressOk: true,
        independentEgressReason: null,
        activeLeases: 3,
        maxConcurrent: 14,
        cooldownUntilMs: null,
        cooldownRemainingMs: 0,
        cooldownReason: null
      },
      'b@example.com': {
        account: 'b@example.com',
        enabled: true,
        eligible: !opts.conflictOnB,
        ineligibleReasons: opts.conflictOnB ? ['shared expectedIp 203.0.113.10 with a@example.com'] : [],
        egressId: 'jp-8765',
        endpoint: '198.51.100.11:8002',
        expectedIp: opts.conflictOnB ? '203.0.113.10' : '203.0.113.11',
        independentEgressOk: !opts.conflictOnB,
        independentEgressReason: opts.conflictOnB ? 'shared expectedIp 203.0.113.10 with a@example.com' : null,
        activeLeases: 0,
        maxConcurrent: 14,
        cooldownUntilMs: opts.cooldownOnB ? 1798050000000 + opts.cooldownOnB : null,
        cooldownRemainingMs: opts.cooldownOnB ?? 0,
        cooldownReason: opts.cooldownOnB ? 'RESOURCE_EXHAUSTED' : null
      }
    }
  }
}

function makeCloud(account: string): CloudActivitySnapshot {
  return {
    account,
    fetchedAtMs: 1798050000000,
    sessionsOk: true,
    totalCount: 275,
    agentCount: 214,
    chatCount: 61,
    truncated: false,
    activeCount: 4,
    activeCheckMethod: 'list_conversation_turns_completeness',
    recentActiveCount: 6,
    sessionsError: null,
    devicesOk: true,
    deviceCount: 2,
    devices: [
      { host: 'studio-mac', updatedAtMs: 1798050000000, toolDeclCount: 8 },
      { host: 'gpu-node', updatedAtMs: 1798049900000, toolDeclCount: 0 }
    ],
    devicesError: null
  }
}

function makeState(
  selected: string,
  used5h: number,
  used7d: number,
  pool: PoolStatusSnapshot | null = makePool('single'),
  cloudActivity: CloudActivitySnapshot | null = makeCloud(selected)
): QuotaState {
  const snap = {
    ok: true,
    account: selected,
    fetchedAtMs: 1798050000000,
    egressId: selected === 'a@example.com' ? 'us-agy' : 'jp-8765',
    exitIp: '203.0.113.10',
    tierName: 'Ultra',
    status: 'allowed',
    fiveHour: {
      usedPercent: used5h,
      utilization: used5h / 100,
      resetsAtMs: 1798064400000,
      remaining: 42000,
      total: 48000
    },
    sevenDay: {
      usedPercent: used7d,
      utilization: used7d / 100,
      resetsAtMs: 1798611851000,
      remaining: 927000,
      total: 967680
    },
    error: null
  }
  return {
    selectedAccount: selected,
    activeAccount: selected,
    accounts: [
      {
        account: 'a@example.com',
        egressId: 'us-agy',
        deviceId: null,
        hasRefreshToken: true,
        tosAccepted: true,
        expiresAtMs: 1799000000000,
        active: selected === 'a@example.com'
      },
      {
        account: 'b@example.com',
        egressId: 'jp-8765',
        deviceId: null,
        hasRefreshToken: true,
        tosAccepted: true,
        expiresAtMs: 1799000000000,
        active: selected === 'b@example.com'
      }
    ],
    snapshot: snap,
    cacheByAccount: { [selected]: snap },
    cloudActivity,
    cloudCacheByAccount: cloudActivity ? { [selected]: cloudActivity } : {},
    pool,
    refreshing: false,
    switchingTo: null,
    pollIntervalMinutes: 5,
    lastError: null
  }
}

test('renders active quota, single/pool mode badge, local concurrency, and switches accounts via worker request', async () => {
  let state = makeState('a@example.com', 12, 3, makePool('single'))
  const selectedCalls: string[] = []
  let refreshed = 0

  const host = mockHost({
    requests: {
      'quota.getState': () => state,
      'quota.refresh': () => {
        refreshed += 1
        state = makeState(state.selectedAccount!, 15, 4, state.pool)
        return state
      },
      'account.reload': () => state,
      'account.select': ({ account }) => {
        selectedCalls.push(account)
        state = makeState(account, 42, 9, state.pool)
        return state
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '单账号' }))
  assert.ok(view.find({ text: '本机并发 3/14' }))
  assert.ok(view.find({ text: '云端在途 4' }))
  assert.ok(view.find({ text: '云端会话 275' }))
  assert.ok(view.find({ text: '设备 2 台' }))
  assert.ok(view.find({ text: '已注册设备（2 台）：studio-mac、gpu-node' }))
  assert.ok(view.find({ text: '已用 12%' }))
  assert.ok(view.find({ text: '已用 3%' }))

  // Switch to b@example.com.
  await view.press({ type: 'ListItem', label: 'b@example.com' })
  assert.deepEqual(selectedCalls, ['b@example.com'])
  assert.ok(view.find({ text: '已用 42%' }))

  // Worker push switches into pool mode with cooldown + egress warning on b@example.com.
  await view.post('quota.updated', makeState('a@example.com', 55, 11, makePool('pool', { conflictOnB: true, cooldownOnB: 45_000 })))
  assert.ok(view.find({ text: '并发池' }))
  assert.ok(view.find({ text: '池并发 3/14' }))
  assert.ok(view.find({ text: '出口异常' }))
  assert.ok(view.find({ text: '已用 55%' }))

  // Push pool mode with healthy egress and cooldown only on b@example.com.
  await view.post('quota.updated', makeState('a@example.com', 55, 11, makePool('pool', { conflictOnB: false, cooldownOnB: 45_000 })))
  assert.ok(view.find({ text: '冷却 45s' }))

  // Refresh button calls quota.refresh.
  await view.press({ label: '刷新当前账号额度' })
  assert.equal(refreshed, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
