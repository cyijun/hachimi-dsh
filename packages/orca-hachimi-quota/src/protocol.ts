// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type PoolMode = 'single' | 'pool'
export type SelectionMode = PoolMode

export interface GemAccountInfo {
  account: string
  egressId: string | null
  deviceId: string | null
  hasRefreshToken: boolean
  tosAccepted: boolean
  expiresAtMs: number | null
  active: boolean
}

export interface ConfiguredEgressInfo {
  egressId: string
  type: 'socks5' | 'http-connect'
  host: string
  port: number
  expectedIp: string
  label: string
  country: string
  region: string
  tz: string
  isDefault: boolean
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

export interface SharedEgressGroup {
  reason: 'shared_egress_id' | 'shared_endpoint' | 'shared_expected_ip'
  key: string
  accounts: string[]
  detail: string
}

export interface PoolStatusSnapshot {
  mode: PoolMode
  defaultMaxConcurrent: number
  requireIndependentEgress: boolean
  enabledAccounts: string[] | null
  configuredEgresses: ConfiguredEgressInfo[]
  sharedEgressGroups: SharedEgressGroup[]
  sharedEgressNotice: string | null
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

export type AccountQuotaFetchStatus = 'ok' | 'loading' | 'error'

export interface AccountQuotaSummary {
  account: string
  status: AccountQuotaFetchStatus
  /** Full 5-hour quota window (usedPercent, resetsAtMs, remaining, total) for rendering a complete quota card. */
  fiveHour: QuotaWindow | null
  /** Full 7-day quota window (usedPercent, resetsAtMs, remaining, total) for rendering a complete quota card. */
  sevenDay: QuotaWindow | null
  /** Remaining 5-hour quota percentage in [0, 100], rounded to 1 decimal place. */
  fiveHourRemainingPercent: number | null
  /** Remaining 7-day quota percentage in [0, 100], rounded to 1 decimal place. */
  sevenDayRemainingPercent: number | null
  fiveHourUsedPercent: number | null
  sevenDayUsedPercent: number | null
  fiveHourResetsAtMs: number | null
  sevenDayResetsAtMs: number | null
  egressId: string | null
  exitIp: string | null
  tierName: string | null
  quotaStatus: string | null
  updatedAtMs: number | null
  error: string | null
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

export interface CordisHardcodeWarning {
  filePath: string
  fields: string[]
  message: string
}

export type LoginFlowStatus =
  | 'idle'
  | 'awaiting_browser'
  | 'awaiting_paste'
  | 'exchanging'
  | 'succeeded'
  | 'error'

export interface LoginFlowState {
  status: LoginFlowStatus
  account: string | null
  egressId: string | null
  noBrowser: boolean
  authUrl: string | null
  startedAtMs: number | null
  error: string | null
}

export interface QuotaState {
  selectedAccount: string | null
  activeAccount: string | null
  selectionMode: SelectionMode
  requireIndependentEgress: boolean
  enabledAccounts: string[]
  configuredEgresses: ConfiguredEgressInfo[]
  /** Blocking egress errors keyed by account email (missing guard.json egress, or shared egress only when requireIndependentEgress is true). */
  egressConflicts: Record<string, string[]>
  /** Non-blocking informational notice when enabled pool accounts share an egress. */
  sharedEgressNotice: string | null
  cordisHardcodeWarning: CordisHardcodeWarning | null
  loginFlow: LoginFlowState
  accounts: GemAccountInfo[]
  snapshot: AccountQuotaSnapshot | null
  /** Per-account balance summary (5h/7d remaining %, resetsAt, ok/loading/error, updatedAt). */
  quotaByAccount: Record<string, AccountQuotaSummary>
  /** Last known snapshots by account email, purely for display; never polled in background. */
  cacheByAccount: Record<string, AccountQuotaSnapshot>
  /** Cloud cross-device sessions & devices summary for the currently inspected account only. */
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
    /** Returns the current account list, mode, pool status, login flow, and latest snapshot. */
    'quota.getState': { output: QuotaState }
    /** Polls quota & cloud activity ONLY for the currently inspected single account, plus local pool scan. */
    'quota.refresh': { output: QuotaState }
    /** Re-reads configured accounts, egresses, & local concurrency state from disk with ZERO network requests. */
    'account.reload': { output: QuotaState }
    /** Legacy alias of mode.setSingleAccount. */
    'account.select': { input: { account: string }; output: QuotaState }
    /** Switches to single-account mode (`gem auth use` + `gem pool disable`) and polls ONLY that account. */
    'mode.setSingleAccount': { input: { account: string }; output: QuotaState }
    /** Switches to or updates multi-account pool mode (`gem pool enable --accounts ...`); ZERO network calls. */
    'mode.setPoolMode': { input: { enabledAccounts: string[] }; output: QuotaState }
    /** Changes ONLY the single inspected/polled account in the panel without modifying pool selection. */
    'account.inspect': { input: { account: string }; output: QuotaState }
    /** Starts a background S256 PKCE login subprocess (`gem auth login`). */
    'login.start': {
      input: { account: string; egressId: string; noBrowser?: boolean }
      output: QuotaState
    }
    /** Submits a pasted redirect URL or authorization code to the active `--no-browser` login process. */
    'login.submitCallback': { input: { input: string }; output: QuotaState }
    /** Cancels any active PKCE login subprocess and resets loginFlow to idle. */
    'login.cancel': { output: QuotaState }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever accounts, mode, login flow, local concurrency, or quota change. */
    'quota.updated': QuotaState
  }
}
