// Orca plugin worker for Gemini Janus (hachimi-dsh) quota monitoring, pure-local concurrency display, and account switching.
// Invariant: background polling and manual refresh ONLY query the single currently selected account.
// Local concurrency & pool status (`gem pool status --json`) is purely local disk scanning with ZERO network requests.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AccountPoolInfo,
  AccountQuotaSnapshot,
  CloudActivitySnapshot,
  CloudDeviceInfo,
  GemAccountInfo,
  PoolMode,
  PoolStatusSnapshot,
  QuotaState,
  QuotaWindow
} from './protocol'

const STORAGE_STATE_KEY = 'hachimiQuotaState'
const DEFAULT_POLL_MINUTES = 5
const MIN_POLL_MINUTES = 1
const MAX_POLL_MINUTES = 60
const DEFAULT_MAX_CONCURRENT = 14

interface PersistedQuotaData {
  selectedAccount: string | null
  cacheByAccount: Record<string, AccountQuotaSnapshot>
  cloudCacheByAccount: Record<string, CloudActivitySnapshot>
  pool: PoolStatusSnapshot | null
}

interface RawPool {
  poolType?: number
  label?: string
  utilization?: number
  resetsAt?: number
  remaining?: number
  total?: number
}

interface RawQuotaOutput {
  ok?: boolean
  account?: string
  egressId?: string | null
  exitIp?: string | null
  tierName?: string | null
  error?: string | null
  pools?: RawPool[]
  reading?: {
    status?: string | null
    windows?: {
      five_hour?: { utilization?: number; resetsAt?: number }
      seven_day?: { utilization?: number; resetsAt?: number }
    }
  }
}

interface RawPoolAccountOutput {
  account?: unknown
  enabled?: unknown
  eligible?: unknown
  ineligibleReasons?: unknown
  egressId?: unknown
  endpoint?: unknown
  expectedIp?: unknown
  independentEgress?: {
    ok?: unknown
    reason?: unknown
  } | null
  activeLeases?: unknown
  maxConcurrent?: unknown
  cooldownUntil?: unknown
  cooldownRemainingMs?: unknown
  cooldownReason?: unknown
}

interface RawPoolStatusOutput {
  mode?: unknown
  defaultMaxConcurrent?: unknown
  totalActiveLeases?: unknown
  totalCapacity?: unknown
  enabledCount?: unknown
  eligibleCount?: unknown
  warnings?: unknown
  accounts?: unknown
}

interface RawSessionsOutput {
  ok?: unknown
  account?: unknown
  totalCount?: unknown
  agentCount?: unknown
  chatCount?: unknown
  truncated?: unknown
  activeCount?: unknown
  activeCheckMethod?: unknown
  recentActiveCount?: unknown
  error?: unknown
}

interface RawDevicesOutput {
  ok?: unknown
  account?: unknown
  deviceCount?: unknown
  devices?: unknown
  error?: unknown
}

export interface CliRunnerResult {
  code: number
  stdout: string
  stderr: string
}

export type CliRunner = (
  args: string[],
  options: { timeoutMs: number; hachimiRoot: string | null; gemCliPath: string }
) => Promise<CliRunnerResult>

export interface WorkerDeps {
  runCli?: CliRunner
  now?: () => number
  schedulePolling?: boolean
}

function expandHome(rawPath: string, home = homedir()): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2))
  }
  return trimmed
}

function defaultGemCliPath(home = homedir()): string {
  return join(home, 'Documents', 'workspace', 'hachimi-dsh', 'packages', 'gem-runtime', 'gem', 'gem-cli.ts')
}

