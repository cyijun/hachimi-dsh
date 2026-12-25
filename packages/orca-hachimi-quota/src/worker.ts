// Orca plugin worker for Gemini Janus (hachimi-dsh) quota monitoring, pure-local concurrency pool,
// single/multi-account switching, and panel-initiated S256 PKCE login.
// Invariant: background polling and manual refresh ONLY query the single currently inspected account.
// Local concurrency & pool status (`gem pool status --json`) is purely local disk scanning with ZERO network requests.
import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AccountPoolInfo,
  AccountQuotaFetchStatus,
  AccountQuotaSnapshot,
  AccountQuotaSummary,
  CloudActivitySnapshot,
  CloudDeviceInfo,
  ConfiguredEgressInfo,
  CordisHardcodeWarning,
  GemAccountInfo,
  LoginFlowState,
  LoginFlowStatus,
  PoolMode,
  PoolStatusSnapshot,
  QuotaState,
  QuotaWindow,
  SharedEgressGroup
} from './protocol'

const STORAGE_STATE_KEY = 'hachimiQuotaState'
const DEFAULT_POLL_MINUTES = 5
const MIN_POLL_MINUTES = 1
const MAX_POLL_MINUTES = 60
const DEFAULT_MAX_CONCURRENT = 14
const DEFAULT_LOGIN_TIMEOUT_MS = 180_000
const MAX_POOL_QUOTA_CONCURRENCY = 2

const VALID_EMAIL_RE = /^[^\s@\/\\\x00-\x1f\x7f]+@[^\s@\/\\\x00-\x1f\x7f]+\.[^\s@\/\\\x00-\x1f\x7f]+$/
const VALID_EGRESS_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/

interface PersistedQuotaData {
  selectedAccount: string | null
  accounts?: GemAccountInfo[]
  selectionMode?: PoolMode
  enabledAccounts?: string[]
  configuredEgresses?: ConfiguredEgressInfo[]
  cordisHardcodeWarning?: CordisHardcodeWarning | null
  loginFlow?: LoginFlowState | null
  quotaByAccount?: Record<string, AccountQuotaSummary>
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

interface RawConfiguredEgressOutput {
  egressId?: unknown
  type?: unknown
  host?: unknown
  port?: unknown
  expectedIp?: unknown
  label?: unknown
  country?: unknown
  region?: unknown
  tz?: unknown
  isDefault?: unknown
}

interface RawPoolStatusOutput {
  mode?: unknown
  defaultMaxConcurrent?: unknown
  requireIndependentEgress?: unknown
  enabledAccounts?: unknown
  configuredEgresses?: unknown
  sharedEgressGroups?: unknown
  sharedEgressNotice?: unknown
  totalActiveLeases?: unknown
  totalCapacity?: unknown
  enabledCount?: unknown
  eligibleCount?: unknown
  warnings?: unknown
  accounts?: unknown
}

interface RawPoolMutationOutput {
  ok?: unknown
  error?: unknown
  warnings?: unknown
  conflicts?: Array<{ accounts?: unknown; reason?: unknown; detail?: unknown }>
  status?: RawPoolStatusOutput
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

export interface LoginChildHandle {
  onStdout(cb: (chunk: string) => void): void
  onStderr(cb: (chunk: string) => void): void
  onExit(cb: (code: number | null, signal: string | null) => void): void
  onError(cb: (err: Error) => void): void
  writeStdin(text: string): void
  endStdin(): void
  kill(signal?: NodeJS.Signals): void
}

export type LoginSpawner = (
  args: string[],
  options: { hachimiRoot: string | null; gemCliPath: string }
) => LoginChildHandle

export interface WorkerDeps {
  runCli?: CliRunner
  spawnLogin?: LoginSpawner
  now?: () => number
  schedulePolling?: boolean
  loginTimeoutMs?: number
  /** Optional override for read-only cordis.patch.yml detection (null disables filesystem read). */
  cordisPatchPath?: string | null
}

function createIdleLoginFlow(): LoginFlowState {
  return {
    status: 'idle',
    account: null,
    egressId: null,
    noBrowser: false,
    authUrl: null,
    startedAtMs: null,
    error: null
  }
}

export function sanitizeText(raw: string): string {
  return String(raw || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+\b/g, '[REDACTED_TOKEN]')
    .replace(/\b1\/\/[A-Za-z0-9._-]+\b/g, '[REDACTED_REFRESH]')
    .replace(
      /(["']?(?:access_token|refresh_token|client_secret|password|proxy_pass|auth)["']?\s*[:=]\s*["']?)([^"'\s,}]+)/gi,
      '$1[REDACTED]'
    )
    .trim()
}

export function validateEmailInput(raw: string): string | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed || trimmed.length > 254 || !VALID_EMAIL_RE.test(trimmed)) return null
  return trimmed
}

export function validateEgressIdInput(raw: string): string | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed || !VALID_EGRESS_ID_RE.test(trimmed)) return null
  return trimmed
}

export function validateCallbackInput(raw: string): string | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) return null
  return trimmed
}

/**
 * Purely read-only inspection of `~/.dsh/profiles/acp/cordis.patch.yml` to detect whether
 * `dsh-hachimi-acp` hardcodes `account` or `egressId` (which would override panel switching).
 * Never modifies the file and never surfaces any account/credential value.
 */
