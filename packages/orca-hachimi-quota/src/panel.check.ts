// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. Seed persisted state so check renders fresh, single, pool, loginPending, and settingsOpen cleanly.
import { defineCheck } from 'orca/testing'

const SAMPLE_EGRESSES = [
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

const SAMPLE_ACCOUNTS = [
  {
    account: 'alpha@example.com',
    egressId: 'us-agy',
    deviceId: null,
    hasRefreshToken: true,
    tosAccepted: true,
    expiresAtMs: 1799000000000,
    active: true
  },
  {
    account: 'beta@example.com',
    egressId: 'jp-8765',
    deviceId: null,
    hasRefreshToken: true,
    tosAccepted: true,
    expiresAtMs: 1799000000000,
    active: false
  }
]

const ALPHA_SNAP = {
  ok: true,
  account: 'alpha@example.com',
  fetchedAtMs: 1798050000000,
  egressId: 'us-agy',
  exitIp: '203.0.113.10',
  tierName: 'Ultra',
  status: 'allowed',
  fiveHour: {
    usedPercent: 12.5,
    utilization: 0.125,
    resetsAtMs: 1798064400000,
    remaining: 42000,
    total: 48000
  },
  sevenDay: {
    usedPercent: 4.2,
    utilization: 0.042,
    resetsAtMs: 1798611851000,
    remaining: 927000,
    total: 967680
  },
  error: null
}

const ALPHA_CLOUD = {
  account: 'alpha@example.com',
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
      cid: 'conv-001',
      title: 'Refactor proxy egress probing',
      status: 'active',
      updatedAtMs: 1798049950000,
      deviceHost: 'studio-mac'
    },
    {
      cid: 'conv-002',
      title: 'Review plugin v0.5.0 release checklist',
      status: 'idle',
      updatedAtMs: 1798049200000,
      deviceHost: 'gpu-node'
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

const POOL_STATE_SHARED = {
  pollSettingsSchemaVersion: 2,
  selectedAccount: 'alpha@example.com',
  selectionMode: 'pool',
  enabledAccounts: ['alpha@example.com', 'beta@example.com'],
  accounts: SAMPLE_ACCOUNTS,
  configuredEgresses: SAMPLE_EGRESSES,
  lastSuccessAtMs: 1798050000000,
  activeDeviceCountByAccount: {
    'alpha@example.com': 2
  },
  cacheByAccount: {
    'alpha@example.com': ALPHA_SNAP
  },
  quotaByAccount: {
    'alpha@example.com': {
      account: 'alpha@example.com',
      status: 'ok',
      fiveHour: {
        usedPercent: 12.5,
        utilization: 0.125,
        resetsAtMs: 1798064400000,
        remaining: 42000,
        total: 48000
      },
      sevenDay: {
        usedPercent: 4.2,
        utilization: 0.042,
        resetsAtMs: 1798611851000,
        remaining: 927000,
        total: 967680
      },
      fiveHourRemainingPercent: 87.5,
      sevenDayRemainingPercent: 95.8,
      fiveHourUsedPercent: 12.5,
      sevenDayUsedPercent: 4.2,
      fiveHourResetsAtMs: 1798064400000,
      sevenDayResetsAtMs: 1798611851000,
      egressId: 'us-agy',
      exitIp: '203.0.113.10',
      tierName: 'Ultra',
      quotaStatus: 'allowed',
      updatedAtMs: 1798050000000,
      error: null
    },
    'beta@example.com': {
      account: 'beta@example.com',
      status: 'ok',
      fiveHour: {
        usedPercent: 38,
        utilization: 0.38,
        resetsAtMs: 1798068000000,
        remaining: 29760,
        total: 48000
      },
      sevenDay: {
        usedPercent: 18.5,
        utilization: 0.185,
        resetsAtMs: 1798615451000,
        remaining: 788659,
        total: 967680
      },
      fiveHourRemainingPercent: 62,
      sevenDayRemainingPercent: 81.5,
      fiveHourUsedPercent: 38,
      sevenDayUsedPercent: 18.5,
      fiveHourResetsAtMs: 1798068000000,
      sevenDayResetsAtMs: 1798615451000,
      egressId: 'us-agy',
      exitIp: '203.0.113.10',
      tierName: 'Ultra',
      quotaStatus: 'allowed',
      updatedAtMs: 1798050000000,
      error: null
    }
  },
  cloudCacheByAccount: {
    'alpha@example.com': ALPHA_CLOUD
  },
  pool: {
    mode: 'pool',
    defaultMaxConcurrent: 14,
    requireIndependentEgress: false,
    enabledAccounts: ['alpha@example.com', 'beta@example.com'],
    configuredEgresses: SAMPLE_EGRESSES,
    sharedEgressGroups: [
      {
        reason: 'shared_egress_id',
        key: 'us-agy',
        accounts: ['alpha@example.com', 'beta@example.com'],
        detail: 'alpha@example.com、beta@example.com 共用出口 us-agy'
      }
    ],
    sharedEgressNotice: 'alpha@example.com、beta@example.com 共用出口 us-agy',
    totalActiveLeases: 3,
    totalCapacity: 28,
    enabledCount: 2,
    eligibleCount: 2,
    fetchedAtMs: 1798050000000,
    warnings: [],
    accountsByEmail: {
      'alpha@example.com': {
        account: 'alpha@example.com',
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
      'beta@example.com': {
        account: 'beta@example.com',
        enabled: true,
        eligible: true,
        ineligibleReasons: [],
        egressId: 'us-agy',
        endpoint: '198.51.100.10:8001',
        expectedIp: '203.0.113.10',
        independentEgressOk: true,
        independentEgressReason: null,
        activeLeases: 0,
        maxConcurrent: 14,
        cooldownUntilMs: 1798050045000,
        cooldownRemainingMs: 45000,
        cooldownReason: 'RESOURCE_EXHAUSTED'
      }
    }
  }
}

export default defineCheck({
  fresh: {},
  single: {
    storage: {
      hachimiQuotaState: {
        pollSettingsSchemaVersion: 2,
        selectedAccount: 'alpha@example.com',
        selectionMode: 'single',
        accounts: SAMPLE_ACCOUNTS,
        configuredEgresses: SAMPLE_EGRESSES,
        lastSuccessAtMs: 1798050000000,
        cacheByAccount: {
          'alpha@example.com': ALPHA_SNAP
        },
        cloudCacheByAccount: {
          'alpha@example.com': ALPHA_CLOUD
        },
        pool: {
          mode: 'single',
          defaultMaxConcurrent: 14,
          requireIndependentEgress: false,
          enabledAccounts: null,
          configuredEgresses: SAMPLE_EGRESSES,
          totalActiveLeases: 1,
          totalCapacity: 14,
          enabledCount: 1,
          eligibleCount: 1,
          fetchedAtMs: 1798050000000,
          warnings: [],
          accountsByEmail: {
            'alpha@example.com': {
              account: 'alpha@example.com',
              enabled: true,
              eligible: true,
              ineligibleReasons: [],
              egressId: 'us-agy',
              endpoint: '198.51.100.10:8001',
              expectedIp: '203.0.113.10',
              independentEgressOk: true,
              independentEgressReason: null,
              activeLeases: 1,
              maxConcurrent: 14,
              cooldownUntilMs: null,
              cooldownRemainingMs: 0,
              cooldownReason: null
            }
          }
        }
      }
    }
  },
  pool: {
    storage: {
      hachimiQuotaState: POOL_STATE_SHARED
    }
  },
  loginPending: {
    storage: {
      hachimiQuotaState: {
        pollSettingsSchemaVersion: 2,
        selectedAccount: 'alpha@example.com',
        selectionMode: 'single',
        accounts: SAMPLE_ACCOUNTS,
        configuredEgresses: SAMPLE_EGRESSES,
        lastSuccessAtMs: 1798050000000,
        loginFlow: {
          status: 'awaiting_paste',
          account: 'gamma@example.com',
          egressId: 'jp-8765',
          noBrowser: true,
          authUrl: 'https://accounts.google.com/o/oauth2/auth?state=example&code_challenge_method=S256',
          startedAtMs: 1798050000000,
          error: null
        },
        cacheByAccount: {
          'alpha@example.com': ALPHA_SNAP
        },
        cloudCacheByAccount: {
          'alpha@example.com': ALPHA_CLOUD
        },
        pool: {
          mode: 'single',
          defaultMaxConcurrent: 14,
          requireIndependentEgress: false,
          enabledAccounts: null,
          configuredEgresses: SAMPLE_EGRESSES,
          totalActiveLeases: 1,
          totalCapacity: 14,
          enabledCount: 1,
          eligibleCount: 1,
          fetchedAtMs: 1798050000000,
          warnings: [],
          accountsByEmail: {}
        }
      }
    }
  },
  settingsOpen: {
    storage: {
      hachimiQuotaCheckDrawers: {
        cloud: true,
        egress: true,
        settings: true
      },
      hachimiQuotaState: POOL_STATE_SHARED
    }
  }
})