function walkUpForGemCli(
  startDir: string,
  maxLevels: number,
  existsFn: (p: string) => boolean
): string | null {
  let cur = startDir
  for (let i = 0; i <= maxLevels; i++) {
    const candidates = [
      join(cur, 'packages', 'gem-runtime', 'gem', 'gem-cli.ts'),
      join(cur, 'gem-runtime', 'gem', 'gem-cli.ts')
    ]
    for (const candidate of candidates) {
      if (existsFn(candidate)) return candidate
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

export function findMonorepoGemCliPath(options: {
  moduleUrl?: string
  cwd?: string
  existsFn?: (p: string) => boolean
} = {}): string | null {
  const existsFn = options.existsFn ?? existsSync
  const rawUrl = options.moduleUrl ?? import.meta.url
  if (rawUrl && rawUrl.startsWith('file:')) {
    try {
      const moduleDir = dirname(fileURLToPath(rawUrl))
      const hit = walkUpForGemCli(moduleDir, 4, existsFn)
      if (hit) return hit
    } catch {
      // Ignore non-file or unparseable module URLs.
    }
  }
  const cwd = options.cwd ?? (typeof process.cwd === 'function' ? process.cwd() : '')
  if (cwd) {
    const hit = walkUpForGemCli(cwd, 3, existsFn)
    if (hit) return hit
  }
  return null
}

export function resolveGemCliPath(
  cliSetting: string,
  options: {
    moduleUrl?: string
    cwd?: string
    home?: string
    existsFn?: (p: string) => boolean
  } = {}
): string {
  const monorepoPath = findMonorepoGemCliPath(options)
  if (monorepoPath) return monorepoPath
  const home = options.home ?? homedir()
  const trimmed = cliSetting.trim()
  if (trimmed) return expandHome(trimmed, home)
  return defaultGemCliPath(home)
}

function resolveNodeBinary(): string {
  const envNode = process.env.HACHIMI_NODE?.trim()
  if (envNode && existsSync(envNode)) return envNode

  if (process.platform === 'win32') {
    const winCandidates: string[] = []
    if (process.env.NVM_SYMLINK) {
      winCandidates.push(join(process.env.NVM_SYMLINK, 'node.exe'))
    }
    winCandidates.push('C:\\nvm4w\\nodejs\\node.exe')
    if (process.env.ProgramFiles) {
      winCandidates.push(join(process.env.ProgramFiles, 'nodejs', 'node.exe'))
    }
    for (const candidate of winCandidates) {
      if (existsSync(candidate)) return candidate
    }
    return 'node'
  }

  // Prefer Node 24+ from nvm because gem-cli.ts relies on native TypeScript type-stripping.
  const nvmDir = join(homedir(), '.nvm/versions/node')
  if (existsSync(nvmDir)) {
    try {
      const candidates = readdirSync(nvmDir)
        .filter((name) => /^v(2[4-9]|[3-9]\d)\./.test(name))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      for (const ver of candidates) {
        const bin = join(nvmDir, ver, 'bin/node')
        if (existsSync(bin)) return bin
      }
    } catch {
      // Fall through to standard binary locations.
    }
  }

  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (existsSync(candidate)) return candidate
  }
  return 'node'
}

export function defaultRunCli(
  args: string[],
  options: { timeoutMs: number; hachimiRoot: string | null; gemCliPath: string }
): Promise<CliRunnerResult> {
  const nodeBin = resolveNodeBinary()
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (options.hachimiRoot) {
    env.HACHIMI_ROOT = options.hachimiRoot
  }
  return new Promise((resolve) => {
    execFile(
      nodeBin,
      [options.gemCliPath, ...args],
      {
        env,
        timeout: options.timeoutMs,
        maxBuffer: 512 * 1024,
        encoding: 'utf8'
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? Number((err as { code: number }).code)
            : err
              ? 1
              : 0
        resolve({
          code: exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? (err ? err.message : ''))
        })
      }
    )
  })
}

function clampPollMinutes(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_POLL_MINUTES
  return Math.max(MIN_POLL_MINUTES, Math.min(MAX_POLL_MINUTES, Math.round(n)))
}

function parseJsonSafe<T>(text: string): T | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as T
  } catch {
    return null
  }
}

function toResetMs(resetsAt: unknown): number | null {
  const sec = Number(resetsAt)
  if (!Number.isFinite(sec) || sec <= 0) return null
  const ms = sec * 1000
  return ms < 8.64e15 ? ms : null
}

function toFiniteNumber(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function toOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function buildWindow(
  win: { utilization?: number; resetsAt?: number } | undefined,
  pool: RawPool | undefined
): QuotaWindow | null {
  const rawUtil = toFiniteNumber(win?.utilization ?? pool?.utilization)
  if (rawUtil === null) return null
  const utilization = Math.max(0, rawUtil)
  const usedPercent = Math.round(utilization * 1000) / 10
  return {
    usedPercent,
    utilization,
    resetsAtMs: toResetMs(win?.resetsAt ?? pool?.resetsAt),
    remaining: toFiniteNumber(pool?.remaining),
    total: toFiniteNumber(pool?.total)
  }
}

export function normalizeAccounts(raw: unknown): GemAccountInfo[] {
  if (!Array.isArray(raw)) return []
  const list: GemAccountInfo[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const account = typeof rec.account === 'string' ? rec.account.trim() : ''
    if (!account) continue
    const expiresRaw = toFiniteNumber(rec.expiresAt)
    list.push({
      account,
      egressId: toOptionalString(rec.egressId),
      deviceId: toOptionalString(rec.deviceId),
      hasRefreshToken: Boolean(rec.hasRefreshToken),
      tosAccepted: Boolean(rec.tosAccepted),
      expiresAtMs: expiresRaw !== null && expiresRaw > 0 ? expiresRaw : null,
      active: Boolean(rec.active)
    })
  }
  return list
}

export function normalizePoolStatus(raw: unknown, nowMs: number): PoolStatusSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as RawPoolStatusOutput
  const mode: PoolMode = rec.mode === 'pool' ? 'pool' : 'single'
  const defaultMaxRaw = toFiniteNumber(rec.defaultMaxConcurrent)
  const defaultMaxConcurrent =
    defaultMaxRaw !== null && defaultMaxRaw >= 1 ? Math.trunc(defaultMaxRaw) : DEFAULT_MAX_CONCURRENT

  const accountsByEmail: Record<string, AccountPoolInfo> = {}
  if (Array.isArray(rec.accounts)) {
    for (const item of rec.accounts) {
      if (!item || typeof item !== 'object') continue
      const a = item as RawPoolAccountOutput
      const account = toOptionalString(a.account)
      if (!account) continue
      const activeLeasesRaw = toFiniteNumber(a.activeLeases)
      const maxRaw = toFiniteNumber(a.maxConcurrent)
      const cdUntilRaw = toFiniteNumber(a.cooldownUntil)
      const cdRemRaw = toFiniteNumber(a.cooldownRemainingMs)
      const reasons = Array.isArray(a.ineligibleReasons)
        ? a.ineligibleReasons.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : []
      const indOk = a.independentEgress ? Boolean(a.independentEgress.ok) : Boolean(a.eligible)
      const indReason = a.independentEgress ? toOptionalString(a.independentEgress.reason) : null

      accountsByEmail[account] = {
        account,
        enabled: a.enabled !== false,
        eligible: Boolean(a.eligible),
        ineligibleReasons: reasons,
        egressId: toOptionalString(a.egressId),
        endpoint: toOptionalString(a.endpoint),
        expectedIp: toOptionalString(a.expectedIp),
        independentEgressOk: indOk,
        independentEgressReason: indReason,
        activeLeases: activeLeasesRaw !== null && activeLeasesRaw >= 0 ? Math.trunc(activeLeasesRaw) : 0,
        maxConcurrent: maxRaw !== null && maxRaw >= 1 ? Math.trunc(maxRaw) : defaultMaxConcurrent,
        cooldownUntilMs: cdUntilRaw !== null && cdUntilRaw > 0 ? cdUntilRaw : null,
        cooldownRemainingMs: cdRemRaw !== null && cdRemRaw > 0 ? Math.trunc(cdRemRaw) : 0,
        cooldownReason: toOptionalString(a.cooldownReason)
      }
    }
  }

  const totalActiveRaw = toFiniteNumber(rec.totalActiveLeases)
  const totalCapRaw = toFiniteNumber(rec.totalCapacity)
  const enabledRaw = toFiniteNumber(rec.enabledCount)
  const eligibleRaw = toFiniteNumber(rec.eligibleCount)
  const warnings = Array.isArray(rec.warnings)
    ? rec.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : []

  return {
    mode,
    defaultMaxConcurrent,
    totalActiveLeases: totalActiveRaw !== null && totalActiveRaw >= 0 ? Math.trunc(totalActiveRaw) : 0,
    totalCapacity: totalCapRaw !== null && totalCapRaw >= 0 ? Math.trunc(totalCapRaw) : 0,
    enabledCount: enabledRaw !== null && enabledRaw >= 0 ? Math.trunc(enabledRaw) : 0,
    eligibleCount: eligibleRaw !== null && eligibleRaw >= 0 ? Math.trunc(eligibleRaw) : 0,
    fetchedAtMs: nowMs,
    warnings,
    accountsByEmail
  }
}

