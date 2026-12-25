import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  AccountQuotaSummary,
  CloudActivitySnapshot,
  ConfiguredEgressInfo,
  CordisHardcodeWarning,
  LoginFlowState,
  PoolStatusSnapshot,
  QuotaState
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
  } = {}
): PoolStatusSnapshot {
  const enabledList = opts.enabledAccounts ?? ['a@example.com', 'b@example.com']
  const requireIndependentEgress = opts.requireIndependentEgress === true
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
    defaultMaxConcurrent: 14,
    requireIndependentEgress,
    enabledAccounts: enabledList,
    configuredEgresses: SAMPLE_EGRESSES,
    sharedEgressGroups: sharedGroups,
    sharedEgressNotice: sharedGroups[0]?.detail ?? null,
    totalActiveLeases: 3,
    totalCapacity: enabledList.length * 14,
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
        maxConcurrent: 14,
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
        maxConcurrent: 14,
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
              maxConcurrent: 14,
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
  opts: {
    mode?: 'single' | 'pool'
    requireIndependentEgress?: boolean
    enabledAccounts?: string[]
    conflictOnC?: boolean
    cooldownOnB?: number
    cordisHardcodeWarning?: CordisHardcodeWarning | null
    loginFlow?: LoginFlowState
    quotaByAccount?: Record<string, AccountQuotaSummary>
  } = {}
): QuotaState {
  const mode = opts.mode ?? 'single'
  const requireIndependentEgress = opts.requireIndependentEgress === true
  const enabledAccounts = opts.enabledAccounts ?? ['a@example.com', 'b@example.com']
  const pool = makePool(mode, {
    conflictOnC: opts.conflictOnC,
    requireIndependentEgress,
    cooldownOnB: opts.cooldownOnB,
    enabledAccounts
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
  const cloud = makeCloud(selected)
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
          usedPercent: 12,
          utilization: 0.12,
          resetsAtMs: 1798064400000,
          remaining: 42000,
          total: 48000
        },
        sevenDay: {
          usedPercent: 3,
          utilization: 0.03,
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
          usedPercent: 55,
          utilization: 0.55,
          resetsAtMs: 1798068000000,
          remaining: 21600,
          total: 48000
        },
        sevenDay: {
          usedPercent: 11,
          utilization: 0.11,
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
    cloudCacheByAccount: { [selected]: cloud },
    pool,
    refreshing: false,
    switchingTo: null,
    pollIntervalMinutes: 5,
    lastError: null
  }
}

test('allows checking shared-egress accounts by default in pool mode, enforces conflicts only under strict requireIndependentEgress=true, and inspects accounts without changing pool', async () => {
  let state = makeState('a@example.com', 12, 3, {
    mode: 'single',
    conflictOnC: true,
    requireIndependentEgress: false,
    cordisHardcodeWarning: {
      filePath: '~/.dsh/profiles/acp/cordis.patch.yml',
      fields: ['account'],
      message: '检测到 ~/.dsh/profiles/acp/cordis.patch.yml 的 dsh-hachimi-acp 硬编码了 account，建议注释掉以免覆盖面板切换。'
    }
  })

  const singleCalls: string[] = []
  const poolCalls: string[][] = []
  const inspectCalls: string[] = []
  let refreshed = 0

  const host = mockHost({
    requests: {
      'quota.getState': () => state,
      'quota.refresh': () => {
        refreshed += 1
        return state
      },
      'account.reload': () => state,
      'mode.setSingleAccount': ({ account }) => {
        singleCalls.push(account)
        state = makeState(account, 42, 9, { mode: 'single', conflictOnC: true, requireIndependentEgress: false })
        return state
      },
      'mode.setPoolMode': ({ enabledAccounts }) => {
        poolCalls.push(enabledAccounts)
        state = makeState(state.selectedAccount!, 55, 11, {
          mode: 'pool',
          enabledAccounts,
          conflictOnC: true,
          requireIndependentEgress: false,
          cooldownOnB: 45_000
        })
        return state
      },
      'account.inspect': ({ account }) => {
        inspectCalls.push(account)
        state = makeState(account, 77, 15, {
          mode: 'pool',
          enabledAccounts: state.enabledAccounts,
          conflictOnC: true,
          requireIndependentEgress: false
        })
        return state
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '单账号' }))
  assert.ok(view.find({ text: /硬编码了 account/ }))
  assert.ok(view.find({ text: '本机并发 3/14' }))
  assert.ok(view.find({ text: '云端在途 4' }))
  assert.ok(view.find({ text: '已用 12%' }))

  // Single mode: click b@example.com switches global active account
  await view.press({ type: 'ListItem', label: 'b@example.com' })
  assert.deepEqual(singleCalls, ['b@example.com'])
  assert.ok(view.find({ text: '已用 42%' }))

  // Toggle top mode to 多选（并发池）-> renders full quota Card for EACH enabled account (2 cards), NO card for unchecked c@example.com!
  await view.press({ type: 'Button', text: '多选（并发池）' })
  assert.equal(poolCalls.length, 1)
  assert.ok(view.find({ text: '并发池' }))
  assert.ok(view.find({ text: /每个已勾选账号展示完整额度卡片/ }))
  assert.ok(view.find({ type: 'Card', label: 'a@example.com' }))
  assert.ok(view.find({ type: 'Card', label: 'b@example.com' }))
  assert.equal(view.find({ type: 'Card', label: 'c@example.com' }), null)
  assert.ok(view.find({ type: 'Card', label: '跨设备会话与设备 · b@example.com' }))
  // Both cards display full 5h/7d progress bars & reset times
  assert.equal(view.findAll({ type: 'Progress', label: '5 小时窗口' }).length, 2)
  assert.equal(view.findAll({ type: 'Progress', label: '7 天窗口' }).length, 2)
  assert.ok(view.find({ text: '已用 12%' }))
  assert.ok(view.find({ text: '已用 3%' }))
  assert.ok(view.find({ text: '已用 55%' }))
  assert.ok(view.find({ text: '已用 11%' }))
  assert.ok(view.find({ text: '未启用' }))
  assert.equal(view.find({ text: '出口冲突' }), null)
  assert.ok(view.find({ text: '冷却 45s' }))

  // Shared-egress account c@example.com checkbox is ENABLED -> checking it renders 3 full quota cards!
  const cBoxDefault = view.find({ type: 'Checkbox', label: 'c@example.com' })
  assert.ok(cBoxDefault)
  assert.equal(cBoxDefault.disabled, false)

  await view.toggle({ type: 'Checkbox', label: 'c@example.com' })
  assert.deepEqual(poolCalls.at(-1), ['a@example.com', 'b@example.com', 'c@example.com'])
  assert.ok(view.find({ text: /共用出口：a@example\.com、c@example\.com 共用出口 us-agy/ }))
  assert.ok(view.find({ type: 'Card', label: 'c@example.com' }))
  assert.equal(view.findAll({ type: 'Progress', label: '5 小时窗口' }).length, 3)
  assert.equal(view.findAll({ type: 'Progress', label: '7 天窗口' }).length, 3)
  assert.ok(view.find({ text: '已用 25%' }))

  // Single-account quota error displays isolated error callout inside b's card while a's full card stays intact
  await view.post(
    'quota.updated',
    makeState('a@example.com', 12, 3, {
      mode: 'pool',
      enabledAccounts: ['a@example.com', 'b@example.com'],
      conflictOnC: true,
      requireIndependentEgress: false,
      quotaByAccount: {
        'a@example.com': {
          account: 'a@example.com',
          status: 'ok',
          fiveHour: { usedPercent: 12, utilization: 0.12, resetsAtMs: 1798064400000, remaining: 42000, total: 48000 },
          sevenDay: { usedPercent: 3, utilization: 0.03, resetsAtMs: 1798611851000, remaining: 927000, total: 967680 },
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
          status: 'error',
          fiveHour: null,
          sevenDay: null,
          fiveHourRemainingPercent: null,
          sevenDayRemainingPercent: null,
          fiveHourUsedPercent: null,
          sevenDayUsedPercent: null,
          fiveHourResetsAtMs: null,
          sevenDayResetsAtMs: null,
          egressId: 'jp-8765',
          exitIp: null,
          tierName: null,
          quotaStatus: null,
          updatedAtMs: 1798050000000,
          error: 'proxy timeout'
        }
      }
    })
  )
  assert.ok(view.find({ type: 'Card', label: 'a@example.com' }))
  assert.ok(view.find({ text: '已用 12%' }))
  assert.ok(view.find({ type: 'Card', label: 'b@example.com' }))
  assert.ok(view.find({ text: 'proxy timeout' }))

  // Clicking 查看跨设备会话 on b's card calls account.inspect and switches bottom cross-device card without altering pool
  await view.press({ type: 'Button', text: '查看跨设备会话' })
  assert.equal(inspectCalls.length, 1)
  assert.ok(view.find({ type: 'Card', label: '跨设备会话与设备 · b@example.com' }))

  // If user manually enables strict requireIndependentEgress=true, conflicting c@example.com IS blocked
  await view.post(
    'quota.updated',
    makeState('a@example.com', 55, 11, {
      mode: 'pool',
      enabledAccounts: ['a@example.com', 'b@example.com'],
      conflictOnC: true,
      requireIndependentEgress: true
    })
  )
  assert.ok(view.find({ text: '出口冲突' }))
  assert.ok(view.find({ text: '与 a@example.com 共用出口 us-agy' }))
  const cBoxStrict = view.find({ type: 'Checkbox', label: 'c@example.com' })
  assert.ok(cBoxStrict)
  assert.equal(cBoxStrict.disabled, true)

  // Refresh button works
  await view.press({ label: '刷新当前账号额度' })
  assert.equal(refreshed, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('supports panel PKCE login flow (--no-browser), callback submission, cancellation, and auto-collapse on success', async () => {
  let state = makeState('a@example.com', 10, 2, { mode: 'single' })
  const startCalls: Array<{ account: string; egressId: string; noBrowser?: boolean }> = []
  const callbackCalls: string[] = []
  let cancelCalls = 0

  const host = mockHost({
    requests: {
      'quota.getState': () => state,
      'quota.refresh': () => state,
      'account.reload': () => state,
      'login.start': (input) => {
        startCalls.push(input)
        state = makeState('a@example.com', 10, 2, {
          mode: 'single',
          loginFlow: {
            status: input.noBrowser ? 'awaiting_paste' : 'awaiting_browser',
            account: input.account,
            egressId: input.egressId,
            noBrowser: Boolean(input.noBrowser),
            authUrl: 'https://accounts.google.com/o/oauth2/auth?state=s123&code_challenge=cc',
            startedAtMs: 1798050000000,
            error: null
          }
        })
        return state
      },
      'login.submitCallback': ({ input }) => {
        callbackCalls.push(input)
        state = makeState('a@example.com', 10, 2, {
          mode: 'single',
          loginFlow: {
            status: 'exchanging',
            account: 'new@example.com',
            egressId: 'jp-8765',
            noBrowser: true,
            authUrl: 'https://accounts.google.com/o/oauth2/auth?state=s123&code_challenge=cc',
            startedAtMs: 1798050000000,
            error: null
          }
        })
        return state
      },
      'login.cancel': () => {
        cancelCalls += 1
        state = makeState('a@example.com', 10, 2, { mode: 'single', loginFlow: IDLE_LOGIN })
        return state
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.find({ type: 'Button', text: '+ 登录账号' }), null)
  await view.press({ type: 'Button', text: '登录账号' })
  assert.ok(view.find({ type: 'Card', label: '登录账号（PKCE）' }))

  await view.type({ type: 'Input', label: 'Google 账号邮箱' }, 'new@example.com')
  await view.select({ type: 'Select', label: '绑定独立出口（egressId）' }, 'jp-8765')
  await view.toggle({ type: 'Checkbox', label: '无浏览器（手动粘贴回调）' })
  await view.press({ type: 'Button', text: '发起登录' })

  assert.deepEqual(startCalls, [{ account: 'new@example.com', egressId: 'jp-8765', noBrowser: true }])
  assert.ok(view.find({ text: /accounts\.google\.com/ }))

  await view.type({ type: 'Input', label: '回调 URL 或授权码' }, 'http://127.0.0.1:49152/?state=s123&code=abc')
  await view.press({ type: 'Button', text: '提交回调' })
  assert.deepEqual(callbackCalls, ['http://127.0.0.1:49152/?state=s123&code=abc'])
  assert.ok(view.find({ text: '正在通过锁出口换取令牌…' }))

  // Cancel works while exchanging
  await view.press({ type: 'Button', text: '取消' })
  assert.equal(cancelCalls, 1)

  // Worker pushes succeeded -> login form auto-collapses and shows success banner
  await view.post(
    'quota.updated',
    makeState('a@example.com', 10, 2, {
      mode: 'single',
      loginFlow: {
        status: 'succeeded',
        account: 'new@example.com',
        egressId: 'jp-8765',
        noBrowser: true,
        authUrl: null,
        startedAtMs: 1798050000000,
        error: null
      }
    })
  )
  assert.equal(view.find({ type: 'Card', label: '登录账号（PKCE）' }), null)
  assert.ok(view.find({ text: '已完成 new@example.com 登录' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