export function detectCordisHardcodeWarning(cordisPath?: string | null): CordisHardcodeWarning | null {
  if (cordisPath === null) return null
  const targetPath = cordisPath || join(homedir(), '.dsh', 'profiles', 'acp', 'cordis.patch.yml')
  if (!existsSync(targetPath)) return null

  let content: string
  try {
    content = readFileSync(targetPath, 'utf8')
  } catch {
    return null
  }

  const lines = content.split(/\r?\n/)
  let inTargetPlugin = false
  let targetItemIndent = -1
  let inConfigBlock = false
  let configIndent = -1
  const foundFields = new Set<string>()

  const stripInlineComment = (val: string): string => {
    let out = ''
    let inSingle = false
    let inDouble = false
    for (let i = 0; i < val.length; i++) {
      const ch = val[i]
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble
      } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(val[i - 1]))) {
        break
      }
      out += ch
    }
    return out.trim()
  }

  const isNonEmptyYamlScalar = (rawVal: string): boolean => {
    const cleaned = stripInlineComment(rawVal)
    if (!cleaned || cleaned === '~' || cleaned.toLowerCase() === 'null') return false
    const unquoted =
      (cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))
        ? cleaned.slice(1, -1).trim()
        : cleaned
    return unquoted.length > 0
  }

  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue
    const indentMatch = rawLine.match(/^(\s*)/)
    const indent = indentMatch ? indentMatch[1].length : 0
    const trimmed = rawLine.trim()

    // Check for entry of `- id: dsh-hachimi-acp` or `id: dsh-hachimi-acp`
    const idMatch = trimmed.match(/^(?:-\s+)?id:\s*(.+)$/)
    if (idMatch) {
      const idVal = stripInlineComment(idMatch[1]).replace(/^['"]|['"]$/g, '')
      if (idVal === 'dsh-hachimi-acp') {
        inTargetPlugin = true
        targetItemIndent = indent
        inConfigBlock = false
        configIndent = -1
        continue
      }
      if (inTargetPlugin && indent <= targetItemIndent) {
        inTargetPlugin = false
        inConfigBlock = false
      }
    }

    if (!inTargetPlugin) continue

    // Left the target plugin item if indentation drops back to/above item indent (or starts sibling list item)
    if (indent < targetItemIndent || (indent === targetItemIndent && trimmed.startsWith('-'))) {
      inTargetPlugin = false
      inConfigBlock = false
      continue
    }

    if (inConfigBlock && indent <= configIndent) {
      inConfigBlock = false
    }

    if (!inConfigBlock && /^config:\s*(?:#.*)?$/.test(trimmed)) {
      inConfigBlock = true
      configIndent = indent
      continue
    }

    if (inConfigBlock && indent > configIndent) {
      const fieldMatch = trimmed.match(/^(account|egressId):\s*(.+)$/)
      if (fieldMatch && isNonEmptyYamlScalar(fieldMatch[2])) {
        foundFields.add(fieldMatch[1])
      }
    }
  }

  if (foundFields.size === 0) return null
  const fields = [...foundFields]
  return {
    filePath: '~/.dsh/profiles/acp/cordis.patch.yml',
    fields,
    message: `检测到 ~/.dsh/profiles/acp/cordis.patch.yml 的 dsh-hachimi-acp 硬编码了 ${fields.join(' / ')}，建议注释掉以免覆盖面板切换。`
  }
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

export function defaultSpawnLogin(
  args: string[],
  options: { hachimiRoot: string | null; gemCliPath: string }
): LoginChildHandle {
  const nodeBin = resolveNodeBinary()
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (options.hachimiRoot) {
    env.HACHIMI_ROOT = options.hachimiRoot
  }
  const child = spawn(nodeBin, [options.gemCliPath, ...args], {
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  return {
    onStdout(cb) {
      child.stdout?.on('data', (buf: Buffer) => cb(buf.toString('utf8')))
    },
    onStderr(cb) {
      child.stderr?.on('data', (buf: Buffer) => cb(buf.toString('utf8')))
    },
    onExit(cb) {
      child.on('close', (code, signal) => cb(code, signal))
    },
    onError(cb) {
      child.on('error', (err) => cb(err))
    },
    writeStdin(text) {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(text, 'utf8')
      }
    },
    endStdin() {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end()
      }
    },
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      try {
        if (!child.killed) child.kill(signal)
      } catch {
        // Ignore already-exited process.
      }
    }
  }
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

export function normalizeConfiguredEgresses(raw: unknown): ConfiguredEgressInfo[] {
  if (!Array.isArray(raw)) return []
  const list: ConfiguredEgressInfo[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const e = item as RawConfiguredEgressOutput
    const egressId = toOptionalString(e.egressId)
    const host = toOptionalString(e.host)
    const expectedIp = toOptionalString(e.expectedIp)
    const port = toFiniteNumber(e.port)
    if (!egressId || !host || !expectedIp || port === null || port <= 0) continue
    const country = toOptionalString(e.country) ?? 'UN'
    const label = toOptionalString(e.label) ?? egressId
    const region = toOptionalString(e.region) ?? (country !== 'UN' ? country : label)
    list.push({
      egressId,
      type: e.type === 'http-connect' ? 'http-connect' : 'socks5',
      host,
      port: Math.trunc(port),
      expectedIp,
      label,
      country,
      region,
      tz: toOptionalString(e.tz) ?? 'UTC',
      isDefault: Boolean(e.isDefault)
    })
  }
  return list
}

function normalizeSharedEgressGroups(raw: unknown): SharedEgressGroup[] {
  if (!Array.isArray(raw)) return []
  const out: SharedEgressGroup[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const reason = rec.reason
    if (reason !== 'shared_egress_id' && reason !== 'shared_endpoint' && reason !== 'shared_expected_ip') continue
    const key = toOptionalString(rec.key)
    const detail = toOptionalString(rec.detail)
    const accounts = Array.isArray(rec.accounts)
      ? rec.accounts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : []
    if (!key || !detail || accounts.length < 2) continue
    out.push({ reason, key, accounts, detail })
  }
  return out
}

export function normalizePoolStatus(raw: unknown, nowMs: number): PoolStatusSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as RawPoolStatusOutput
  const mode: PoolMode = rec.mode === 'pool' ? 'pool' : 'single'
  const requireIndependentEgress = rec.requireIndependentEgress === true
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

  const enabledAccounts: string[] | null = Array.isArray(rec.enabledAccounts)
    ? rec.enabledAccounts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : null
  const configuredEgresses = normalizeConfiguredEgresses(rec.configuredEgresses)
  const sharedEgressGroups = normalizeSharedEgressGroups(rec.sharedEgressGroups)
  const sharedEgressNotice =
    toOptionalString(rec.sharedEgressNotice) ??
    (sharedEgressGroups.length > 0 ? sharedEgressGroups.map((g) => g.detail).join('；') : null)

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
    requireIndependentEgress,
    enabledAccounts,
    configuredEgresses,
    sharedEgressGroups,
    sharedEgressNotice,
    totalActiveLeases: totalActiveRaw !== null && totalActiveRaw >= 0 ? Math.trunc(totalActiveRaw) : 0,
    totalCapacity: totalCapRaw !== null && totalCapRaw >= 0 ? Math.trunc(totalCapRaw) : 0,
    enabledCount: enabledRaw !== null && enabledRaw >= 0 ? Math.trunc(enabledRaw) : 0,
    eligibleCount: eligibleRaw !== null && eligibleRaw >= 0 ? Math.trunc(eligibleRaw) : 0,
    fetchedAtMs: nowMs,
    warnings,
    accountsByEmail
  }
}

/**
 * Compute per-account blocking egress errors.
 * - Always flags missing/invalid guard.json egress (fail-closed, no direct bare relay).
 * - Only flags shared egressId / proxy host:port / expectedIp when `requireIndependentEgress === true`.
 */