export function normalizeQuotaOutput(
  account: string,
  raw: RawQuotaOutput | null,
  fallbackError: string | null,
  nowMs: number
): AccountQuotaSnapshot {
  if (!raw || raw.ok === false) {
    return {
      ok: false,
      account,
      fetchedAtMs: nowMs,
      egressId: raw?.egressId ?? null,
      exitIp: raw?.exitIp ?? null,
      tierName: raw?.tierName ?? null,
      status: null,
      fiveHour: null,
      sevenDay: null,
      error: (raw?.error && String(raw.error).trim()) || fallbackError || '无法解析额度响应'
    }
  }
  const pools = Array.isArray(raw.pools) ? raw.pools : []
  const pool5h = pools.find((p) => p.poolType === 1 || /current/i.test(String(p.label ?? '')))
  const pool7d = pools.find((p) => p.poolType === 2 || /weekly/i.test(String(p.label ?? '')))
  return {
    ok: true,
    account: typeof raw.account === 'string' && raw.account.trim() ? raw.account.trim() : account,
    fetchedAtMs: nowMs,
    egressId: typeof raw.egressId === 'string' ? raw.egressId : null,
    exitIp: typeof raw.exitIp === 'string' ? raw.exitIp : null,
    tierName: typeof raw.tierName === 'string' ? raw.tierName : null,
    status: typeof raw.reading?.status === 'string' ? raw.reading.status : null,
    fiveHour: buildWindow(raw.reading?.windows?.five_hour, pool5h),
    sevenDay: buildWindow(raw.reading?.windows?.seven_day, pool7d),
    error: null
  }
}

export function normalizeCloudActivity(
  account: string,
  rawSessions: RawSessionsOutput | null,
  sessionsFallbackErr: string | null,
  rawDevices: RawDevicesOutput | null,
  devicesFallbackErr: string | null,
  nowMs: number
): CloudActivitySnapshot {
  const sessionsOk = Boolean(rawSessions && rawSessions.ok !== false && toFiniteNumber(rawSessions.totalCount) !== null)
  const totalCountRaw = sessionsOk ? toFiniteNumber(rawSessions?.totalCount) : null
  const agentCountRaw = sessionsOk ? toFiniteNumber(rawSessions?.agentCount) : null
  const chatCountRaw = sessionsOk ? toFiniteNumber(rawSessions?.chatCount) : null
  const activeCountRaw = sessionsOk ? toFiniteNumber(rawSessions?.activeCount) : null
  const recentCountRaw = sessionsOk ? toFiniteNumber(rawSessions?.recentActiveCount) : null
  const sessionsError = sessionsOk
    ? null
    : toOptionalString(rawSessions?.error) || sessionsFallbackErr || '无法获取云端会话摘要'

  const devicesOk = Boolean(rawDevices && rawDevices.ok !== false && Array.isArray(rawDevices.devices))
  const devices: CloudDeviceInfo[] = []
  if (devicesOk && Array.isArray(rawDevices?.devices)) {
    for (const item of rawDevices.devices) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const host = toOptionalString(rec.host)
      if (!host) continue
      const updatedRaw = toFiniteNumber(rec.updatedAtMs)
      const toolRaw = toFiniteNumber(rec.toolDeclCount)
      devices.push({
        host: host.slice(0, 48),
        updatedAtMs: updatedRaw !== null && updatedRaw > 0 ? Math.trunc(updatedRaw) : 0,
        toolDeclCount: toolRaw !== null && toolRaw >= 0 ? Math.trunc(toolRaw) : 0
      })
    }
  }
  const deviceCountRaw = devicesOk ? toFiniteNumber(rawDevices?.deviceCount) : null
  const deviceCount = devicesOk
    ? deviceCountRaw !== null && deviceCountRaw >= 0
      ? Math.trunc(deviceCountRaw)
      : devices.length
    : null
  const devicesError = devicesOk
    ? null
    : toOptionalString(rawDevices?.error) || devicesFallbackErr || '无法获取已注册设备'

  return {
    account,
    fetchedAtMs: nowMs,
    sessionsOk,
    totalCount: totalCountRaw !== null && totalCountRaw >= 0 ? Math.trunc(totalCountRaw) : null,
    agentCount: agentCountRaw !== null && agentCountRaw >= 0 ? Math.trunc(agentCountRaw) : null,
    chatCount: chatCountRaw !== null && chatCountRaw >= 0 ? Math.trunc(chatCountRaw) : null,
    truncated: Boolean(sessionsOk && rawSessions?.truncated),
    activeCount: activeCountRaw !== null && activeCountRaw >= 0 ? Math.trunc(activeCountRaw) : null,
    activeCheckMethod: sessionsOk ? toOptionalString(rawSessions?.activeCheckMethod) : null,
    recentActiveCount: recentCountRaw !== null && recentCountRaw >= 0 ? Math.trunc(recentCountRaw) : null,
    sessionsError,
    devicesOk,
    deviceCount,
    devices,
    devicesError
  }
}

