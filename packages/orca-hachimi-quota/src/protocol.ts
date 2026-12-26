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

export interface CloudSessionSummary {
  cid: string
  title: string
  status: string
  updatedAtMs: number
  deviceHost: string | null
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
  sessions: CloudSessionSummary[]
  sessionsError: string | null
  devicesOk: boolean
  deviceCount: number | null
  activeDeviceCount24h: number
  devices: CloudDeviceInfo[]
  devicesError: string | null
}

export interface RefreshPolicyState {
  /** Base interval configured by user: 0 (manual only) or 15 / 30 / 60 minutes. */
  baseIntervalMinutes: number
  /** Actual effective interval after multi-device throttling (0 if manual only, capped at 90m). */
  effectiveIntervalMinutes: number
  /** Persisted 24h active device count driving multi-device throttling. */
  activeDeviceCount: number
  /** True when activeDeviceCount >= 2 and automatic refresh is enabled. */
  multiDeviceThrottled: boolean
  /** Consecutive 429 / RESOURCE_EXHAUSTED / rate-limit responses. */
  consecutiveRateLimits: number
  /** Epoch ms until which automatic polling backs off after rate-limit errors. */
  backoffUntilMs: number | null
  /** Last successful lightweight quota refresh timestamp (ms). */
  lastSuccessAtMs: number | null
  /** Next scheduled automatic jittered refresh timestamp (ms), or null if manual only. */
  nextRefreshAtMs: number | null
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

export interface EgressUpsertInput {
  egressId: string
  type: 'http-connect' | 'socks5'
  host: string
  port: number
  region?: string
  tz?: string
  username?: string
  password?: string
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
  /** Last known snapshots by account email, purely for display and restart debounce. */
  cacheByAccount: Record<string, AccountQuotaSnapshot>
  /** On-demand cross-device sessions & devices summary for the inspected account (NEVER polled in background). */
  cloudActivity: CloudActivitySnapshot | null
  /** Cached on-demand cloud activity by account email (NEVER polled in background). */
  cloudCacheByAccount: Record<string, CloudActivitySnapshot>
  /** Persisted 24h active device count by account email, used for multi-device adaptive throttling. */
  activeDeviceCountByAccount: Record<string, number>
  /** Account currently executing an on-demand cloud sessions/devices query, if any. */
  cloudQueryingAccount: string | null
  /** Purely local concurrency & pool status scanned from disk (zero network requests). */
  pool: PoolStatusSnapshot | null
  /** Low-frequency anti-risk refresh policy & schedule telemetry. */
  refreshPolicy: RefreshPolicyState
  refreshing: boolean
  switchingTo: string | null
  busyAction: string | null
  pollIntervalMinutes: number
  lastError: string | null
  lastNotice: string | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the current account list, mode, pool status, refresh policy, login flow, and cached snapshots. */
    'quota.getState': { output: QuotaState }
    /** Refreshes lightweight quota ONLY (serially with stagger in pool mode); NEVER calls sessions/devices. */
    'quota.refresh': { output: QuotaState }
    /** Refreshes lightweight quota for a SINGLE account only; NEVER triggers full-pool or sessions/devices. */
    'quota.refreshAccount': { input: { account: string }; output: QuotaState }
    /** On-demand query of cross-device sessions & desktop devices for ONE account; updates multi-device throttle count. */
    'cloud.query': { input?: { account?: string }; output: QuotaState }
    /** Re-reads configured accounts, egresses, & local concurrency state from disk with ZERO network requests. */
    'account.reload': { output: QuotaState }
    /** Legacy alias of mode.setSingleAccount. */
    'account.select': { input: { account: string }; output: QuotaState }
    /** Switches to single-account mode (`gem auth use` + `gem pool disable`) and refreshes lightweight quota for that account. */
    'mode.setSingleAccount': { input: { account: string }; output: QuotaState }
    /** Switches to or updates multi-account pool mode (`gem pool enable --accounts ...`). */
    'mode.setPoolMode': { input: { enabledAccounts: string[] }; output: QuotaState }
    /** Changes ONLY the single inspected account in the panel without modifying pool selection or triggering heavy cloud RPCs. */
    'account.inspect': { input: { account: string }; output: QuotaState }
    /** Rebinds an account's egressId (`gem auth set-egress`) and reloads local metadata. */
    'account.setEgress': { input: { account: string; egressId: string }; output: QuotaState }
    /** Removes an authenticated account (`gem auth remove <email> --yes`) and reloads local metadata. */
    'account.remove': { input: { account: string }; output: QuotaState }
    /** Probes real exit IP and atomically upserts a proxy exit in guard.json (`gem egress upsert`). */
    'egress.upsert': { input: EgressUpsertInput; output: QuotaState }
    /** Updates concurrency pool global maxConcurrent (1..15) and/or requireIndependentEgress (`gem pool set`). */
    'pool.updateSettings': {
      input: { maxConcurrent?: number; requireIndependentEgress?: boolean }
      output: QuotaState
    }
    /** Clears cooldown state for one or all accounts (`gem pool clear-cooldown`). */
    'pool.clearCooldown': { input?: { account?: string }; output: QuotaState }
    /** Updates automatic refresh interval setting (0 = manual only, or 15 / 30 / 60 minutes). */
    'settings.setPollInterval': { input: { pollIntervalMinutes: number }; output: QuotaState }
    /** Ensures active-account.json is set, backs up cordis.patch.yml, and comments out hardcoded account/egressId lines. */
    'cordis.fixHardcode': { output: QuotaState }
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
