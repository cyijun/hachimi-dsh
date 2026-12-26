import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  AccountQuotaSummary,
  CloudActivitySnapshot,
  ConfiguredEgressInfo,
  CordisHardcodeWarning,
  EgressUpsertInput,
  LoginFlowState,
  PoolStatusSnapshot,
  QuotaState,
  RefreshPolicyState
} from './protocol'

const SAMPLE_EGRESSES: ConfiguredEgressInfo[] = [
  {
    egressId: 'us-agy',
    type: 'http-connect',
    host: '198.51.100.10',
    port: 8001,
    expectedIp: '203.0.113.10',
    label: 'US',
    country: 'US',
    region: 'US',
    tz: 'America/Los_Angeles',
    isDefault: true
  },
  {
    egressId: 'jp-8765',
    type: 'http-connect',
    host: '198.51.100.11',
    port: 8002,
    expectedIp: '203.0.113.11',
    label: 'JP',
    country: 'JP',
    region: 'JP',
    tz: 'Asia/Tokyo',
    isDefault: false
  }
]

const IDLE_LOGIN: LoginFlowState = {
  status: 'idle',
  account: null,
  egressId: null,
  noBrowser: false,
  authUrl: null,
  startedAtMs: null,
  error: null
}

function makePool(
  mode: 'single' | 'pool',
  opts: {
    conflictOnC?: boolean
    requireIndependentEgress?: boolean
    cooldownOnB?: number
    enabledAccounts?: string[]
    defaultMaxConcurrent?: number
  } = {}
): PoolStatusSnapshot {
  const enabledList = opts.enabledAccounts ?? ['a@example.com', 'b@example.com']
  const requireIndependentEgress = opts.requireIndependentEgress === true
  const maxConc = opts.defaultMaxConcurrent ?? 14
  const sharesUsAgy =
    Boolean(opts.conflictOnC) && enabledList.includes('a@example.com') && enabledList.includes('c@example.com')
  const sharedGroups = sharesUsAgy
    ? [
        {
          reason: 'shared_egress_id' as const,
          key: 'us-agy',
          accounts: ['a@example.com', 'c@example.com'],
          detail: 'a@example.com、c@example.com 共用出口 us-agy'
        }
      ]
    : []
  return {
    mode,
    defaultMaxConcurrent: maxConc,
    requireIndependentEgress,
    enabledAccounts: enabledList,
    configuredEgresses: SAMPLE_EGRESSES,
    sharedEgressGroups: sharedGroups,
    sharedEgressNotice: sharedGroups[0]?.detail ?? null,
    totalActiveLeases: 3,
    totalCapacity: enabledList.length * maxConc,
    enabledCount: enabledList.length,
    eligibleCount: enabledList.length,
    fetchedAtMs: 1798050000000,
    warnings: [],
    accountsByEmail: {
      'a@example.com': {
        account: 'a@example.com',
        enabled: enabledList.includes('a@example.com'),
        eligible: enabledList.includes('a@example.com'),
        ineligibleReasons: [],
        egressId: 'us-agy',
        endpoint: '198.51.100.10:8001',
        expectedIp: '203.0.113.10',
        independentEgressOk: true,
        independentEgressReason: null,
        activeLeases: 3,
        maxConcurrent: maxConc,
        cooldownUntilMs: null,
        cooldownRemainingMs: 0,
        cooldownReason: null
      },
      'b@example.com': {
        account: 'b@example.com',
        enabled: enabledList.includes('b@example.com'),
        eligible: enabledList.includes('b@example.com'),
        ineligibleReasons: [],
        egressId: 'jp-8765',
        endpoint: '198.51.100.11:8002',
        expectedIp: '203.0.113.11',
        independentEgressOk: true,
        independentEgressReason: null,
        activeLeases: 0,
        maxConcurrent: maxConc,
        cooldownUntilMs: opts.cooldownOnB ? 1798050000000 + opts.cooldownOnB : null,
        cooldownRemainingMs: opts.cooldownOnB ?? 0,
        cooldownReason: opts.cooldownOnB ? 'RESOURCE_EXHAUSTED' : null
      },
      ...(opts.conflictOnC
        ? {
            'c@example.com': {
              account: 'c@example.com',
              enabled: enabledList.includes('c@example.com'),
              eligible: enabledList.includes('c@example.com') && !requireIndependentEgress,
              ineligibleReasons: [],
              egressId: 'us-agy',
              endpoint: '198.51.100.10:8001',
              expectedIp: '203.0.113.10',
              independentEgressOk: !requireIndependentEgress,
              independentEgressReason: requireIndependentEgress ? 'shared egressId "us-agy" with a@example.com' : null,
              activeLeases: 0,
              maxConcurrent: maxConc,
              cooldownUntilMs: null,
              cooldownRemainingMs: 0,
              cooldownReason: null
            }
          }
        : {})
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
    sessions: [
      {
        cid: 'conv-1',
        title: 'Implement v0.5.0 panel',
        status: 'active',
        updatedAtMs: 1798049950000,
        deviceHost: 'studio-mac'
      }
    ],
    sessionsError: null,
    devicesOk: true,
    deviceCount: 2,
    activeDeviceCount24h: 2,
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
  opts: {
    mode?: 'single' | 'pool'
    requireIndependentEgress?: boolean
    enabledAccounts?: string[]
    conflictOnC?: boolean
    cooldownOnB?: number
    defaultMaxConcurrent?: number
    cordisHardcodeWarning?: CordisHardcodeWarning | null
    loginFlow?: LoginFlowState
    quotaByAccount?: Record<string, AccountQuotaSummary>
    refreshPolicy?: Partial<RefreshPolicyState>
    cloudActivity?: CloudActivitySnapshot | null
    lastNotice?: string | null
  } = {}
): QuotaState {
  const mode = opts.mode ?? 'single'
  const requireIndependentEgress = opts.requireIndependentEgress === true
  const enabledAccounts = opts.enabledAccounts ?? ['a@example.com', 'b@example.com']
  const pool = makePool(mode, {
    conflictOnC: opts.conflictOnC,
    requireIndependentEgress,
    cooldownOnB: opts.cooldownOnB,
    enabledAccounts,
    defaultMaxConcurrent: opts.defaultMaxConcurrent
  })
  const snap = {
    ok: true,
    account: selected,
    fetchedAtMs: 1798050000000,
    egressId: selected === 'b@example.com' ? 'jp-8765' : 'us-agy',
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
  const cloud = opts.cloudActivity !== undefined ? opts.cloudActivity : null
  const refreshPolicy: RefreshPolicyState = {
    baseIntervalMinutes: 30,
    effectiveIntervalMinutes: 30,
    activeDeviceCount: 1,
    multiDeviceThrottled: false,
    consecutiveRateLimits: 0,
    backoffUntilMs: null,
    lastSuccessAtMs: 1798050000000,
    nextRefreshAtMs: 1798051800000,
    ...opts.refreshPolicy
  }
  return {
    selectedAccount: selected,
    activeAccount: selected,
    selectionMode: mode,
    requireIndependentEgress,
    enabledAccounts,
    configuredEgresses: SAMPLE_EGRESSES,
    egressConflicts:
      requireIndependentEgress && opts.conflictOnC
        ? { 'c@example.com': ['与 a@example.com 共用出口 us-agy'] }
        : {},
    sharedEgressNotice: pool.sharedEgressNotice,
    cordisHardcodeWarning: opts.cordisHardcodeWarning ?? null,
    loginFlow: opts.loginFlow ?? IDLE_LOGIN,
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
      },
      ...(opts.conflictOnC
        ? [
            {
              account: 'c@example.com',
              egressId: 'us-agy',
              deviceId: null,
              hasRefreshToken: true,
              tosAccepted: true,
              expiresAtMs: 1799000000000,
              active: false
            }
          ]
        : [])
    ],
    snapshot: snap,
    quotaByAccount: opts.quotaByAccount ?? {
      'a@example.com': {
        account: 'a@example.com',
        status: 'ok',
        fiveHour: {
          usedPercent: selected === 'a@example.com' ? used5h : 12,
          utilization: (selected === 'a@example.com' ? used5h : 12) / 100,
          resetsAtMs: 1798064400000,
          remaining: 42000,
          total: 48000
        },
        sevenDay: {
          usedPercent: selected === 'a@example.com' ? used7d : 3,
          utilization: (selected === 'a@example.com' ? used7d : 3) / 100,
          resetsAtMs: 1798611851000,
          remaining: 927000,
          total: 967680
        },
        fiveHourRemainingPercent: 88,
        sevenDayRemainingPercent: 97,
        fiveHourUsedPercent: 12,
        sevenDayUsedPercent: 3,
        fiveHourResetsAtMs: 1798064400000,
        sevenDayResetsAtMs: 1798611851000,
        egressId: 'us-agy',
        exitIp: '203.0.113.10',
        tierName: 'Ultra',
        quotaStatus: 'allowed',
        updatedAtMs: 1798050000000,
        error: null
      },
      'b@example.com': {
        account: 'b@example.com',
        status: 'ok',
        fiveHour: {
          usedPercent: selected === 'b@example.com' ? used5h : 55,
          utilization: (selected === 'b@example.com' ? used5h : 55) / 100,
          resetsAtMs: 1798068000000,
          remaining: 21600,
          total: 48000
        },
        sevenDay: {
          usedPercent: selected === 'b@example.com' ? used7d : 11,
          utilization: (selected === 'b@example.com' ? used7d : 11) / 100,
          resetsAtMs: 1798615451000,
          remaining: 861235,
          total: 967680
        },
        fiveHourRemainingPercent: 45,
        sevenDayRemainingPercent: 89,
        fiveHourUsedPercent: 55,
        sevenDayUsedPercent: 11,
        fiveHourResetsAtMs: 1798068000000,
        sevenDayResetsAtMs: 1798615451000,
        egressId: 'jp-8765',
        exitIp: '203.0.113.11',
        tierName: 'Ultra',
        quotaStatus: 'allowed',
        updatedAtMs: 1798050000000,
        error: null
      },
      ...(opts.conflictOnC
        ? {
            'c@example.com': {
              account: 'c@example.com',
              status: 'ok',
              fiveHour: {
                usedPercent: 25,
                utilization: 0.25,
                resetsAtMs: 1798071600000,
                remaining: 36000,
                total: 48000
              },
              sevenDay: {
                usedPercent: 8,
                utilization: 0.08,
                resetsAtMs: 1798619051000,
                remaining: 890265,
                total: 967680
              },
              fiveHourRemainingPercent: 75,
              sevenDayRemainingPercent: 92,
              fiveHourUsedPercent: 25,
              sevenDayUsedPercent: 8,
              fiveHourResetsAtMs: 1798071600000,
              sevenDayResetsAtMs: 1798619051000,
              egressId: 'us-agy',
              exitIp: '203.0.113.10',
              tierName: 'Ultra',
              quotaStatus: 'allowed',
              updatedAtMs: 1798050000000,
              error: null
            }
          }
        : {})
    },
    cacheByAccount: { [selected]: snap },
    cloudActivity: cloud,
    cloudCacheByAccount: cloud ? { [selected]: cloud } : {},
    activeDeviceCountByAccount: cloud ? { [selected]: cloud.activeDeviceCount24h } : {},
    cloudQueryingAccount: null,
    pool,
    refreshPolicy,
    refreshing: false,
    switchingTo: null,
    busyAction: null,
    pollIntervalMinutes: refreshPolicy.baseIntervalMinutes,
    lastError: null,
    lastNotice: opts.lastNotice ?? null
  }
}

test('single/pool quota cards, per-card single refresh, cordis one-click fix, rebind egress, and two-step confirm remove', async () => {
  let state = makeState('a@example.com', 12, 3, {
    mode: 'single',
    conflictOnC: true,
    requireIndependentEgress: false,
    cordisHardcodeWarning: {
      filePath: '~/.dsh/profiles/acp/cordis.patch.yml',
      fields: ['account'],
      message: '检测到 ~/.dsh/profiles/acp/cordis.patch.yml 的 dsh-hachimi-acp 硬编码了 account，建议备份并注释以免覆盖面板切换。'
    }
  })

  const refreshAccountCalls: string[] = []
  const rebindCalls: Array<{ account: string; egressId: string }> = []
  const removeCalls: string[] = []
  const poolCalls: string[][] = []
  let cordisFixCalls = 0
  let refreshAllCalls = 0

  const host = mockHost({
    requests: {
      'quota.getState': () => state,
      'quota.refresh': () => {
        refreshAllCalls += 1
        return state
      },
      'quota.refreshAccount': ({ account }) => {
        refreshAccountCalls.push(account)
        return state
      },
      'cordis.fixHardcode': () => {
        cordisFixCalls += 1
        state = makeState('a@example.com', 12, 3, {
          mode: 'single',
          conflictOnC: true,
          cordisHardcodeWarning: null,
          lastNotice: '已备份至 cordis.patch.yml.bak-20261226并注释 account'
        })
        return state
      },
      'account.setEgress': ({ account, egressId }) => {
        rebindCalls.push({ account, egressId })
        state = makeState(state.selectedAccount!, 12, 3, {
          mode: state.selectionMode,
          conflictOnC: true,
          lastNotice: `已将 ${account} 改绑至出口 ${egressId}`
        })
        return state
      },
      'account.remove': ({ account }) => {
        removeCalls.push(account)
        state = makeState('a@example.com', 12, 3, {
          mode: state.selectionMode,
          lastNotice: `已移除账号 ${account}`
        })
        return state
      },
      'mode.setPoolMode': ({ enabledAccounts }) => {
        poolCalls.push(enabledAccounts)
        state = makeState('a@example.com', 12, 3, {
          mode: 'pool',
          enabledAccounts,
          conflictOnC: true,
          cooldownOnB: 45_000
        })
        return state
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '单账号' }))
  assert.ok(view.find({ text: /自动约 30m/ }))
  assert.ok(view.find({ text: /硬编码了 account/ }))

  // 1. One-click backup & comment cordis hardcode
  await view.press({ type: 'Button', text: '备份并注释硬编码' })
  assert.equal(cordisFixCalls, 1)
  assert.equal(view.find({ text: '备份并注释硬编码' }), null)
  assert.ok(view.find({ text: /cordis\.patch\.yml\.bak-/ }))

  // 2. Per-card independent refresh button
  await view.press({ type: 'Button', text: '单独刷新' })
  assert.deepEqual(refreshAccountCalls, ['a@example.com'])

  // 3. Rebind egress on first account row
  const rebindBtns = view.findAll({ type: 'Button', text: '改绑出口' })
  assert.ok(rebindBtns.length >= 2)
  await view.press(rebindBtns[0])
  await view.select({ type: 'Select', label: '为 a@example.com 选择出口' }, 'jp-8765')
  await view.press({ type: 'Button', text: '确认改绑' })
  assert.deepEqual(rebindCalls, [{ account: 'a@example.com', egressId: 'jp-8765' }])

  // 4. Remove account MUST require inline two-step confirmation (1st click does NOT call account.remove!)
  const removeBtns = view.findAll({ type: 'Button', text: '移除' })
  await view.press(removeBtns[1])
  assert.equal(removeCalls.length, 0, 'first click must only open confirmation, never delete immediately')
  assert.ok(view.find({ type: 'Callout', label: '确认移除 b@example.com？' }))
  await view.press({ type: 'Button', text: '取消' })
  assert.equal(removeCalls.length, 0)

  // Confirm delete on second click
  await view.press(view.findAll({ type: 'Button', text: '移除' })[1])
  await view.press({ type: 'Button', text: '确认移除' })
  assert.deepEqual(removeCalls, ['b@example.com'])

  // 5. Switch to pool mode -> renders full quota card per enabled account
  await view.press({ type: 'Button', text: '多选（并发池）' })
  assert.equal(poolCalls.length, 1)
  assert.equal(view.findAll({ type: 'Button', text: '单独刷新' }).length, 2)
  assert.equal(view.findAll({ type: 'Progress', label: '5 小时窗口' }).length, 2)

  // 6. Top refresh-all button
  await view.press({ type: 'Button', text: '全部刷新' })
  assert.equal(refreshAllCalls, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('four collapsible drawers: on-demand cloud query, PKCE login, egress upsert, and concurrency/refresh settings', async () => {
  let state = makeState('a@example.com', 10, 2, {
    mode: 'pool',
    cooldownOnB: 45_000,
    defaultMaxConcurrent: 14,
    refreshPolicy: {
      baseIntervalMinutes: 30,
      effectiveIntervalMinutes: 30,
      activeDeviceCount: 1,
      multiDeviceThrottled: false
    }
  })

  const cloudQueries: Array<string | undefined> = []
  const egressUpserts: EgressUpsertInput[] = []
  const poolUpdates: Array<{ maxConcurrent?: number; requireIndependentEgress?: boolean }> = []
  const pollChanges: number[] = []
  let cooldownClears = 0
  const loginStarts: Array<{ account: string; egressId: string; noBrowser?: boolean }> = []

  const host = mockHost({
    requests: {
      'quota.getState': () => state,
      'cloud.query': (input) => {
        cloudQueries.push(input?.account)
        const target = input?.account || 'a@example.com'
        state = makeState(target, 10, 2, {
          mode: 'pool',
          cooldownOnB: 45_000,
          cloudActivity: makeCloud(target),
          refreshPolicy: {
            baseIntervalMinutes: 30,
            effectiveIntervalMinutes: 45,
            activeDeviceCount: 2,
            multiDeviceThrottled: true
          }
        })
        return state
      },
      'egress.upsert': (input) => {
        egressUpserts.push(input)
        state = makeState('a@example.com', 10, 2, {
          mode: 'pool',
          cooldownOnB: 45_000,
          lastNotice: `已新增出口 ${input.egressId}（出口 IP 203.0.113.99）`
        })
        return state
      },
      'pool.updateSettings': (input) => {
        poolUpdates.push(input)
        state = makeState('a@example.com', 10, 2, {
          mode: 'pool',
          cooldownOnB: 45_000,
          defaultMaxConcurrent: input.maxConcurrent ?? state.pool!.defaultMaxConcurrent,
          requireIndependentEgress: input.requireIndependentEgress ?? state.requireIndependentEgress
        })
        return state
      },
      'pool.clearCooldown': () => {
        cooldownClears += 1
        state = makeState('a@example.com', 10, 2, {
          mode: 'pool',
          cooldownOnB: 0,
          lastNotice: '已清除 1 个账号的冷却态'
        })
        return state
      },
      'settings.setPollInterval': ({ pollIntervalMinutes }) => {
        pollChanges.push(pollIntervalMinutes)
        state = makeState('a@example.com', 10, 2, {
          mode: 'pool',
          refreshPolicy: {
            baseIntervalMinutes: pollIntervalMinutes,
            effectiveIntervalMinutes: pollIntervalMinutes,
            activeDeviceCount: 1,
            multiDeviceThrottled: false
          }
        })
        return state
      },
      'login.start': (input) => {
        loginStarts.push(input)
        state = makeState('a@example.com', 10, 2, {
          mode: 'pool',
          loginFlow: {
            status: input.noBrowser ? 'awaiting_paste' : 'awaiting_browser',
            account: input.account,
            egressId: input.egressId,
            noBrowser: Boolean(input.noBrowser),
            authUrl: 'https://accounts.google.com/o/oauth2/auth?state=s1',
            startedAtMs: 1798050000000,
            error: null
          }
        })
        return state
      }
    }
  })

  const view = await mount(panel, { host })

  // All 4 drawers start collapsed by default!
  const collapsibles = view.findAll({ type: 'Collapsible' })
  assert.equal(collapsibles.length, 4)
  for (const c of collapsibles) {
    assert.equal(c.props.open, false, `drawer ${String(c.label)} must start collapsed`)
  }

  // Drawer 1: on-demand cloud sessions & devices query -> shows sessions, devices, and multi-device throttle badge
  await view.toggle({ type: 'Collapsible', label: '跨设备会话与设备（按需查询）' })
  await view.press({ type: 'Button', text: '查询跨设备会话与设备' })
  assert.deepEqual(cloudQueries, ['a@example.com'])
  assert.ok(view.find({ text: 'Implement v0.5.0 panel' }))
  assert.ok(view.find({ text: 'studio-mac' }))
  assert.ok(view.find({ text: '多设备降频 ~45m' }))

  // Drawer 2: re-login prefill from account row auto-opens login drawer with email pre-filled
  const reloginBtns = view.findAll({ type: 'Button', text: '重登/续期' })
  await view.press(reloginBtns[0])
  assert.equal(view.find({ type: 'Button', text: '+ 发起登录' }), null)
  await view.press({ type: 'Button', text: '发起登录' })
  assert.deepEqual(loginStarts, [{ account: 'a@example.com', egressId: 'us-agy', noBrowser: false }])

  // Drawer 3: egress upsert form
  await view.toggle({ type: 'Collapsible', label: '代理出口管理（guard.json）' })
  await view.type({ type: 'Input', label: '出口 ID（egressId）' }, 'sg-new')
  await view.type({ type: 'Input', label: '代理主机（IPv4）' }, '198.51.100.55')
  await view.type({ type: 'Input', label: '端口（1–65535）' }, '8899')
  await view.type({ type: 'Input', label: '地区（可选）' }, 'SG')
  await view.press({ type: 'Button', text: '探测出口 IP 并保存' })
  assert.deepEqual(egressUpserts, [
    { egressId: 'sg-new', type: 'http-connect', host: '198.51.100.55', port: 8899, region: 'SG' }
  ])

  // Drawer 4: concurrency & refresh settings (poll interval, maxConcurrent slider, clear cooldown, independent egress switch)
  await view.toggle({ type: 'Collapsible', label: '并发与刷新设置' })
  await view.select({ type: 'Select', label: '自动刷新间隔' }, '60')
  assert.deepEqual(pollChanges, [60])

  await view.slide({ type: 'Slider', label: '单账号并发上限（1–15）' }, 10)
  await view.press({ type: 'Button', text: '应用并发上限' })

  await view.toggle({ type: 'Switch', label: '严格要求独立出口' })
  assert.deepEqual(poolUpdates, [{ maxConcurrent: 10 }, { requireIndependentEgress: true }])

  await view.press({ type: 'Button', text: '清除冷却' })
  assert.equal(cooldownClears, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