export function formatShortPercent(usedPercent: number): string {
  if (!Number.isFinite(usedPercent)) return '—'
  if (usedPercent > 0 && usedPercent < 1) return `${usedPercent.toFixed(1)}%`
  return `${Math.round(usedPercent)}%`
}

export function buildStatusBarItem(state: QuotaState): {
  id: string
  text: string
  tone: 'neutral' | 'warning' | 'danger'
  tooltip: string
} {
  const account = state.selectedAccount
  const snap = state.snapshot
  if (!account) {
    return {
      id: 'quota',
      text: 'Janus 无账号',
      tone: 'warning',
      tooltip: ''
    }
  }

  if (!snap || !snap.ok) {
    return {
      id: 'quota',
      text: state.refreshing ? 'Janus 查询中…' : 'Janus 待更新',
      tone: state.refreshing ? 'neutral' : 'warning',
      tooltip: ''
    }
  }

  const h5 = snap.fiveHour
  const wk = snap.sevenDay
  const maxUsed = Math.max(h5?.usedPercent ?? 0, wk?.usedPercent ?? 0)
  const tone: 'neutral' | 'warning' | 'danger' =
    maxUsed >= 100 || snap.status === 'rejected'
      ? 'danger'
      : maxUsed >= 85
        ? 'warning'
        : 'neutral'

  return {
    id: 'quota',
    text: `Janus  5h ${h5 ? formatShortPercent(h5.usedPercent) : '—'} · 周 ${wk ? formatShortPercent(wk.usedPercent) : '—'}`,
    tone,
    tooltip: ''
  }
}

function readPersistedPool(raw: unknown): PoolStatusSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Partial<PoolStatusSnapshot>
  if (rec.mode !== 'single' && rec.mode !== 'pool') return null
  const accountsByEmail: Record<string, AccountPoolInfo> = {}
  if (rec.accountsByEmail && typeof rec.accountsByEmail === 'object') {
    for (const [k, v] of Object.entries(rec.accountsByEmail)) {
      if (v && typeof v === 'object' && typeof (v as AccountPoolInfo).account === 'string') {
        accountsByEmail[k] = {
          ...(v as AccountPoolInfo),
          ineligibleReasons: Array.isArray((v as AccountPoolInfo).ineligibleReasons)
            ? [...(v as AccountPoolInfo).ineligibleReasons]
            : []
        }
      }
    }
  }
  return {
    mode: rec.mode,
    defaultMaxConcurrent:
      typeof rec.defaultMaxConcurrent === 'number' && rec.defaultMaxConcurrent >= 1
        ? rec.defaultMaxConcurrent
        : DEFAULT_MAX_CONCURRENT,
    totalActiveLeases: typeof rec.totalActiveLeases === 'number' ? rec.totalActiveLeases : 0,
    totalCapacity: typeof rec.totalCapacity === 'number' ? rec.totalCapacity : 0,
    enabledCount: typeof rec.enabledCount === 'number' ? rec.enabledCount : 0,
    eligibleCount: typeof rec.eligibleCount === 'number' ? rec.eligibleCount : 0,
    fetchedAtMs: typeof rec.fetchedAtMs === 'number' ? rec.fetchedAtMs : 0,
    warnings: Array.isArray(rec.warnings) ? rec.warnings.filter((w): w is string => typeof w === 'string') : [],
    accountsByEmail
  }
}

