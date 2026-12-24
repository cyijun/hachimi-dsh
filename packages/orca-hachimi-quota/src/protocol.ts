// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type PoolMode = 'single' | 'pool'

export interface GemAccountInfo {
  account: string
  egressId: string | null
  deviceId: string | null
  hasRefreshToken: boolean
  tosAccepted: boolean
  expiresAtMs: number | null
  active: boolean
}

export interface AccountPoolInfo {
  account: string
  enabled: boolean
  eligible: boolean
  ineligibleReasons: string[]
  egressId: string | null
  endpoint: string | null
  expectedIp: string | null
  independentEgressOk: boolean
  independentEgressReason: string | null
  activeLeases: number
  maxConcurrent: number
  cooldownUntilMs: number | null
  cooldownRemainingMs: number
  cooldownReason: string | null
}

export interface PoolStatusSnapshot {
  mode: PoolMode
  defaultMaxConcurrent: number
  totalActiveLeases: number
  totalCapacity: number
  enabledCount: number
  eligibleCount: number
  fetchedAtMs: number
  warnings: string[]
  accountsByEmail: Record<string, AccountPoolInfo>
}

export interface QuotaWindow {
  /** Percentage used in [0, 100], rounded to 1 decimal place. */
  usedPercent: number
  utilization: number
  resetsAtMs: number | null
  remaining: number | null
  total: number | null
}

export interface AccountQuotaSnapshot {
  ok: boolean
  account: string
  fetchedAtMs: number
  egressId: string | null
  exitIp: string | null
  tierName: string | null
  status: string | null
  fiveHour: QuotaWindow | null
  sevenDay: QuotaWindow | null
  error: string | null
}

export interface CloudDeviceInfo {
  host: string
  updatedAtMs: number
  toolDeclCount: number
}

export interface CloudActivitySnapshot {
  account: string
  fetchedAtMs: number
  sessionsOk: boolean
  totalCount: number | null
  agentCount: number | null
  chatCount: number | null
  truncated: boolean
  activeCount: number | null
  activeCheckMethod: string | null
  recentActiveCount: number | null
  sessionsError: string | null
  devicesOk: boolean
  deviceCount: number | null
  devices: CloudDeviceInfo[]
  devicesError: string | null
}

export interface QuotaState {
  selectedAccount: string | null
  activeAccount: string | null
  accounts: GemAccountInfo[]
  snapshot: AccountQuotaSnapshot | null
  /** Last known snapshots by account email, purely for display; never polled in background. */
  cacheByAccount: Record<string, AccountQuotaSnapshot>
  /** Cloud cross-device sessions & devices summary for the currently selected account only. */
  cloudActivity: CloudActivitySnapshot | null
  /** Cached cloud activity by account email, purely for display; never polled in background. */
  cloudCacheByAccount: Record<string, CloudActivitySnapshot>
  /** Purely local concurrency & pool status scanned from disk (zero network requests). */
  pool: PoolStatusSnapshot | null
  refreshing: boolean
  switchingTo: string | null
  pollIntervalMinutes: number
  lastError: string | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the current account list, active/selected account, local pool status, and latest snapshot. */
    'quota.getState': { output: QuotaState }
    /** Polls quota ONLY for the currently selected account, and refreshes pure-local concurrency state. */
    'quota.refresh': { output: QuotaState }
    /** Re-reads configured accounts & local concurrency state from disk with ZERO network requests. */
    'account.reload': { output: QuotaState }
    /** Sets the default active account (`gem auth use <email>`) and polls ONLY that account. */
    'account.select': { input: { account: string }; output: QuotaState }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever accounts, selection, local concurrency, loading state, or quota change. */
    'quota.updated': QuotaState
  }
}