export function computeEgressConflicts(
  accounts: GemAccountInfo[],
  pool: PoolStatusSnapshot | null,
  configuredEgresses: ConfiguredEgressInfo[],
  enabledAccounts: string[],
  requireIndependentEgress = false
): Record<string, string[]> {
  const egressById = new Map<string, ConfiguredEgressInfo>()
  for (const e of configuredEgresses) {
    egressById.set(e.egressId, e)
  }

  interface ResolvedMeta {
    egressId: string | null
    endpoint: string | null
    expectedIp: string | null
    missingReason: string | null
  }

  const metaByAccount = new Map<string, ResolvedMeta>()
  for (const a of accounts) {
    const p = pool?.accountsByEmail[a.account] ?? null
    const egressId = p?.egressId ?? a.egressId ?? null
    const cfg = egressId ? egressById.get(egressId) ?? null : null
    const endpoint = p?.endpoint ?? (cfg ? `${cfg.host}:${cfg.port}` : null)
    const expectedIp = p?.expectedIp ?? cfg?.expectedIp ?? null
    let missingReason: string | null = null
    if (!egressId) {
      missingReason = '未绑定有效出口（缺少 egressId）'
    } else if (configuredEgresses.length > 0 && !cfg) {
      missingReason = `出口 ${egressId} 未在 guard.json 中配置`
    } else if (
      p &&
      !p.independentEgressOk &&
      p.independentEgressReason &&
      !/shared\s+(egressId|proxy endpoint|expectedIp)/i.test(p.independentEgressReason)
    ) {
      missingReason = p.independentEgressReason
    }
    metaByAccount.set(a.account, { egressId, endpoint, expectedIp, missingReason })
  }

  const conflicts: Record<string, string[]> = {}
  const checkedSet = new Set(enabledAccounts)

  for (const a of accounts) {
    const mine = metaByAccount.get(a.account)
    if (!mine) continue
    const reasons: string[] = []
    if (mine.missingReason) {
      reasons.push(mine.missingReason)
    } else if (requireIndependentEgress) {
      for (const other of checkedSet) {
        if (other === a.account) continue
        const peer = metaByAccount.get(other)
        if (!peer || peer.missingReason) continue
        if (mine.egressId && peer.egressId && mine.egressId === peer.egressId) {
          reasons.push(`与 ${other} 共用出口 ${mine.egressId}`)
        } else if (mine.endpoint && peer.endpoint && mine.endpoint === peer.endpoint) {
          reasons.push(`与 ${other} 共用代理地址 ${mine.endpoint}`)
        } else if (mine.expectedIp && peer.expectedIp && mine.expectedIp === peer.expectedIp) {
          reasons.push(`与 ${other} 共用出口 IP ${mine.expectedIp}`)
        }
      }
    }
    if (reasons.length > 0) {
      conflicts[a.account] = reasons
    }
  }
  return conflicts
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
      error: sanitizeText((raw?.error && String(raw.error).trim()) || fallbackError || '无法解析额度响应')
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
    : sanitizeText(toOptionalString(rawSessions?.error) || sessionsFallbackErr || '无法获取云端会话摘要')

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
    : sanitizeText(toOptionalString(rawDevices?.error) || devicesFallbackErr || '无法获取已注册设备')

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

export function remainingPercentFromUsed(usedPercent: number | null | undefined): number | null {
  if (usedPercent === null || usedPercent === undefined || !Number.isFinite(usedPercent)) return null
  return Math.round(Math.max(0, Math.min(100, 100 - usedPercent)) * 10) / 10
}

export function buildQuotaSummaryFromSnapshot(
  snap: AccountQuotaSnapshot,
  prev?: AccountQuotaSummary | null
): AccountQuotaSummary {
  if (snap.ok) {
    return {
      account: snap.account,
      status: 'ok',
      fiveHour: snap.fiveHour ? { ...snap.fiveHour } : null,
      sevenDay: snap.sevenDay ? { ...snap.sevenDay } : null,
      fiveHourRemainingPercent: remainingPercentFromUsed(snap.fiveHour?.usedPercent),
      sevenDayRemainingPercent: remainingPercentFromUsed(snap.sevenDay?.usedPercent),
      fiveHourUsedPercent: snap.fiveHour ? snap.fiveHour.usedPercent : null,
      sevenDayUsedPercent: snap.sevenDay ? snap.sevenDay.usedPercent : null,
      fiveHourResetsAtMs: snap.fiveHour?.resetsAtMs ?? null,
      sevenDayResetsAtMs: snap.sevenDay?.resetsAtMs ?? null,
      egressId: snap.egressId ?? null,
      exitIp: snap.exitIp ?? null,
      tierName: snap.tierName ?? null,
      quotaStatus: snap.status ?? null,
      updatedAtMs: snap.fetchedAtMs,
      error: null
    }
  }
  return {
    account: snap.account,
    status: 'error',
    fiveHour: prev?.fiveHour ? { ...prev.fiveHour } : null,
    sevenDay: prev?.sevenDay ? { ...prev.sevenDay } : null,
    fiveHourRemainingPercent: prev?.fiveHourRemainingPercent ?? null,
    sevenDayRemainingPercent: prev?.sevenDayRemainingPercent ?? null,
    fiveHourUsedPercent: prev?.fiveHourUsedPercent ?? null,
    sevenDayUsedPercent: prev?.sevenDayUsedPercent ?? null,
    fiveHourResetsAtMs: prev?.fiveHourResetsAtMs ?? null,
    sevenDayResetsAtMs: prev?.sevenDayResetsAtMs ?? null,
    egressId: snap.egressId ?? prev?.egressId ?? null,
    exitIp: snap.exitIp ?? prev?.exitIp ?? null,
    tierName: snap.tierName ?? prev?.tierName ?? null,
    quotaStatus: prev?.quotaStatus ?? null,
    updatedAtMs: snap.fetchedAtMs,
    error: snap.error || '查询余额失败'
  }
}

export function makeLoadingQuotaSummary(
  account: string,
  prev?: AccountQuotaSummary | null
): AccountQuotaSummary {
  return {
    account,
    status: 'loading',
    fiveHour: prev?.fiveHour ? { ...prev.fiveHour } : null,
    sevenDay: prev?.sevenDay ? { ...prev.sevenDay } : null,
    fiveHourRemainingPercent: prev?.fiveHourRemainingPercent ?? null,
    sevenDayRemainingPercent: prev?.sevenDayRemainingPercent ?? null,
    fiveHourUsedPercent: prev?.fiveHourUsedPercent ?? null,
    sevenDayUsedPercent: prev?.sevenDayUsedPercent ?? null,
    fiveHourResetsAtMs: prev?.fiveHourResetsAtMs ?? null,
    sevenDayResetsAtMs: prev?.sevenDayResetsAtMs ?? null,
    egressId: prev?.egressId ?? null,
    exitIp: prev?.exitIp ?? null,
    tierName: prev?.tierName ?? null,
    quotaStatus: prev?.quotaStatus ?? null,
    updatedAtMs: prev?.updatedAtMs ?? null,
    error: null
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return
  const concurrency = Math.max(1, Math.min(limit, items.length))
  let nextIndex = 0
  const runners = Array.from({ length: concurrency }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      await worker(items[idx])
    }
  })
  await Promise.all(runners)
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

  if (state.selectionMode === 'pool' && state.pool) {
    return {
      id: 'quota',
      text: `Janus 池 ${state.pool.totalActiveLeases}/${state.pool.totalCapacity} · 5h ${h5 ? formatShortPercent(h5.usedPercent) : '—'}`,
      tone,
      tooltip: ''
    }
  }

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
  const sharedEgressGroups = normalizeSharedEgressGroups(rec.sharedEgressGroups)
  return {
    mode: rec.mode,
    defaultMaxConcurrent:
      typeof rec.defaultMaxConcurrent === 'number' && rec.defaultMaxConcurrent >= 1
        ? rec.defaultMaxConcurrent
        : DEFAULT_MAX_CONCURRENT,
    requireIndependentEgress: rec.requireIndependentEgress === true,
    enabledAccounts: Array.isArray(rec.enabledAccounts)
      ? rec.enabledAccounts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : null,
    configuredEgresses: normalizeConfiguredEgresses(rec.configuredEgresses),
    sharedEgressGroups,
    sharedEgressNotice:
      toOptionalString(rec.sharedEgressNotice) ??
      (sharedEgressGroups.length > 0 ? sharedEgressGroups.map((g) => g.detail).join('；') : null),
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

function readPersistedLoginFlow(raw: unknown): LoginFlowState | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Partial<LoginFlowState>
  const validStatuses: LoginFlowStatus[] = [
    'idle',
    'awaiting_browser',
    'awaiting_paste',
    'exchanging',
    'succeeded',
    'error'
  ]
  if (!rec.status || !validStatuses.includes(rec.status)) return null
  return {
    status: rec.status,
    account: toOptionalString(rec.account),
    egressId: toOptionalString(rec.egressId),
    noBrowser: Boolean(rec.noBrowser),
    authUrl: toOptionalString(rec.authUrl),
    startedAtMs: toFiniteNumber(rec.startedAtMs),
    error: toOptionalString(rec.error)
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
  const accounts = Array.isArray(rec.accounts) ? normalizeAccounts(rec.accounts) : undefined
  const selectionMode: PoolMode | undefined =
    rec.selectionMode === 'pool' ? 'pool' : rec.selectionMode === 'single' ? 'single' : undefined
  const enabledAccounts = Array.isArray(rec.enabledAccounts)
    ? rec.enabledAccounts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined
  const configuredEgresses = Array.isArray(rec.configuredEgresses)
    ? normalizeConfiguredEgresses(rec.configuredEgresses)
    : undefined
  const cordisHardcodeWarning =
    rec.cordisHardcodeWarning &&
    typeof rec.cordisHardcodeWarning === 'object' &&
    typeof (rec.cordisHardcodeWarning as CordisHardcodeWarning).message === 'string'
      ? (rec.cordisHardcodeWarning as CordisHardcodeWarning)
      : null
  const loginFlow = readPersistedLoginFlow(rec.loginFlow)
  const quotaByAccount: Record<string, AccountQuotaSummary> = {}
  for (const [k, snap] of Object.entries(cacheByAccount)) {
    quotaByAccount[k] = buildQuotaSummaryFromSnapshot(snap)
  }
  if (rec.quotaByAccount && typeof rec.quotaByAccount === 'object') {
    const validStatuses: AccountQuotaFetchStatus[] = ['ok', 'loading', 'error']
    const parseWin = (
      rawWin: unknown,
      fallbackUsed: number | null,
      fallbackRem: number | null,
      fallbackReset: number | null
    ): QuotaWindow | null => {
      if (rawWin && typeof rawWin === 'object') {
        const w = rawWin as Partial<QuotaWindow>
        const used = toFiniteNumber(w.usedPercent)
        if (used !== null) {
          return {
            usedPercent: used,
            utilization: toFiniteNumber(w.utilization) ?? used / 100,
            resetsAtMs: toFiniteNumber(w.resetsAtMs),
            remaining: toFiniteNumber(w.remaining),
            total: toFiniteNumber(w.total)
          }
        }
      }
      const derivedUsed = fallbackUsed ?? (fallbackRem !== null ? Math.round(Math.max(0, 100 - fallbackRem) * 10) / 10 : null)
      if (derivedUsed === null) return null
      return {
        usedPercent: derivedUsed,
        utilization: derivedUsed / 100,
        resetsAtMs: fallbackReset,
        remaining: null,
        total: null
      }
    }
    for (const [key, value] of Object.entries(rec.quotaByAccount as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const q = value as Partial<AccountQuotaSummary>
      if (typeof q.account !== 'string' || !q.status || !validStatuses.includes(q.status)) continue
      const fiveHourUsed = toFiniteNumber(q.fiveHourUsedPercent)
      const sevenDayUsed = toFiniteNumber(q.sevenDayUsedPercent)
      const fiveHourRem = toFiniteNumber(q.fiveHourRemainingPercent)
      const sevenDayRem = toFiniteNumber(q.sevenDayRemainingPercent)
      const fiveHourReset = toFiniteNumber(q.fiveHourResetsAtMs)
      const sevenDayReset = toFiniteNumber(q.sevenDayResetsAtMs)
      const fiveHour = parseWin(q.fiveHour, fiveHourUsed, fiveHourRem, fiveHourReset)
      const sevenDay = parseWin(q.sevenDay, sevenDayUsed, sevenDayRem, sevenDayReset)
      const cached = cacheByAccount[key] ?? null
      quotaByAccount[key] = {
        account: q.account,
        status: q.status,
        fiveHour,
        sevenDay,
        fiveHourRemainingPercent: fiveHourRem ?? remainingPercentFromUsed(fiveHour?.usedPercent),
        sevenDayRemainingPercent: sevenDayRem ?? remainingPercentFromUsed(sevenDay?.usedPercent),
        fiveHourUsedPercent: fiveHourUsed ?? fiveHour?.usedPercent ?? null,
        sevenDayUsedPercent: sevenDayUsed ?? sevenDay?.usedPercent ?? null,
        fiveHourResetsAtMs: fiveHourReset ?? fiveHour?.resetsAtMs ?? null,
        sevenDayResetsAtMs: sevenDayReset ?? sevenDay?.resetsAtMs ?? null,
        egressId: toOptionalString(q.egressId) ?? cached?.egressId ?? null,
        exitIp: toOptionalString(q.exitIp) ?? cached?.exitIp ?? null,
        tierName: toOptionalString(q.tierName) ?? cached?.tierName ?? null,
        quotaStatus: toOptionalString(q.quotaStatus) ?? cached?.status ?? null,
        updatedAtMs: toFiniteNumber(q.updatedAtMs),
        error: toOptionalString(q.error)
      }
    }
  }

  return {
    selectedAccount,
    ...(accounts ? { accounts } : {}),
    ...(selectionMode ? { selectionMode } : {}),
    ...(enabledAccounts ? { enabledAccounts } : {}),
    ...(configuredEgresses ? { configuredEgresses } : {}),
    ...(cordisHardcodeWarning ? { cordisHardcodeWarning } : {}),
    ...(loginFlow ? { loginFlow } : {}),
    ...(Object.keys(quotaByAccount).length > 0 ? { quotaByAccount } : {}),
    cacheByAccount,
    cloudCacheByAccount,
    pool
  }
}

function pickSelectedAccount(
  accounts: GemAccountInfo[],
  previousSelected: string | null,
  selectionMode: PoolMode
): { selected: string | null; active: string | null } {
  const activeEntry = accounts.find((a) => a.active) ?? null
  const active = activeEntry?.account ?? null
  // In pool mode, preserve whichever account the user is inspecting in the panel.
  if (selectionMode === 'pool' && previousSelected && accounts.some((a) => a.account === previousSelected)) {
    return { selected: previousSelected, active }
  }
  if (activeEntry) {
    return { selected: activeEntry.account, active }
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
    enabledAccounts: pool.enabledAccounts ? [...pool.enabledAccounts] : null,
    configuredEgresses: pool.configuredEgresses.map((e) => ({ ...e })),
    sharedEgressGroups: pool.sharedEgressGroups.map((g) => ({ ...g, accounts: [...g.accounts] })),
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
  const egressConflicts: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(state.egressConflicts)) {
    egressConflicts[k] = [...v]
  }
  const quotaByAccount: Record<string, AccountQuotaSummary> = {}
  for (const [k, v] of Object.entries(state.quotaByAccount)) {
    quotaByAccount[k] = {
      ...v,
      fiveHour: v.fiveHour ? { ...v.fiveHour } : null,
      sevenDay: v.sevenDay ? { ...v.sevenDay } : null
    }
  }
  return {
    ...state,
    enabledAccounts: [...state.enabledAccounts],
    configuredEgresses: state.configuredEgresses.map((e) => ({ ...e })),
    egressConflicts,
    cordisHardcodeWarning: state.cordisHardcodeWarning
      ? { ...state.cordisHardcodeWarning, fields: [...state.cordisHardcodeWarning.fields] }
      : null,
    loginFlow: { ...state.loginFlow },
    accounts: state.accounts.map((a) => ({ ...a })),
    quotaByAccount,
    cacheByAccount: { ...state.cacheByAccount },
    snapshot: state.snapshot ? { ...state.snapshot } : null,
    cloudActivity: cloneCloudActivity(state.cloudActivity),
    cloudCacheByAccount,
    pool: clonePool(state.pool)
  }
}

function extractAuthUrlFromText(chunk: string): string | null {
  const authPrefixMatch = chunk.match(/AUTH_URL=(https:\/\/[^\s\r\n]+)/)
  if (authPrefixMatch) return authPrefixMatch[1].trim()
  const directMatch = chunk.match(/(https:\/\/accounts\.google\.com\/[^\s\r\n]+)/)
  if (directMatch) return directMatch[1].trim()
  return null
}

export function createQuotaController(orca: OrcaWorkerApi, deps: WorkerDeps = {}) {
  const runCli = deps.runCli ?? defaultRunCli
  const spawnLogin = deps.spawnLogin ?? defaultSpawnLogin
  const now = deps.now ?? (() => Date.now())
  const schedulePolling = deps.schedulePolling ?? true
  const loginTimeoutMs = deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS
  const cordisPatchPath = deps.cordisPatchPath

  let disposed = false
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let initialized = false
  let initPromise: Promise<void> | null = null
  let requestSeq = 0
  let inflightQuotaAccount: string | null = null
  let inflightQuotaPromise: Promise<void> | null = null
  let statusQueue: Promise<void> = Promise.resolve()

  let activeLogin: {
    child: LoginChildHandle
    timer: ReturnType<typeof setTimeout> | null
    cancelled: boolean
    timedOut: boolean
    account: string
  } | null = null

  const state: QuotaState = {
    selectedAccount: null,
    activeAccount: null,
    selectionMode: 'single',
    requireIndependentEgress: false,
    enabledAccounts: [],
    configuredEgresses: [],
    egressConflicts: {},
    sharedEgressNotice: null,
    cordisHardcodeWarning: null,
    loginFlow: createIdleLoginFlow(),
    accounts: [],
    snapshot: null,
    quotaByAccount: {},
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

  function syncDerivedPoolState(explicitEgresses?: ConfiguredEgressInfo[] | null): void {
    const pool = state.pool
    state.selectionMode = pool?.mode === 'pool' ? 'pool' : 'single'
    state.requireIndependentEgress = pool?.requireIndependentEgress === true
    state.sharedEgressNotice = pool?.sharedEgressNotice ?? null
    if (explicitEgresses && explicitEgresses.length > 0) {
      state.configuredEgresses = explicitEgresses
    } else if (pool && pool.configuredEgresses.length > 0) {
      state.configuredEgresses = pool.configuredEgresses
    }

    if (pool) {
      if (Array.isArray(pool.enabledAccounts)) {
        state.enabledAccounts = [...pool.enabledAccounts]
      } else {
        state.enabledAccounts = Object.values(pool.accountsByEmail)
          .filter((a) => a.enabled && a.eligible)
          .map((a) => a.account)
      }
    }

    state.egressConflicts = computeEgressConflicts(
      state.accounts,
      state.pool,
      state.configuredEgresses,
      state.enabledAccounts,
      state.requireIndependentEgress
    )
  }

  async function persist(): Promise<void> {
    if (disposed) return
    try {
      // Never persist live loginFlow across restarts.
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
        error: sanitizeText(res.stderr.trim() || res.stdout.trim() || `auth list exited with code ${res.code}`)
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

  async function loadEgressesFromCli(cfg: {
    gemCliPath: string
    hachimiRoot: string | null
  }): Promise<ConfiguredEgressInfo[] | null> {
    try {
      const res = await runCli(['egress', 'list', '--json'], {
        timeoutMs: 8_000,
        gemCliPath: cfg.gemCliPath,
        hachimiRoot: cfg.hachimiRoot
      })
      if (res.code !== 0) return null
      const parsed = parseJsonSafe<unknown>(res.stdout)
      return Array.isArray(parsed) ? normalizeConfiguredEgresses(parsed) : null
    } catch {
      return null
    }
  }

  async function reloadLocalMetadata(cfg: {
    gemCliPath: string
    hachimiRoot: string | null
  }): Promise<{ accountsLoaded: { ok: boolean; accounts: GemAccountInfo[]; error: string | null } }> {
    const [accountsLoaded, pool] = await Promise.all([
      loadAccountsFromCli(cfg),
      loadPoolStatusFromCli(cfg)
    ])
    let explicitEgresses: ConfiguredEgressInfo[] | null = null
    if (pool) {
      state.pool = pool
      if (pool.configuredEgresses.length === 0) {
        explicitEgresses = await loadEgressesFromCli(cfg)
      }
    } else {
      explicitEgresses = await loadEgressesFromCli(cfg)
    }
    state.cordisHardcodeWarning = detectCordisHardcodeWarning(cordisPatchPath)
    if (accountsLoaded.ok) {
      state.accounts = accountsLoaded.accounts
    }
    syncDerivedPoolState(explicitEgresses)
    return { accountsLoaded }
  }

  async function reloadAccountsOnly(): Promise<QuotaState> {
    await ensureInitialized()
    const cfg = await readConfig()
    state.pollIntervalMinutes = cfg.pollIntervalMinutes
    const { accountsLoaded } = await reloadLocalMetadata(cfg)
    if (!accountsLoaded.ok) {
      state.lastError = accountsLoaded.error
      emitState()
      return cloneState(state)
    }
    const previousSelected = state.selectedAccount
    const { selected, active } = pickSelectedAccount(accountsLoaded.accounts, previousSelected, state.selectionMode)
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

  function resolveQuotaPollTargets(explicitTargets?: string[] | null): string[] {
    if (explicitTargets) {
      return [...new Set(explicitTargets.filter((a) => typeof a === 'string' && a.trim().length > 0))]
    }
    if (state.selectionMode === 'pool') {
      const known = new Set(state.accounts.map((a) => a.account))
      let rawList: string[] = []
      if (state.pool && Array.isArray(state.pool.enabledAccounts) && state.pool.enabledAccounts.length > 0) {
        rawList = state.pool.enabledAccounts
      } else if (state.enabledAccounts.length > 0) {
        rawList = state.enabledAccounts
      } else if (state.pool) {
        rawList = Object.values(state.pool.accountsByEmail)
          .filter((a) => a.enabled && a.eligible)
          .map((a) => a.account)
      } else if (state.selectedAccount) {
        rawList = [state.selectedAccount]
      }
      const deduped: string[] = []
      const seen = new Set<string>()
      for (const acct of rawList) {
        if (!acct || seen.has(acct)) continue
        if (known.size > 0 && !known.has(acct)) continue
        seen.add(acct)
        deduped.push(acct)
      }
      // Prioritize the currently inspected account first when it is part of the enabled pool.
      if (state.selectedAccount && seen.has(state.selectedAccount)) {
        return [state.selectedAccount, ...deduped.filter((a) => a !== state.selectedAccount)]
      }
      return deduped
    }
    return state.selectedAccount ? [state.selectedAccount] : []
  }

  async function fetchSingleAccountQuota(
    targetAccount: string,
    cfg: { gemCliPath: string; hachimiRoot: string | null },
    seq: number,
    options: { checkSelectedAccount?: boolean } = {}
  ): Promise<AccountQuotaSnapshot | null> {
    let res: CliRunnerResult
    try {
      res = await runCli(['quota', '--account', targetAccount, '--json'], {
        timeoutMs: 45_000,
        gemCliPath: cfg.gemCliPath,
        hachimiRoot: cfg.hachimiRoot
      })
    } catch (err) {
      res = {
        code: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err)
      }
    }
    if (disposed || seq !== requestSeq) return null
    if (options.checkSelectedAccount && state.selectedAccount !== targetAccount) return null

    const parsed = parseJsonSafe<RawQuotaOutput>(res.stdout)
    const fallbackErr =
      res.stderr.trim() || (res.code !== 0 ? `quota exited with code ${res.code}` : null)
    const snapshot = normalizeQuotaOutput(targetAccount, parsed, fallbackErr, now())
    const prevSummary = state.quotaByAccount[targetAccount] ?? null
    state.quotaByAccount[targetAccount] = buildQuotaSummaryFromSnapshot(snapshot, prevSummary)

    if (snapshot.ok) {
      state.cacheByAccount[targetAccount] = snapshot
      if (state.selectedAccount === targetAccount) {
        state.snapshot = snapshot
        state.lastError = null
      }
    } else if (state.selectedAccount === targetAccount) {
      state.lastError = snapshot.error
      if (!state.snapshot || state.snapshot.account !== targetAccount) {
        state.snapshot = snapshot
      }
    }
    return snapshot
  }

  async function fetchQuotaAndCloudBatch(
    quotaTargets: string[],
    cloudAccount: string | null,
    seq: number
  ): Promise<void> {
    const cfg = await readConfig()
    const checkSelected = state.selectionMode === 'single' && quotaTargets.length === 1
    const cloudPromise = cloudAccount
      ? fetchCloudActivityForSelected(cloudAccount, cfg).catch(() => null)
      : Promise.resolve(null)

    const quotaPromise = runWithConcurrency(quotaTargets, MAX_POOL_QUOTA_CONCURRENCY, async (acct) => {
      await fetchSingleAccountQuota(acct, cfg, seq, { checkSelectedAccount: checkSelected })
    })

    const [, cloud] = await Promise.all([quotaPromise, cloudPromise])
    if (disposed || seq !== requestSeq) {
      return
    }

    // Cloud sessions/devices degrade completely independently and NEVER break quota display.
    if (cloud && cloudAccount && state.selectedAccount === cloudAccount) {
      const prevCloud = state.cloudCacheByAccount[cloudAccount] ?? null
      const merged: CloudActivitySnapshot = {
        ...cloud,
        ...(!cloud.sessionsOk && prevCloud?.sessionsOk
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
        ...(!cloud.devicesOk && prevCloud?.devicesOk
          ? {
              devicesOk: true,
              deviceCount: prevCloud.deviceCount,
              devices: prevCloud.devices,
              devicesError: cloud.devicesError
            }
          : {})
      }
      state.cloudCacheByAccount[cloudAccount] = merged
      state.cloudActivity = merged
    }
    await persist()
  }

  async function refreshSelected(
    options: { reloadAccounts?: boolean; quotaTargetsOverride?: string[] | null } = {}
  ): Promise<QuotaState> {
    await ensureInitialized()
    const cfg = await readConfig()
    if (cfg.pollIntervalMinutes !== state.pollIntervalMinutes) {
      state.pollIntervalMinutes = cfg.pollIntervalMinutes
      rescheduleTimer()
    }

    if (options.reloadAccounts !== false) {
      const { accountsLoaded } = await reloadLocalMetadata(cfg)
      if (accountsLoaded.ok) {
        const { selected, active } = pickSelectedAccount(
          accountsLoaded.accounts,
          state.selectedAccount,
          state.selectionMode
        )
        const changed = selected !== state.selectedAccount
        state.selectedAccount = selected
        state.activeAccount = active
        if (changed) {
          state.snapshot = selected ? state.cacheByAccount[selected] ?? null : null
          state.cloudActivity = selected ? state.cloudCacheByAccount[selected] ?? null : null
        }
      } else {
        state.lastError = accountsLoaded.error
      }
    } else {
      const pool = await loadPoolStatusFromCli(cfg)
      if (pool) {
        state.pool = pool
        syncDerivedPoolState()
      }
      state.cordisHardcodeWarning = detectCordisHardcodeWarning(cordisPatchPath)
    }

    const quotaTargets = resolveQuotaPollTargets(options.quotaTargetsOverride)
    const cloudAccount = state.selectedAccount
    if (quotaTargets.length === 0 && !cloudAccount) {
      state.snapshot = null
      state.cloudActivity = null
      state.refreshing = false
      await persist()
      emitState()
      return cloneState(state)
    }

    const batchKey = `${state.selectionMode}:${cloudAccount ?? ''}:${quotaTargets.join(',')}`
    if (inflightQuotaPromise && inflightQuotaAccount === batchKey) {
      await inflightQuotaPromise
      return cloneState(state)
    }

    const seq = ++requestSeq
    inflightQuotaAccount = batchKey
    state.refreshing = true
    for (const acct of quotaTargets) {
      state.quotaByAccount[acct] = makeLoadingQuotaSummary(acct, state.quotaByAccount[acct])
    }
    emitState()

    const job = fetchQuotaAndCloudBatch(quotaTargets, cloudAccount, seq).finally(() => {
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

  /**
   * Switch to single-account mode (`gem auth use <email>` + `gem pool disable`),
   * inspect that account, and poll ONLY that single account.
   */
  async function setSingleAccount(accountInput: string): Promise<QuotaState> {
    await ensureInitialized()
    const target = validateEmailInput(accountInput)
    if (!target) {
      state.lastError = '账号邮箱格式无效'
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
      state.lastError = sanitizeText(useRes.stderr.trim() || useRes.stdout.trim() || `切换账号失败（${useRes.code}）`)
      emitState()
      return cloneState(state)
    }

    const disableRes = await runCli(['pool', 'disable', '--json'], {
      timeoutMs: 8_000,
      gemCliPath: cfg.gemCliPath,
      hachimiRoot: cfg.hachimiRoot
    })
    if (disableRes.code === 0) {
      const parsed = parseJsonSafe<RawPoolMutationOutput>(disableRes.stdout)
      const normalized = parsed?.status ? normalizePoolStatus(parsed.status, now()) : null
      if (normalized) {
        state.pool = normalized
      }
    } else if (state.pool) {
      state.pool = { ...state.pool, mode: 'single' }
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
    state.selectionMode = 'single'
    state.switchingTo = null
    state.snapshot = state.cacheByAccount[target] ?? null
    state.cloudActivity = state.cloudCacheByAccount[target] ?? null
    state.lastError = null
    syncDerivedPoolState()
    await persist()
    emitState()

    return refreshSelected({ reloadAccounts: false })
  }

  /**
   * Enable or update multi-account concurrent pool mode (`gem pool enable --accounts ...`).
   * Strictly enforces independent egress validation and NEVER makes any network request.
   */
  async function setPoolMode(rawEnabledAccounts: string[]): Promise<QuotaState> {
    await ensureInitialized()
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const raw of Array.isArray(rawEnabledAccounts) ? rawEnabledAccounts : []) {
      const valid = validateEmailInput(raw)
      if (!valid) {
        state.lastError = `并发池账号格式无效：${String(raw || '')}`
        emitState()
        return cloneState(state)
      }
      const key = valid.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        cleaned.push(valid)
      }
    }
    if (cleaned.length === 0) {
      state.lastError = '并发池至少需要勾选 1 个账号'
      emitState()
      return cloneState(state)
    }

    const cfg = await readConfig()
    const res = await runCli(['pool', 'enable', '--accounts', cleaned.join(','), '--json'], {
      timeoutMs: 10_000,
      gemCliPath: cfg.gemCliPath,
      hachimiRoot: cfg.hachimiRoot
    })
    const parsed = parseJsonSafe<RawPoolMutationOutput>(res.stdout)

    if (res.code !== 0 || parsed?.ok === false) {
      const conflictDetails = Array.isArray(parsed?.conflicts)
        ? parsed!.conflicts
            .map((c) => (typeof c?.detail === 'string' ? c.detail : ''))
            .filter(Boolean)
        : []
      const rawErr =
        (typeof parsed?.error === 'string' && parsed.error.trim()) ||
        conflictDetails.join('；') ||
        res.stderr.trim() ||
        `启用并发池失败（${res.code}）`
      state.lastError = sanitizeText(rawErr)
      emitState()
      return cloneState(state)
    }

    const prevEnabledSet = new Set(state.selectionMode === 'pool' ? state.enabledAccounts : [])
    const updatedPool =
      (parsed?.status ? normalizePoolStatus(parsed.status, now()) : null) ??
      (await loadPoolStatusFromCli(cfg))
    if (updatedPool) {
      state.pool = updatedPool
    }
    state.selectionMode = 'pool'
    state.enabledAccounts = updatedPool?.enabledAccounts ? [...updatedPool.enabledAccounts] : cleaned
    if (!state.selectedAccount && state.enabledAccounts.length > 0) {
      state.selectedAccount = state.enabledAccounts[0]
      state.snapshot = state.cacheByAccount[state.selectedAccount] ?? null
      state.cloudActivity = state.cloudCacheByAccount[state.selectedAccount] ?? null
    }
    state.lastError = null
    syncDerivedPoolState()
    await persist()

    // Backfill quota ONLY for newly checked or uncached enabled pool accounts (zero sessions/devices calls, zero unchecked account calls).
    const accountsToBackfill = state.enabledAccounts.filter(
      (acct) => !prevEnabledSet.has(acct) || state.quotaByAccount[acct]?.status !== 'ok'
    )
    if (accountsToBackfill.length > 0) {
      const seq = ++requestSeq
      for (const acct of accountsToBackfill) {
        state.quotaByAccount[acct] = makeLoadingQuotaSummary(acct, state.quotaByAccount[acct])
      }
      emitState()
      await runWithConcurrency(accountsToBackfill, MAX_POOL_QUOTA_CONCURRENCY, async (acct) => {
        await fetchSingleAccountQuota(acct, cfg, seq)
      })
      await persist()
    }
    emitState()
    return cloneState(state)
  }

  /**
   * Inspect a single account in the details view and poll ONLY that account (quota + sessions/devices),
   * without changing pool selection or active-account.json.
   */
  async function inspectAccount(accountInput: string): Promise<QuotaState> {
    await ensureInitialized()
    const target = validateEmailInput(accountInput)
    if (!target) {
      state.lastError = '账号邮箱格式无效'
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

    requestSeq += 1
    inflightQuotaAccount = null
    inflightQuotaPromise = null

    state.selectedAccount = target
    state.snapshot = state.cacheByAccount[target] ?? null
    state.cloudActivity = state.cloudCacheByAccount[target] ?? null
    state.lastError = null
    await persist()
    emitState()

    return refreshSelected({ reloadAccounts: false, quotaTargetsOverride: [target] })
  }

  function cleanupActiveLogin(): void {
    if (!activeLogin) return
    const current = activeLogin
    activeLogin = null
    if (current.timer) {
      clearTimeout(current.timer)
      current.timer = null
    }
    try {
      current.child.kill('SIGTERM')
    } catch {
      // Ignore already-dead child.
    }
  }

  async function startLogin(input: {
    account: string
    egressId: string
    noBrowser?: boolean
  }): Promise<QuotaState> {
    await ensureInitialized()
    const account = validateEmailInput(input?.account)
    if (!account) {
      state.loginFlow = {
        ...createIdleLoginFlow(),
        status: 'error',
        error: '请输入有效的 Google 账号邮箱'
      }
      emitState()
      return cloneState(state)
    }
    const egressId = validateEgressIdInput(input?.egressId)
    if (!egressId) {
      state.loginFlow = {
        ...createIdleLoginFlow(),
        status: 'error',
        account,
        error: '请选择有效的独立出口（egressId）'
      }
      emitState()
      return cloneState(state)
    }
    if (
      state.configuredEgresses.length > 0 &&
      !state.configuredEgresses.some((e) => e.egressId === egressId)
    ) {
      state.loginFlow = {
        ...createIdleLoginFlow(),
        status: 'error',
        account,
        egressId,
        error: `出口 ${egressId} 未在 guard.json 中配置`
      }
      emitState()
      return cloneState(state)
    }
    if (activeLogin) {
      state.loginFlow = {
        ...state.loginFlow,
        error: '已有进行中的登录流程，请先完成或取消'
      }
      emitState()
      return cloneState(state)
    }

    const noBrowser = Boolean(input?.noBrowser)
    const cfg = await readConfig()
    const args = ['auth', 'login', '--account', account, '--egress', egressId]
    if (noBrowser) args.push('--no-browser')

    state.loginFlow = {
      status: noBrowser ? 'awaiting_paste' : 'awaiting_browser',
      account,
      egressId,
      noBrowser,
      authUrl: null,
      startedAtMs: now(),
      error: null
    }
    emitState()

    let child: LoginChildHandle
    try {
      child = spawnLogin(args, { hachimiRoot: cfg.hachimiRoot, gemCliPath: cfg.gemCliPath })
    } catch (err) {
      state.loginFlow = {
        ...state.loginFlow,
        status: 'error',
        error: sanitizeText(err instanceof Error ? err.message : String(err))
      }
      emitState()
      return cloneState(state)
    }

    let stderrBuf = ''
    let stdoutBuf = ''

    const handle = {
      child,
      timer: null as ReturnType<typeof setTimeout> | null,
      cancelled: false,
      timedOut: false,
      account
    }
    activeLogin = handle

    handle.timer = setTimeout(() => {
      if (activeLogin !== handle) return
      handle.timedOut = true
      cleanupActiveLogin()
      state.loginFlow = {
        ...state.loginFlow,
        status: 'error',
        error: '登录超时，请重试'
      }
      emitState()
    }, loginTimeoutMs)
    if (typeof (handle.timer as { unref?: () => void }).unref === 'function') {
      ;(handle.timer as { unref: () => void }).unref()
    }

    const inspectChunkForUrl = (chunk: string): void => {
      if (activeLogin !== handle || state.loginFlow.authUrl) return
      const url = extractAuthUrlFromText(chunk)
      if (url) {
        state.loginFlow = {
          ...state.loginFlow,
          authUrl: url
        }
        emitState()
      }
    }

    child.onStdout((chunk) => {
      stdoutBuf = (stdoutBuf + chunk).slice(-4096)
      inspectChunkForUrl(stdoutBuf)
    })

    child.onStderr((chunk) => {
      stderrBuf = (stderrBuf + chunk).slice(-4096)
      inspectChunkForUrl(stderrBuf)
    })

    child.onError((err) => {
      if (activeLogin !== handle) return
      cleanupActiveLogin()
      if (handle.cancelled || handle.timedOut) return
      state.loginFlow = {
        ...state.loginFlow,
        status: 'error',
        error: sanitizeText(err.message || String(err))
      }
      emitState()
    })

    child.onExit((code) => {
      if (activeLogin === handle) {
        if (handle.timer) clearTimeout(handle.timer)
        activeLogin = null
      }
      if (disposed || handle.cancelled || handle.timedOut) return
      if (code === 0) {
        state.loginFlow = {
          ...state.loginFlow,
          status: 'succeeded',
          error: null
        }
        emitState()
        // Purely local reload of accounts & pool status (ZERO extra network requests).
        void reloadAccountsOnly()
      } else {
        const rawErr = stderrBuf.trim() || stdoutBuf.trim() || `登录进程异常退出（code=${code ?? 'null'}）`
        const lines = rawErr
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('AUTH_URL=') && !l.startsWith('https://accounts.google.com/'))
        const errLine = lines.at(-1) || `登录失败（code=${code ?? 'null'}）`
        state.loginFlow = {
          ...state.loginFlow,
          status: 'error',
          error: sanitizeText(errLine).slice(0, 260)
        }
        emitState()
      }
    })

    return cloneState(state)
  }

  async function submitLoginCallback(rawInput: string): Promise<QuotaState> {
    await ensureInitialized()
    if (!activeLogin || !state.loginFlow.noBrowser || state.loginFlow.status !== 'awaiting_paste') {
      state.loginFlow = {
        ...state.loginFlow,
        error: '当前没有等待粘贴回调的登录流程'
      }
      emitState()
      return cloneState(state)
    }
    const cleaned = validateCallbackInput(rawInput)
    if (!cleaned) {
      state.loginFlow = {
        ...state.loginFlow,
        error: '回调 URL 或授权码不能为空，且不能包含换行符'
      }
      emitState()
      return cloneState(state)
    }

    state.loginFlow = {
      ...state.loginFlow,
      status: 'exchanging',
      error: null
    }
    emitState()

    try {
      activeLogin.child.writeStdin(`${cleaned}\n`)
      activeLogin.child.endStdin()
    } catch (err) {
      state.loginFlow = {
        ...state.loginFlow,
        status: 'error',
        error: sanitizeText(err instanceof Error ? err.message : String(err))
      }
      cleanupActiveLogin()
      emitState()
    }
    return cloneState(state)
  }

  async function cancelLogin(): Promise<QuotaState> {
    await ensureInitialized()
    if (activeLogin) {
      activeLogin.cancelled = true
      cleanupActiveLogin()
    }
    state.loginFlow = createIdleLoginFlow()
    emitState()
    return cloneState(state)
  }

  function ensureInitialized(): Promise<void> {
    if (initialized) return Promise.resolve()
    if (initPromise) return initPromise
    initPromise = (async () => {
      try {
        const stored = readPersisted(await orca.storage.get(STORAGE_STATE_KEY))
        state.selectedAccount = stored.selectedAccount
        state.cacheByAccount = stored.cacheByAccount
        state.quotaByAccount = stored.quotaByAccount ? { ...stored.quotaByAccount } : {}
        for (const [k, snap] of Object.entries(stored.cacheByAccount)) {
          if (!state.quotaByAccount[k]) {
            state.quotaByAccount[k] = buildQuotaSummaryFromSnapshot(snap)
          }
        }
        state.cloudCacheByAccount = stored.cloudCacheByAccount
        state.pool = stored.pool
        if (stored.accounts) state.accounts = stored.accounts
        if (stored.configuredEgresses) state.configuredEgresses = stored.configuredEgresses
        if (stored.enabledAccounts) state.enabledAccounts = stored.enabledAccounts
        if (stored.selectionMode) state.selectionMode = stored.selectionMode
        if (stored.cordisHardcodeWarning) state.cordisHardcodeWarning = stored.cordisHardcodeWarning
        if (stored.loginFlow) state.loginFlow = stored.loginFlow
        state.snapshot = stored.selectedAccount
          ? stored.cacheByAccount[stored.selectedAccount] ?? null
          : null
        state.cloudActivity = stored.selectedAccount
          ? stored.cloudCacheByAccount[stored.selectedAccount] ?? null
          : null
        syncDerivedPoolState(stored.configuredEgresses)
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
    if (activeLogin) {
      activeLogin.cancelled = true
      cleanupActiveLogin()
    }
  }

  return {
    start,
    getState,
    refreshSelected,
    reloadAccountsOnly,
    selectAccount: setSingleAccount,
    setSingleAccount,
    setPoolMode,
    inspectAccount,
    startLogin,
    submitLoginCallback,
    cancelLogin,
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
  orca.panels.handle('account.select', ({ account }) => controller.setSingleAccount(account))
  orca.panels.handle('mode.setSingleAccount', ({ account }) => controller.setSingleAccount(account))
  orca.panels.handle('mode.setPoolMode', ({ enabledAccounts }) => controller.setPoolMode(enabledAccounts))
  orca.panels.handle('account.inspect', ({ account }) => controller.inspectAccount(account))
  orca.panels.handle('login.start', (input) => controller.startLogin(input))
  orca.panels.handle('login.submitCallback', ({ input }) => controller.submitLoginCallback(input))
  orca.panels.handle('login.cancel', () => controller.cancelLogin())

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