function readPersistedCloudActivity(raw: unknown): CloudActivitySnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Partial<CloudActivitySnapshot>
  if (typeof rec.account !== 'string' || typeof rec.fetchedAtMs !== 'number') return null
  const devices: CloudDeviceInfo[] = Array.isArray(rec.devices)
    ? rec.devices
        .filter((d): d is CloudDeviceInfo => Boolean(d && typeof d === 'object' && typeof d.host === 'string'))
        .map((d) => ({
          host: d.host,
          updatedAtMs: typeof d.updatedAtMs === 'number' ? d.updatedAtMs : 0,
          toolDeclCount: typeof d.toolDeclCount === 'number' ? d.toolDeclCount : 0
        }))
    : []
  return {
    account: rec.account,
    fetchedAtMs: rec.fetchedAtMs,
    sessionsOk: Boolean(rec.sessionsOk),
    totalCount: typeof rec.totalCount === 'number' ? rec.totalCount : null,
    agentCount: typeof rec.agentCount === 'number' ? rec.agentCount : null,
    chatCount: typeof rec.chatCount === 'number' ? rec.chatCount : null,
    truncated: Boolean(rec.truncated),
    activeCount: typeof rec.activeCount === 'number' ? rec.activeCount : null,
    activeCheckMethod: typeof rec.activeCheckMethod === 'string' ? rec.activeCheckMethod : null,
    recentActiveCount: typeof rec.recentActiveCount === 'number' ? rec.recentActiveCount : null,
    sessionsError: typeof rec.sessionsError === 'string' ? rec.sessionsError : null,
    devicesOk: Boolean(rec.devicesOk),
    deviceCount: typeof rec.deviceCount === 'number' ? rec.deviceCount : null,
    devices,
    devicesError: typeof rec.devicesError === 'string' ? rec.devicesError : null
  }
}

function readPersisted(raw: unknown): PersistedQuotaData {
  if (!raw || typeof raw !== 'object') {
    return { selectedAccount: null, cacheByAccount: {}, cloudCacheByAccount: {}, pool: null }
  }
  const rec = raw as Record<string, unknown>
  const selectedAccount =
    typeof rec.selectedAccount === 'string' && rec.selectedAccount.trim()
      ? rec.selectedAccount.trim()
      : null
  const cacheByAccount: Record<string, AccountQuotaSnapshot> = {}
  if (rec.cacheByAccount && typeof rec.cacheByAccount === 'object') {
    for (const [key, value] of Object.entries(rec.cacheByAccount as Record<string, unknown>)) {
      if (value && typeof value === 'object') {
        const snap = value as AccountQuotaSnapshot
        if (typeof snap.account === 'string' && typeof snap.fetchedAtMs === 'number') {
          cacheByAccount[key] = snap
        }
      }
    }
  }
  const cloudCacheByAccount: Record<string, CloudActivitySnapshot> = {}
  if (rec.cloudCacheByAccount && typeof rec.cloudCacheByAccount === 'object') {
    for (const [key, value] of Object.entries(rec.cloudCacheByAccount as Record<string, unknown>)) {
      const parsed = readPersistedCloudActivity(value)
      if (parsed) {
        cloudCacheByAccount[key] = parsed
      }
    }
  }
  const pool = readPersistedPool(rec.pool)
  return { selectedAccount, cacheByAccount, cloudCacheByAccount, pool }
}

function pickSelectedAccount(
  accounts: GemAccountInfo[],
  previousSelected: string | null
): { selected: string | null; active: string | null } {
  const activeEntry = accounts.find((a) => a.active) ?? null
  if (activeEntry) {
    return { selected: activeEntry.account, active: activeEntry.account }
  }
  if (previousSelected && accounts.some((a) => a.account === previousSelected)) {
    return { selected: previousSelected, active: null }
  }
  return { selected: accounts[0]?.account ?? null, active: null }
}

function clonePool(pool: PoolStatusSnapshot | null): PoolStatusSnapshot | null {
  if (!pool) return null
  const accountsByEmail: Record<string, AccountPoolInfo> = {}
  for (const [k, v] of Object.entries(pool.accountsByEmail)) {
    accountsByEmail[k] = {
      ...v,
      ineligibleReasons: [...v.ineligibleReasons]
    }
  }
  return {
    ...pool,
    warnings: [...pool.warnings],
    accountsByEmail
  }
}

function cloneCloudActivity(cloud: CloudActivitySnapshot | null): CloudActivitySnapshot | null {
  if (!cloud) return null
  return {
    ...cloud,
    devices: cloud.devices.map((d) => ({ ...d }))
  }
}

function cloneState(state: QuotaState): QuotaState {
  const cloudCacheByAccount: Record<string, CloudActivitySnapshot> = {}
  for (const [k, v] of Object.entries(state.cloudCacheByAccount)) {
    cloudCacheByAccount[k] = {
      ...v,
      devices: v.devices.map((d) => ({ ...d }))
    }
  }
  return {
    ...state,
    accounts: state.accounts.map((a) => ({ ...a })),
    cacheByAccount: { ...state.cacheByAccount },
    snapshot: state.snapshot ? { ...state.snapshot } : null,
    cloudActivity: cloneCloudActivity(state.cloudActivity),
    cloudCacheByAccount,
    pool: clonePool(state.pool)
  }
}

