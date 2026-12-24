// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. Seed persisted state so check renders empty, single-mode, and pool-mode states cleanly.
import { defineCheck } from 'orca/testing'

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
  sessionsError: null,
  devicesOk: true,
  deviceCount: 2,
  devices: [
    { host: 'studio-mac', updatedAtMs: 1798050000000, toolDeclCount: 8 },
    { host: 'gpu-node', updatedAtMs: 1798049900000, toolDeclCount: 0 }
  ],
  devicesError: null
}

export default defineCheck({
  fresh: {},
  seeded: {
    storage: {
      hachimiQuotaState: {
        selectedAccount: 'alpha@example.com',
        cacheByAccount: {
          'alpha@example.com': ALPHA_SNAP
        },
        cloudCacheByAccount: {
          'alpha@example.com': ALPHA_CLOUD
        },
        pool: {
          mode: 'single',
          defaultMaxConcurrent: 14,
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
  poolMode: {
    storage: {
      hachimiQuotaState: {
        selectedAccount: 'alpha@example.com',
        cacheByAccount: {
          'alpha@example.com': ALPHA_SNAP
        },
        cloudCacheByAccount: {
          'alpha@example.com': ALPHA_CLOUD
        },
        pool: {
          mode: 'pool',
          defaultMaxConcurrent: 14,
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
              egressId: 'jp-8765',
              endpoint: '198.51.100.11:8002',
              expectedIp: '203.0.113.11',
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
    }
  }
})