export function createQuotaController(orca: OrcaWorkerApi, deps: WorkerDeps = {}) {
  const runCli = deps.runCli ?? defaultRunCli
  const now = deps.now ?? (() => Date.now())
  const schedulePolling = deps.schedulePolling ?? true

  let disposed = false
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let initialized = false
  let initPromise: Promise<void> | null = null
  let requestSeq = 0
  let inflightQuotaAccount: string | null = null
  let inflightQuotaPromise: Promise<void> | null = null
  let statusQueue: Promise<void> = Promise.resolve()

  const state: QuotaState = {
    selectedAccount: null,
    activeAccount: null,
    accounts: [],
    snapshot: null,
    cacheByAccount: {},
    cloudActivity: null,
    cloudCacheByAccount: {},
    pool: null,
    refreshing: false,
    switchingTo: null,
    pollIntervalMinutes: DEFAULT_POLL_MINUTES,
    lastError: null
  }

  async function readConfig(): Promise<{
    pollIntervalMinutes: number
    gemCliPath: string
    hachimiRoot: string | null
  }> {
    let rawSettings: Record<string, unknown> = {}
    try {
      rawSettings = (await orca.settings.get()) ?? {}
    } catch {
      rawSettings = {}
    }
    const pollIntervalMinutes = clampPollMinutes(rawSettings.pollIntervalMinutes)
    const cliSetting = typeof rawSettings.gemCliPath === 'string' ? rawSettings.gemCliPath.trim() : ''
    const rootSetting = typeof rawSettings.hachimiRoot === 'string' ? rawSettings.hachimiRoot.trim() : ''
    return {
      pollIntervalMinutes,
      gemCliPath: resolveGemCliPath(cliSetting),
      hachimiRoot: rootSetting ? expandHome(rootSetting) : null
    }
  }

  async function persist(): Promise<void> {
    if (disposed) return
    try {
      const payload: PersistedQuotaData = {
        selectedAccount: state.selectedAccount,
        cacheByAccount: state.cacheByAccount,
        cloudCacheByAccount: state.cloudCacheByAccount,
        pool: state.pool
      }
      await orca.storage.set(STORAGE_STATE_KEY, payload)
    } catch {
      // Storage write failure must not break quota polling.
    }
  }

  function pushStatusBar(): Promise<void> {
    statusQueue = statusQueue
      .then(async () => {
        if (disposed) return
        try {
          await orca.host.call('statusBar.update', buildStatusBarItem(state))
        } catch {
          // Ignore when running under a minimal mock/headless host without status bar support.
        }
      })
      .catch(() => {})
    return statusQueue
  }

  function emitState(): void {
    if (disposed) return
    const snapshot = cloneState(state)
    try {
      orca.panels.post('quota.updated', snapshot)
    } catch {
      // No open panels or worker disposing.
    }
    void pushStatusBar()
  }

  function rescheduleTimer(): void {
    if (!schedulePolling || disposed) return
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    const intervalMs = state.pollIntervalMinutes * 60_000
    pollTimer = setInterval(() => {
      if (disposed || state.switchingTo) return
      void refreshSelected()
    }, intervalMs)
    if (typeof (pollTimer as { unref?: () => void }).unref === 'function') {
      ;(pollTimer as { unref: () => void }).unref()
    }
  }

  async function loadAccountsFromCli(cfg: {
    gemCliPath: string
    hachimiRoot: string | null
  }): Promise<{ ok: boolean; accounts: GemAccountInfo[]; error: string | null }> {
    const res = await runCli(['auth', 'list'], {
      timeoutMs: 12_000,
      gemCliPath: cfg.gemCliPath,
      hachimiRoot: cfg.hachimiRoot
    })
    if (res.code !== 0) {
      return {
        ok: false,
        accounts: [],
        error: res.stderr.trim() || res.stdout.trim() || `auth list exited with code ${res.code}`
      }
    }
    const parsed = parseJsonSafe<unknown>(res.stdout)
    if (!Array.isArray(parsed)) {
      return { ok: false, accounts: [], error: '无法解析账号列表输出' }
    }
    return { ok: true, accounts: normalizeAccounts(parsed), error: null }
  }

  /**
   * Purely local scan of pool mode, leases, cooldowns, and independent egress health.
   * NEVER triggers any network request.
   */
  async function loadPoolStatusFromCli(cfg: {
    gemCliPath: string
    hachimiRoot: string | null
  }): Promise<PoolStatusSnapshot | null> {
    try {
      const res = await runCli(['pool', 'status', '--json'], {
        timeoutMs: 8_000,
        gemCliPath: cfg.gemCliPath,
        hachimiRoot: cfg.hachimiRoot
      })
      if (res.code !== 0) return null
      const parsed = parseJsonSafe<unknown>(res.stdout)
      return normalizePoolStatus(parsed, now())
    } catch {
      return null
    }
  }

  async function reloadAccountsOnly(): Promise<QuotaState> {
    await ensureInitialized()
    const cfg = await readConfig()
    state.pollIntervalMinutes = cfg.pollIntervalMinutes
    const [loaded, pool] = await Promise.all([
      loadAccountsFromCli(cfg),
      loadPoolStatusFromCli(cfg)
    ])
    if (pool) {
      state.pool = pool
    }
    if (!loaded.ok) {
      state.lastError = loaded.error
      emitState()
      return cloneState(state)
    }
    const previousSelected = state.selectedAccount
    state.accounts = loaded.accounts
    const { selected, active } = pickSelectedAccount(loaded.accounts, previousSelected)
    state.selectedAccount = selected
    state.activeAccount = active
    state.snapshot = selected ? state.cacheByAccount[selected] ?? null : null
    state.cloudActivity = selected ? state.cloudCacheByAccount[selected] ?? null : null
    state.lastError = null
    await persist()
    emitState()
    return cloneState(state)
  }

  async function fetchCloudActivityForSelected(
    targetAccount: string,
    cfg: { gemCliPath: string; hachimiRoot: string | null }
  ): Promise<CloudActivitySnapshot> {
    const [sessSettled, devSettled] = await Promise.allSettled([
      runCli(['sessions', '--account', targetAccount, '--limit', '5', '--max-pages', '10', '--json'], {
        timeoutMs: 25_000,
        gemCliPath: cfg.gemCliPath,
        hachimiRoot: cfg.hachimiRoot
      }),
      runCli(['devices', '--account', targetAccount, '--json'], {
        timeoutMs: 15_000,
        gemCliPath: cfg.gemCliPath,
        hachimiRoot: cfg.hachimiRoot
      })
    ])

    let rawSessions: RawSessionsOutput | null = null
    let sessErr: string | null = null
    if (sessSettled.status === 'fulfilled') {
      const r = sessSettled.value
      rawSessions = parseJsonSafe<RawSessionsOutput>(r.stdout)
      if (!rawSessions || r.code !== 0) {
        sessErr = r.stderr.trim() || (r.code !== 0 ? `sessions exited with code ${r.code}` : '无法解析云端会话输出')
      }
    } else {
      sessErr = sessSettled.reason instanceof Error ? sessSettled.reason.message : String(sessSettled.reason)
    }

    let rawDevices: RawDevicesOutput | null = null
    let devErr: string | null = null
    if (devSettled.status === 'fulfilled') {
      const r = devSettled.value
      rawDevices = parseJsonSafe<RawDevicesOutput>(r.stdout)
      if (!rawDevices || r.code !== 0) {
        devErr = r.stderr.trim() || (r.code !== 0 ? `devices exited with code ${r.code}` : '无法解析设备列表输出')
      }
    } else {
      devErr = devSettled.reason instanceof Error ? devSettled.reason.message : String(devSettled.reason)
    }

    return normalizeCloudActivity(targetAccount, rawSessions, sessErr, rawDevices, devErr, now())
  }

  async function fetchQuotaForSelected(targetAccount: string, seq: number): Promise<void> {
    const cfg = await readConfig()
    const [quotaSettled, cloudSettled] = await Promise.allSettled([
      runCli(['quota', '--account', targetAccount, '--json'], {
        timeoutMs: 45_000,
        gemCliPath: cfg.gemCliPath,
        hachimiRoot: cfg.hachimiRoot
      }),
      fetchCloudActivityForSelected(targetAccount, cfg)
    ])
    // Discard stale responses if the user switched accounts or started a newer poll.
    if (disposed || seq !== requestSeq || state.selectedAccount !== targetAccount) {
      return
    }

    const res: CliRunnerResult =
      quotaSettled.status === 'fulfilled'
        ? quotaSettled.value
        : {
            code: 1,
            stdout: '',
            stderr: quotaSettled.reason instanceof Error ? quotaSettled.reason.message : String(quotaSettled.reason)
          }
    const parsed = parseJsonSafe<RawQuotaOutput>(res.stdout)
    const fallbackErr =
      res.stderr.trim() || (res.code !== 0 ? `quota exited with code ${res.code}` : null)
    const snapshot = normalizeQuotaOutput(targetAccount, parsed, fallbackErr, now())
    if (snapshot.ok) {
      state.cacheByAccount[targetAccount] = snapshot
      state.snapshot = snapshot
      state.lastError = null
    } else {
      // Preserve last good snapshot for readability while surfacing the fresh error.
      state.lastError = snapshot.error
      if (!state.snapshot || state.snapshot.account !== targetAccount) {
        state.snapshot = snapshot
      }
    }

    // Cloud sessions/devices degrade completely independently and NEVER break quota display.
    if (cloudSettled.status === 'fulfilled') {
      const cloud = cloudSettled.value
      const prevCloud = state.cloudCacheByAccount[targetAccount] ?? null
      const merged: CloudActivitySnapshot = {
        ...cloud,
        ...( !cloud.sessionsOk && prevCloud?.sessionsOk
          ? {
              sessionsOk: true,
              totalCount: prevCloud.totalCount,
              agentCount: prevCloud.agentCount,
              chatCount: prevCloud.chatCount,
              truncated: prevCloud.truncated,
              activeCount: prevCloud.activeCount,
              activeCheckMethod: prevCloud.activeCheckMethod,
              recentActiveCount: prevCloud.recentActiveCount,
              sessionsError: cloud.sessionsError
            }
          : {}),
        ...( !cloud.devicesOk && prevCloud?.devicesOk
          ? {
              devicesOk: true,
              deviceCount: prevCloud.deviceCount,
              devices: prevCloud.devices,
              devicesError: cloud.devicesError
            }
          : {})
      }
      state.cloudCacheByAccount[targetAccount] = merged
      state.cloudActivity = merged
    }
    await persist()
  }

  async function refreshSelected(options: { reloadAccounts?: boolean } = {}): Promise<QuotaState> {
    await ensureInitialized()
    const cfg = await readConfig()
    if (cfg.pollIntervalMinutes !== state.pollIntervalMinutes) {
      state.pollIntervalMinutes = cfg.pollIntervalMinutes
      rescheduleTimer()
    }

    if (options.reloadAccounts !== false) {
      const [loaded, pool] = await Promise.all([
        loadAccountsFromCli(cfg),
        loadPoolStatusFromCli(cfg)
      ])
      if (pool) {
        state.pool = pool
      }
      if (loaded.ok) {
        state.accounts = loaded.accounts
        const { selected, active } = pickSelectedAccount(loaded.accounts, state.selectedAccount)
        const changed = selected !== state.selectedAccount
        state.selectedAccount = selected
        state.activeAccount = active
        if (changed) {
          state.snapshot = selected ? state.cacheByAccount[selected] ?? null : null
          state.cloudActivity = selected ? state.cloudCacheByAccount[selected] ?? null : null
        }
      } else {
        state.lastError = loaded.error
      }
    } else {
      const pool = await loadPoolStatusFromCli(cfg)
      if (pool) {
        state.pool = pool
      }
    }

    const targetAccount = state.selectedAccount
    if (!targetAccount) {
      state.snapshot = null
      state.cloudActivity = null
      state.refreshing = false
      await persist()
      emitState()
      return cloneState(state)
    }

    if (inflightQuotaPromise && inflightQuotaAccount === targetAccount) {
      await inflightQuotaPromise
      return cloneState(state)
    }

    const seq = ++requestSeq
    inflightQuotaAccount = targetAccount
    state.refreshing = true
    emitState()

    const job = fetchQuotaForSelected(targetAccount, seq).finally(() => {
      if (seq === requestSeq) {
        state.refreshing = false
        inflightQuotaAccount = null
        inflightQuotaPromise = null
        emitState()
      }
    })
    inflightQuotaPromise = job
    await job
    return cloneState(state)
  }

  async function selectAccount(accountInput: string): Promise<QuotaState> {
    await ensureInitialized()
    const target = String(accountInput || '').trim()
    if (!target) {
      state.lastError = '账号不能为空'
      emitState()
      return cloneState(state)
    }
    if (!state.accounts.some((a) => a.account === target)) {
      await reloadAccountsOnly()
      if (!state.accounts.some((a) => a.account === target)) {
        state.lastError = `未找到账号：${target}`
        emitState()
        return cloneState(state)
      }
    }

    const cfg = await readConfig()
    state.switchingTo = target
    state.lastError = null
    emitState()

    const useRes = await runCli(['auth', 'use', target], {
      timeoutMs: 12_000,
      gemCliPath: cfg.gemCliPath,
      hachimiRoot: cfg.hachimiRoot
    })
    if (useRes.code !== 0) {
      state.switchingTo = null
      state.lastError = useRes.stderr.trim() || useRes.stdout.trim() || `切换账号失败（${useRes.code}）`
      emitState()
      return cloneState(state)
    }

    // Invalidate any previous account's in-flight poll so it cannot overwrite the newly selected account.
    requestSeq += 1
    inflightQuotaAccount = null
    inflightQuotaPromise = null

    state.accounts = state.accounts.map((a) => ({
      ...a,
      active: a.account === target
    }))
    state.activeAccount = target
    state.selectedAccount = target
    state.switchingTo = null
    state.snapshot = state.cacheByAccount[target] ?? null
    state.cloudActivity = state.cloudCacheByAccount[target] ?? null
    state.lastError = null
    await persist()
    emitState()

    return refreshSelected({ reloadAccounts: false })
  }

  function ensureInitialized(): Promise<void> {
    if (initialized) return Promise.resolve()
    if (initPromise) return initPromise
    initPromise = (async () => {
      try {
        const stored = readPersisted(await orca.storage.get(STORAGE_STATE_KEY))
        state.selectedAccount = stored.selectedAccount
        state.cacheByAccount = stored.cacheByAccount
        state.cloudCacheByAccount = stored.cloudCacheByAccount
        state.pool = stored.pool
        state.snapshot = stored.selectedAccount
          ? stored.cacheByAccount[stored.selectedAccount] ?? null
          : null
        state.cloudActivity = stored.selectedAccount
          ? stored.cloudCacheByAccount[stored.selectedAccount] ?? null
          : null
      } catch {
        // Ignore storage read failure on first run.
      }
      const cfg = await readConfig()
      state.pollIntervalMinutes = cfg.pollIntervalMinutes
      initialized = true
    })()
    return initPromise
  }

  async function start(): Promise<void> {
    await ensureInitialized()
    rescheduleTimer()
    await refreshSelected({ reloadAccounts: true })
  }

  async function getState(): Promise<QuotaState> {
    await ensureInitialized()
    return cloneState(state)
  }

  function dispose(): void {
    disposed = true
    requestSeq += 1
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  return {
    start,
    getState,
    refreshSelected,
    reloadAccountsOnly,
    selectAccount,
    onSettingsChanged: async () => {
      const cfg = await readConfig()
      const changedInterval = cfg.pollIntervalMinutes !== state.pollIntervalMinutes
      state.pollIntervalMinutes = cfg.pollIntervalMinutes
      if (changedInterval) rescheduleTimer()
      emitState()
    },
    dispose
  }
}

let activeController: ReturnType<typeof createQuotaController> | null = null

export default function activate(orca: OrcaWorkerApi): void {
  activeController?.dispose()
  const controller = createQuotaController(orca)
  activeController = controller

  orca.panels.handle('quota.getState', () => controller.getState())
  orca.panels.handle('quota.refresh', () => controller.refreshSelected({ reloadAccounts: true }))
  orca.panels.handle('account.reload', () => controller.reloadAccountsOnly())
  orca.panels.handle('account.select', ({ account }) => controller.selectAccount(account))

  orca.commands.register('refresh-usage', async () => {
    await controller.refreshSelected({ reloadAccounts: true })
  })

  orca.settings.onDidChange(() => {
    void controller.onSettingsChanged()
  })

  void controller.start()
}

export function deactivate(): void {
  activeController?.dispose()
  activeController = null
}
