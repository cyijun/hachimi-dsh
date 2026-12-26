// Cross-process multi-account concurrency pool, independent-egress enforcement,
// lock-free directory-based lease ledger, short cooldowns, and least-loaded + LRU scheduler.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { startBridge, type BridgeHandle, type BridgeManifest, type StartBridgeOptions } from '../guard-bridge.ts';
import { guardConfigPath, guardExitIds, loadGuardConfig, loadGuardConfigFor, type GuardConfig } from '../guard-config.ts';
import { assertLiteralIpv4 } from '../guard-manifest.ts';
import { probeIpify } from '../guard-network.ts';
import { listGemAccounts, readActiveAccount, readGemAuth, type GemAccountSummary } from './gem-auth.ts';

export const POOL_CONFIG_VERSION = 1;
export const POOL_DEFAULT_MAX_CONCURRENT = 14;
export const POOL_MIN_MAX_CONCURRENT = 1;
export const POOL_MAX_CONCURRENT_HARD_CAP = 15;
export const POOL_DEFAULT_LEASE_HEARTBEAT_MS = 30_000;
export const POOL_DEFAULT_LEASE_TTL_MS = 120_000;
export const POOL_DEFAULT_COOLDOWN_MS = 60_000;

export type PoolMode = 'single' | 'pool';

export interface PoolAccountConfig {
  enabled: boolean;
  maxConcurrent?: number;
}

export interface AccountPoolConfig {
  version: number;
  mode: PoolMode;
  defaultMaxConcurrent: number;
  requireIndependentEgress?: boolean;
  enabledAccounts?: string[] | null;
  accounts: Record<string, PoolAccountConfig>;
}

export interface SharedEgressGroup {
  reason: 'shared_egress_id' | 'shared_endpoint' | 'shared_expected_ip';
  key: string;
  accounts: string[];
  detail: string;
}

export interface SafeEgressSummary {
  egressId: string;
  type: 'socks5' | 'http-connect';
  host: string;
  port: number;
  expectedIp: string;
  label: string;
  country: string;
  region: string;
  locale: string;
  tz: string;
  isDefault: boolean;
}

export interface PoolEgressConflict {
  accounts: [string, string];
  reason: 'shared_egress_id' | 'shared_endpoint' | 'shared_expected_ip';
  detail: string;
}

export interface PoolSelectionValidation {
  ok: boolean;
  accounts: string[];
  requireIndependentEgress: boolean;
  errors: string[];
  conflicts: PoolEgressConflict[];
  sharedEgressGroups: SharedEgressGroup[];
  sharedEgressNotice: string | null;
  invalidAccounts: Array<{ account: string; reason: string }>;
}

export interface PoolLeaseRecord {
  account: string;
  pid: number;
  sessionId: string;
  turnId: string;
  startedAt: number;
  heartbeatAt: number;
}

export interface PoolLeaseHandle {
  acquired: true;
  record: PoolLeaseRecord;
  filePath: string;
  refresh(): boolean;
  release(): boolean;
  startHeartbeat(): void;
  stopHeartbeat(): void;
}

export interface PoolLeaseRejected {
  acquired: false;
  reason: 'capacity_reached';
  account: string;
  activeLeases: number;
  maxConcurrent: number;
}

export type AcquireLeaseResult = PoolLeaseHandle | PoolLeaseRejected;

export interface AccountCooldownRecord {
  account: string;
  until: number;
  reason: string;
  updatedAt: number;
}

export interface IndependentEgressCheck {
  ok: boolean;
  reason: string | null;
  egressId: string | null;
  endpoint: string | null;
  expectedIp: string | null;
}

export interface PoolAccountStatus {
  account: string;
  enabled: boolean;
  eligible: boolean;
  ineligibleReasons: string[];
  egressId: string | null;
  endpoint: string | null;
  expectedIp: string | null;
  independentEgress: IndependentEgressCheck;
  activeLeases: number;
  leases: PoolLeaseRecord[];
  maxConcurrent: number;
  cooldownUntil: number | null;
  cooldownRemainingMs: number;
  cooldownReason: string | null;
  lastUsedAt: number;
  active: boolean;
  hasRefreshToken: boolean;
  expiresAt: number;
}

export interface PoolStatusSnapshot {
  mode: PoolMode;
  defaultMaxConcurrent: number;
  requireIndependentEgress: boolean;
  activeAccount: string | null;
  enabledAccounts: string[] | null;
  configuredEgresses: SafeEgressSummary[];
  sharedEgressGroups: SharedEgressGroup[];
  sharedEgressNotice: string | null;
  totalActiveLeases: number;
  totalCapacity: number;
  enabledCount: number;
  eligibleCount: number;
  reapedLeases: number;
  accounts: PoolAccountStatus[];
  warnings: string[];
  evaluatedAt: number;
}

export interface ScanLeasesOptions {
  now?: number;
  leaseTtlMs?: number;
  isPidAlive?: (pid: number) => boolean;
  reap?: boolean;
}

export interface AcquirePoolLeaseOptions {
  account: string;
  sessionId: string;
  turnId?: string;
  pid?: number;
  maxConcurrent?: number;
  enforceLimit?: boolean;
  heartbeatIntervalMs?: number;
  leaseTtlMs?: number;
  autoHeartbeat?: boolean;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
}

export interface EvaluatePoolOptions extends ScanLeasesOptions {
  configOverride?: AccountPoolConfig;
}

export interface SelectPoolAccountOptions extends ScanLeasesOptions {
  excludeAccounts?: Iterable<string>;
}

export interface PoolMutationResult {
  ok: boolean;
  error?: string;
  warnings: string[];
  conflicts?: PoolEgressConflict[];
  validation?: PoolSelectionValidation;
  account?: PoolAccountStatus;
  status: PoolStatusSnapshot;
}

export interface ClearCooldownsResult {
  ok: true;
  cleared: string[];
  count: number;
  status: PoolStatusSnapshot;
}

export interface ProbeEgressOptions {
  type: 'http-connect' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
  probe?: (bridgePort: number) => Promise<string>;
  startBridgeFn?: (manifest: BridgeManifest, options?: StartBridgeOptions) => Promise<BridgeHandle>;
}

export interface ProbeEgressResult {
  ok: true;
  type: 'http-connect' | 'socks5';
  host: string;
  port: number;
  expectedIp: string;
}

export interface UpsertGuardEgressOptions {
  egressId: string;
  type: 'http-connect' | 'socks5';
  host: string;
  port: number;
  region?: string;
  country?: string;
  tz?: string;
  timezone?: string;
  locale?: string;
  label?: string;
  username?: string;
  password?: string;
  timeoutMs?: number;
  probe?: (bridgePort: number) => Promise<string>;
  startBridgeFn?: (manifest: BridgeManifest, options?: StartBridgeOptions) => Promise<BridgeHandle>;
}

export interface UpsertGuardEgressResult {
  ok: true;
  created: boolean;
  probedIp: string;
  egress: SafeEgressSummary;
}

const liveLeaseFiles = new Set<string>();
let exitHookRegistered = false;

function ensureExitCleanupHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on('exit', () => {
    for (const filePath of [...liveLeaseFiles]) {
      try {
        unlinkSync(filePath);
      } catch {}
      liveLeaseFiles.delete(filePath);
    }
  });
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {}
}

function atomicWriteJson0600(filePath: string, data: unknown): void {
  ensureDir0700(dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {}
  renameSync(tmp, filePath);
}

function safeUnlink(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
    return false;
  }
}

export function safePoolAccountKey(account: string): string {
  const raw = String(account || '').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw === '.' || raw === '..') {
    throw new Error('gem-pool: invalid account');
  }
  const safe = raw.replace(/[^a-zA-Z0-9._@-]/g, '_');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error('gem-pool: account is required');
  }
  return safe;
}

function sanitizeTurnId(turnId?: string): string {
  const raw = String(turnId || '').trim();
  const base = raw || randomUUID().replace(/-/g, '').slice(0, 16);
  const safe = base.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return safe || randomBytes(8).toString('hex');
}

export function accountPoolConfigPath(root: string): string {
  return join(root, 'state', 'account-pool.json');
}

export function accountCooldownsPath(root: string): string {
  return join(root, 'state', 'account-cooldowns.json');
}

export function poolUsagePath(root: string): string {
  return join(root, 'state', 'pool-usage.json');
}

export function leasesRootDir(root: string): string {
  return join(root, 'state', 'leases');
}

export function accountLeasesDir(root: string, account: string): string {
  return join(leasesRootDir(root), safePoolAccountKey(account));
}

export function clampMaxConcurrent(value: unknown, fallback = POOL_DEFAULT_MAX_CONCURRENT): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.trunc(n);
  if (rounded < POOL_MIN_MAX_CONCURRENT) return POOL_MIN_MAX_CONCURRENT;
  if (rounded > POOL_MAX_CONCURRENT_HARD_CAP) return POOL_MAX_CONCURRENT_HARD_CAP;
  return rounded;
}

export function parseStrictMaxConcurrent(value: unknown): number {
  const raw = typeof value === 'string' ? value.trim() : value;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < POOL_MIN_MAX_CONCURRENT || n > POOL_MAX_CONCURRENT_HARD_CAP) {
    throw new Error(
      `Invalid maxConcurrent "${String(value)}": must be an integer between ${POOL_MIN_MAX_CONCURRENT} and ${POOL_MAX_CONCURRENT_HARD_CAP}`,
    );
  }
  return n;
}

export function normalizeEnabledAccountsList(
  accounts: Iterable<string> | null | undefined,
  knownAccounts?: Iterable<string>,
): string[] {
  if (!accounts) return [];
  const canonicalByLower = new Map<string, string>();
  if (knownAccounts) {
    for (const k of knownAccounts) {
      const trimmed = String(k || '').trim();
      if (trimmed) canonicalByLower.set(trimmed.toLowerCase(), trimmed);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of accounts) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const canonical = canonicalByLower.get(trimmed.toLowerCase()) ?? trimmed;
    const dedupeKey = canonical.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(canonical);
  }
  return out;
}

export function readPoolConfig(root: string): AccountPoolConfig {
  const fallback: AccountPoolConfig = {
    version: POOL_CONFIG_VERSION,
    mode: 'single',
    defaultMaxConcurrent: POOL_DEFAULT_MAX_CONCURRENT,
    requireIndependentEgress: false,
    enabledAccounts: null,
    accounts: {},
  };
  const p = accountPoolConfigPath(root);
  if (!existsSync(p)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<AccountPoolConfig> | null;
    if (!parsed || typeof parsed !== 'object') return fallback;
    const mode: PoolMode = parsed.mode === 'pool' ? 'pool' : 'single';
    const defaultMaxConcurrent = clampMaxConcurrent(parsed.defaultMaxConcurrent, POOL_DEFAULT_MAX_CONCURRENT);
    const requireIndependentEgress = parsed.requireIndependentEgress === true;
    const enabledAccounts: string[] | null = Array.isArray(parsed.enabledAccounts)
      ? normalizeEnabledAccountsList(parsed.enabledAccounts.filter((x): x is string => typeof x === 'string'))
      : null;
    const accounts: Record<string, PoolAccountConfig> = {};
    if (parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
      for (const [email, entry] of Object.entries(parsed.accounts)) {
        const trimmed = String(email || '').trim();
        if (!trimmed || !entry || typeof entry !== 'object') continue;
        const rec = entry as Partial<PoolAccountConfig>;
        const cfgEntry: PoolAccountConfig = {
          enabled: rec.enabled !== false,
        };
        if (rec.maxConcurrent !== undefined && rec.maxConcurrent !== null) {
          cfgEntry.maxConcurrent = clampMaxConcurrent(rec.maxConcurrent, defaultMaxConcurrent);
        }
        accounts[trimmed] = cfgEntry;
      }
    }
    return {
      version: POOL_CONFIG_VERSION,
      mode,
      defaultMaxConcurrent,
      requireIndependentEgress,
      enabledAccounts,
      accounts,
    };
  } catch {
    return fallback;
  }
}

export function writePoolConfig(root: string, patch: Partial<AccountPoolConfig>): AccountPoolConfig {
  const prev = readPoolConfig(root);
  const nextRequireIndependent =
    patch.requireIndependentEgress !== undefined
      ? Boolean(patch.requireIndependentEgress)
      : Boolean(prev.requireIndependentEgress);
  const nextEnabledAccounts: string[] | null =
    patch.enabledAccounts === undefined
      ? (prev.enabledAccounts ?? null)
      : patch.enabledAccounts === null
        ? null
        : normalizeEnabledAccountsList(patch.enabledAccounts);
  const next: AccountPoolConfig = {
    version: POOL_CONFIG_VERSION,
    mode: patch.mode === 'pool' ? 'pool' : patch.mode === 'single' ? 'single' : prev.mode,
    defaultMaxConcurrent:
      patch.defaultMaxConcurrent !== undefined
        ? clampMaxConcurrent(patch.defaultMaxConcurrent, prev.defaultMaxConcurrent)
        : prev.defaultMaxConcurrent,
    requireIndependentEgress: nextRequireIndependent,
    enabledAccounts: nextEnabledAccounts,
    accounts: patch.accounts !== undefined ? { ...patch.accounts } : { ...prev.accounts },
  };
  atomicWriteJson0600(accountPoolConfigPath(root), next);
  return next;
}

export function readAccountCooldowns(
  root: string,
  opts: { now?: number; prune?: boolean } = {},
): Record<string, AccountCooldownRecord> {
  const nowMs = opts.now ?? Date.now();
  const prune = opts.prune !== false;
  const p = accountCooldownsPath(root);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
      cooldowns?: Record<string, Partial<AccountCooldownRecord>>;
    } | null;
    const rawMap = parsed?.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {};
    const active: Record<string, AccountCooldownRecord> = {};
    let hadExpired = false;
    for (const [email, rec] of Object.entries(rawMap)) {
      const until = Number(rec?.until || 0);
      if (Number.isFinite(until) && until > nowMs) {
        active[email] = {
          account: String(rec?.account || email),
          until,
          reason: String(rec?.reason || 'concurrency_limit'),
          updatedAt: Number(rec?.updatedAt || 0),
        };
      } else {
        hadExpired = true;
      }
    }
    if (prune && hadExpired) {
      try {
        atomicWriteJson0600(p, { version: POOL_CONFIG_VERSION, cooldowns: active });
      } catch {}
    }
    return active;
  } catch {
    return {};
  }
}

export function setAccountCooldown(
  root: string,
  account: string,
  opts: { durationMs?: number; reason?: string; now?: number } = {},
): AccountCooldownRecord {
  const trimmed = String(account || '').trim();
  if (!trimmed) throw new Error('gem-pool: account is required for cooldown');
  const nowMs = opts.now ?? Date.now();
  const durationMs = Math.max(1000, Number(opts.durationMs ?? POOL_DEFAULT_COOLDOWN_MS) || POOL_DEFAULT_COOLDOWN_MS);
  const current = readAccountCooldowns(root, { now: nowMs, prune: false });
  const record: AccountCooldownRecord = {
    account: trimmed,
    until: nowMs + durationMs,
    reason: String(opts.reason || 'concurrency_limit').slice(0, 300),
    updatedAt: nowMs,
  };
  current[trimmed] = record;
  atomicWriteJson0600(accountCooldownsPath(root), {
    version: POOL_CONFIG_VERSION,
    cooldowns: current,
  });
  return record;
}

export function clearAccountCooldown(root: string, account: string): boolean {
  const trimmed = String(account || '').trim();
  const p = accountCooldownsPath(root);
  if (!trimmed || !existsSync(p)) return false;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
      cooldowns?: Record<string, AccountCooldownRecord>;
    } | null;
    const rawMap = parsed?.cooldowns && typeof parsed.cooldowns === 'object' ? { ...parsed.cooldowns } : {};
    if (!(trimmed in rawMap)) return false;
    delete rawMap[trimmed];
    atomicWriteJson0600(p, { version: POOL_CONFIG_VERSION, cooldowns: rawMap });
    return true;
  } catch {
    return false;
  }
}

export function clearAllAccountCooldowns(root: string): { cleared: string[]; count: number } {
  const p = accountCooldownsPath(root);
  if (!existsSync(p)) return { cleared: [], count: 0 };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
      cooldowns?: Record<string, AccountCooldownRecord>;
    } | null;
    const rawMap = parsed?.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {};
    const cleared = Object.keys(rawMap).sort((a, b) => a.localeCompare(b));
    if (cleared.length === 0) return { cleared: [], count: 0 };
    atomicWriteJson0600(p, { version: POOL_CONFIG_VERSION, cooldowns: {} });
    return { cleared, count: cleared.length };
  } catch {
    return { cleared: [], count: 0 };
  }
}

export function clearCooldowns(
  root: string,
  account?: string | null,
  opts: ScanLeasesOptions = {},
): ClearCooldownsResult {
  const target = typeof account === 'string' ? account.trim() : '';
  if (target) {
    const removed = clearAccountCooldown(root, target);
    return {
      ok: true,
      cleared: removed ? [target] : [],
      count: removed ? 1 : 0,
      status: evaluatePoolStatus(root, opts),
    };
  }
  const res = clearAllAccountCooldowns(root);
  return {
    ok: true,
    cleared: res.cleared,
    count: res.count,
    status: evaluatePoolStatus(root, opts),
  };
}

export function readPoolUsage(root: string): Record<string, number> {
  const p = poolUsagePath(root);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as { lastUsedAt?: Record<string, unknown> } | null;
    const raw = parsed?.lastUsedAt && typeof parsed.lastUsedAt === 'object' ? parsed.lastUsedAt : {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out[k] = n;
    }
    return out;
  } catch {
    return {};
  }
}

export function recordPoolAccountUsed(root: string, account: string, now?: number): number {
  const trimmed = String(account || '').trim();
  if (!trimmed) return 0;
  const ts = now ?? Date.now();
  const usage = readPoolUsage(root);
  usage[trimmed] = ts;
  atomicWriteJson0600(poolUsagePath(root), {
    version: POOL_CONFIG_VERSION,
    lastUsedAt: usage,
  });
  return ts;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

function scanLeaseDirectory(
  dir: string,
  opts: ScanLeasesOptions = {},
): { leases: Array<{ record: PoolLeaseRecord; fileName: string; filePath: string }>; reaped: number } {
  const nowMs = opts.now ?? Date.now();
  const leaseTtlMs = Math.max(1000, Number(opts.leaseTtlMs ?? POOL_DEFAULT_LEASE_TTL_MS) || POOL_DEFAULT_LEASE_TTL_MS);
  const checkPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const reap = opts.reap !== false;

  if (!existsSync(dir)) return { leases: [], reaped: 0 };

  const leases: Array<{ record: PoolLeaseRecord; fileName: string; filePath: string }> = [];
  let reaped = 0;

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { leases: [], reaped: 0 };
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = join(dir, entry.name);

    // Clean up orphaned .tmp files older than TTL
    if (entry.name.includes('.tmp.')) {
      if (reap) {
        try {
          const st = statSync(filePath);
          if (nowMs - st.mtimeMs > leaseTtlMs) {
            if (safeUnlink(filePath)) reaped++;
          }
        } catch {}
      }
      continue;
    }

    if (!entry.name.endsWith('.json')) continue;

    let parsed: Partial<PoolLeaseRecord> | null = null;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PoolLeaseRecord>;
    } catch {
      if (reap) {
        try {
          const st = statSync(filePath);
          if (nowMs - st.mtimeMs > 5000) {
            if (safeUnlink(filePath)) reaped++;
          }
        } catch {}
      }
      continue;
    }

    const pid = Number(parsed?.pid);
    const startedAt = Number(parsed?.startedAt || 0);
    const heartbeatAt = Number(parsed?.heartbeatAt || startedAt || 0);
    const account = typeof parsed?.account === 'string' ? parsed.account.trim() : '';
    const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId : '';
    const turnId = typeof parsed?.turnId === 'string' ? parsed.turnId : '';

    const invalid = !account || !Number.isInteger(pid) || pid <= 0 || !Number.isFinite(heartbeatAt) || heartbeatAt <= 0;
    const deadPid = !invalid && !checkPidAlive(pid);
    const expired = !invalid && nowMs - heartbeatAt > leaseTtlMs;

    if (invalid || deadPid || expired) {
      if (reap && safeUnlink(filePath)) {
        reaped++;
      }
      continue;
    }

    leases.push({
      fileName: entry.name,
      filePath,
      record: {
        account,
        pid,
        sessionId,
        turnId,
        startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : heartbeatAt,
        heartbeatAt,
      },
    });
  }

  leases.sort((a, b) => {
    if (a.record.startedAt !== b.record.startedAt) return a.record.startedAt - b.record.startedAt;
    return a.fileName.localeCompare(b.fileName);
  });

  return { leases, reaped };
}

export function scanAccountLeases(
  root: string,
  account: string,
  opts: ScanLeasesOptions = {},
): { leases: PoolLeaseRecord[]; reaped: number } {
  const dir = accountLeasesDir(root, account);
  const res = scanLeaseDirectory(dir, opts);
  return {
    leases: res.leases.map((x) => x.record),
    reaped: res.reaped,
  };
}

export function scanAllLeases(
  root: string,
  opts: ScanLeasesOptions = {},
): { byAccount: Record<string, PoolLeaseRecord[]>; total: number; reaped: number } {
  const baseDir = leasesRootDir(root);
  const byAccount: Record<string, PoolLeaseRecord[]> = {};
  let total = 0;
  let reaped = 0;
  if (!existsSync(baseDir)) return { byAccount, total, reaped };

  let entries;
  try {
    entries = readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return { byAccount, total, reaped };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subDir = join(baseDir, entry.name);
    const res = scanLeaseDirectory(subDir, opts);
    reaped += res.reaped;
    for (const item of res.leases) {
      const acct = item.record.account;
      if (!byAccount[acct]) byAccount[acct] = [];
      byAccount[acct].push(item.record);
      total++;
    }
  }
  return { byAccount, total, reaped };
}

export function releasePoolLease(filePath: string): boolean {
  liveLeaseFiles.delete(filePath);
  return safeUnlink(filePath);
}

export function acquirePoolLease(root: string, opts: AcquirePoolLeaseOptions): AcquireLeaseResult {
  const account = String(opts.account || '').trim();
  if (!account) throw new Error('gem-pool: account is required to acquire lease');

  const nowFn = opts.now ?? (() => Date.now());
  const nowMs = nowFn();
  const pid = Number.isInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  const turnId = sanitizeTurnId(opts.turnId);
  const leaseTtlMs = Math.max(1000, Number(opts.leaseTtlMs ?? POOL_DEFAULT_LEASE_TTL_MS) || POOL_DEFAULT_LEASE_TTL_MS);
  const heartbeatIntervalMs = Math.max(
    50,
    Number(opts.heartbeatIntervalMs ?? POOL_DEFAULT_LEASE_HEARTBEAT_MS) || POOL_DEFAULT_LEASE_HEARTBEAT_MS,
  );
  const enforceLimit = opts.enforceLimit !== false && opts.maxConcurrent !== undefined;
  const maxConcurrent =
    opts.maxConcurrent !== undefined
      ? clampMaxConcurrent(opts.maxConcurrent, POOL_DEFAULT_MAX_CONCURRENT)
      : POOL_DEFAULT_MAX_CONCURRENT;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;

  const dir = accountLeasesDir(root, account);
  ensureDir0700(leasesRootDir(root));
  ensureDir0700(dir);

  const preScan = scanLeaseDirectory(dir, { now: nowMs, leaseTtlMs, isPidAlive, reap: true });
  if (enforceLimit && preScan.leases.length >= maxConcurrent) {
    return {
      acquired: false,
      reason: 'capacity_reached',
      account,
      activeLeases: preScan.leases.length,
      maxConcurrent,
    };
  }

  const fileName = `${pid}-${turnId}.json`;
  const filePath = join(dir, fileName);
  const record: PoolLeaseRecord = {
    account,
    pid,
    sessionId: String(opts.sessionId || ''),
    turnId,
    startedAt: nowMs,
    heartbeatAt: nowMs,
  };

  atomicWriteJson0600(filePath, record);

  // Optimistic cross-process race check: if concurrent processes oversubscribed maxConcurrent,
  // deterministically keep the earliest maxConcurrent leases and back off if we lost the tie.
  if (enforceLimit) {
    const postScan = scanLeaseDirectory(dir, { now: nowFn(), leaseTtlMs, isPidAlive, reap: true });
    if (postScan.leases.length > maxConcurrent) {
      const rank = postScan.leases.findIndex((item) => item.fileName === fileName);
      if (rank === -1 || rank >= maxConcurrent) {
        safeUnlink(filePath);
        return {
          acquired: false,
          reason: 'capacity_reached',
          account,
          activeLeases: Math.max(maxConcurrent, postScan.leases.length - 1),
          maxConcurrent,
        };
      }
    }
  }

  ensureExitCleanupHook();
  liveLeaseFiles.add(filePath);

  let released = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopHeartbeat = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const refresh = (): boolean => {
    if (released) return false;
    try {
      record.heartbeatAt = nowFn();
      atomicWriteJson0600(filePath, record);
      return true;
    } catch {
      return false;
    }
  };

  const startHeartbeat = (): void => {
    if (released || timer) return;
    timer = setInterval(() => {
      refresh();
    }, heartbeatIntervalMs);
    timer.unref?.();
  };

  const release = (): boolean => {
    if (released) return false;
    released = true;
    stopHeartbeat();
    return releasePoolLease(filePath);
  };

  if (opts.autoHeartbeat !== false) {
    startHeartbeat();
  }

  return {
    acquired: true,
    record,
    filePath,
    refresh,
    release,
    startHeartbeat,
    stopHeartbeat,
  };
}

interface EgressResolution {
  egressId: string | null;
  endpoint: string | null;
  expectedIp: string | null;
  individualError: string | null;
}

function resolveAccountEgressForPool(root: string, egressIdRaw: string | null | undefined): EgressResolution {
  const egressId = typeof egressIdRaw === 'string' ? egressIdRaw.trim() : '';
  if (!egressId) {
    return {
      egressId: null,
      endpoint: null,
      expectedIp: null,
      individualError: 'missing explicit egressId in auth.json',
    };
  }
  let guardCfg: GuardConfig | null = null;
  try {
    guardCfg = loadGuardConfigFor(root, egressId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      egressId,
      endpoint: null,
      expectedIp: null,
      individualError: `egress "${egressId}" invalid in guard.json: ${msg}`,
    };
  }
  if (!guardCfg) {
    return {
      egressId,
      endpoint: null,
      expectedIp: null,
      individualError: `guard.json not found for egress "${egressId}"`,
    };
  }
  const endpoint = `${guardCfg.egress.host}:${guardCfg.egress.port}`;
  const expectedIp = guardCfg.egress.expectedIp;
  return {
    egressId: guardCfg.egress.id,
    endpoint,
    expectedIp,
    individualError: null,
  };
}

const VALID_GUARD_EGRESS_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function sanitizeEgressError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'unknown error');
  return raw
    .replace(/(["']?(?:password|username|token|secret|auth)["']?\s*[:=]\s*["']?)([^"'\s,}]+)/gi, '$1[REDACTED]')
    .slice(0, 300);
}

function readRawGuardDocForEdit(root: string): Record<string, unknown> | null {
  const file = guardConfigPath(root);
  if (!existsSync(file)) return null;
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
    throw new Error('guard.json must be private (chmod 600): ' + file);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('guard.json is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('guard.json must contain a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function normalizeEgressType(raw: unknown): 'http-connect' | 'socks5' {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'http-connect' || val === 'socks5') return val;
  throw new Error(`Invalid egress type "${String(raw)}": expected "http-connect" or "socks5"`);
}

function normalizeEgressPort(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid egress port "${String(raw)}": must be an integer between 1 and 65535`);
  }
  return n;
}

/**
 * Probe an upstream proxy endpoint through a temporary loopback bridge (startBridge + probeIpify)
 * and return its verified literal IPv4 exit IP. Never returns credentials.
 */
export async function probeEgressEndpoint(opts: ProbeEgressOptions): Promise<ProbeEgressResult> {
  const type = normalizeEgressType(opts.type);
  const host = assertLiteralIpv4(String(opts.host || '').trim(), 'host');
  const port = normalizeEgressPort(opts.port);
  const username = typeof opts.username === 'string' ? opts.username : '';
  const password = typeof opts.password === 'string' ? opts.password : '';
  if (type === 'socks5' && (!username || !password)) {
    throw new Error('socks5 egress requires non-empty username and password');
  }
  const bridgeStarter = opts.startBridgeFn ?? startBridge;
  const probeFn = opts.probe ?? ((bridgePort: number) => probeIpify(bridgePort, opts.timeoutMs ?? 15_000));

  let bridge: BridgeHandle | null = null;
  try {
    bridge = await bridgeStarter({
      egress: {
        transport: type,
        host,
        port,
        ...(type === 'socks5' ? { username, password } : {}),
      },
    });
    const rawIp = await probeFn(bridge.port);
    const expectedIp = assertLiteralIpv4(String(rawIp || '').trim(), 'expectedIp');
    return {
      ok: true,
      type,
      host,
      port,
      expectedIp,
    };
  } catch (err) {
    throw new Error(`Egress probe failed for ${type} ${host}:${port}: ${sanitizeEgressError(err)}`);
  } finally {
    if (bridge) {
      try {
        await bridge.close();
      } catch {}
    }
  }
}

/**
 * Probe an existing configured exit in `<root>/private/guard.json` by egressId.
 * Never returns any proxy credentials.
 */
export async function probeConfiguredEgress(
  root: string,
  egressId: string,
  opts: {
    timeoutMs?: number;
    probe?: (bridgePort: number) => Promise<string>;
    startBridgeFn?: (manifest: BridgeManifest, options?: StartBridgeOptions) => Promise<BridgeHandle>;
  } = {},
): Promise<ProbeEgressResult & { egressId: string }> {
  const id = String(egressId || '').trim();
  if (!id) throw new Error('egressId is required');
  const cfg = loadGuardConfigFor(root, id);
  if (!cfg) throw new Error(`Egress "${id}" not found in guard.json`);
  const res = await probeEgressEndpoint({
    type: cfg.egress.transport === 'http-connect' ? 'http-connect' : 'socks5',
    host: cfg.egress.host,
    port: cfg.egress.port,
    username: cfg.egress.username,
    password: cfg.egress.password,
    timeoutMs: opts.timeoutMs,
    probe: opts.probe,
    startBridgeFn: opts.startBridgeFn,
  });
  return { ...res, egressId: cfg.egress.id };
}

/**
 * Add or update a proxy exit entry in `<root>/private/guard.json` (0600 atomic write).
 * Probes the real exit IP via startBridge + probeIpify first; refuses to write if probing fails.
 * Preserves all existing entries, rateLimit, probeAuth, and existing credentials on untouched or updated entries.
 * Returned payload NEVER includes any username, password, probeAuth, or rateLimit secrets.
 */
export async function upsertGuardEgress(
  root: string,
  opts: UpsertGuardEgressOptions,
): Promise<UpsertGuardEgressResult> {
  const egressId = String(opts.egressId || '').trim();
  if (!egressId || !VALID_GUARD_EGRESS_ID_RE.test(egressId)) {
    throw new Error(`Invalid egressId "${String(opts.egressId || '')}": use 1-64 characters [a-zA-Z0-9._-]`);
  }
  const type = normalizeEgressType(opts.type);
  const host = assertLiteralIpv4(String(opts.host || '').trim(), 'host');
  const port = normalizeEgressPort(opts.port);

  const existingDoc = readRawGuardDocForEdit(root);
  const isTopLevelTarget = Boolean(existingDoc && existingDoc.egressId === egressId);
  const existingExits =
    existingDoc && existingDoc.exits && typeof existingDoc.exits === 'object' && !Array.isArray(existingDoc.exits)
      ? (existingDoc.exits as Record<string, Record<string, unknown>>)
      : {};
  const existingEntry: Record<string, unknown> = isTopLevelTarget
    ? (existingDoc as Record<string, unknown>)
    : existingExits[egressId] && typeof existingExits[egressId] === 'object'
      ? existingExits[egressId]
      : {};
  const existed = Boolean(
    isTopLevelTarget || (existingExits[egressId] && typeof existingExits[egressId] === 'object'),
  );

  // Preserve existing credentials when caller omits them on update.
  const effectiveUsername =
    typeof opts.username === 'string' && opts.username.length > 0
      ? opts.username
      : typeof existingEntry.username === 'string'
        ? existingEntry.username
        : '';
  const effectivePassword =
    typeof opts.password === 'string' && opts.password.length > 0
      ? opts.password
      : typeof existingEntry.password === 'string'
        ? existingEntry.password
        : '';

  if (type === 'socks5' && (!effectiveUsername || !effectivePassword)) {
    throw new Error(`socks5 egress "${egressId}" requires username and password`);
  }

  // Probe BEFORE modifying guard.json — fail closed if unreachable!
  const probeRes = await probeEgressEndpoint({
    type,
    host,
    port,
    username: effectiveUsername,
    password: effectivePassword,
    timeoutMs: opts.timeoutMs,
    probe: opts.probe,
    startBridgeFn: opts.startBridgeFn,
  });

  const rawRegion = String(opts.region ?? opts.country ?? existingEntry.country ?? '').trim();
  const country = rawRegion || 'UN';
  const label =
    String(opts.label ?? '').trim() ||
    (rawRegion ? rawRegion : typeof existingEntry.label === 'string' && existingEntry.label.trim() ? existingEntry.label.trim() : egressId);
  const timezone =
    String(opts.tz ?? opts.timezone ?? '').trim() ||
    (typeof existingEntry.timezone === 'string' && existingEntry.timezone.trim() ? existingEntry.timezone.trim() : 'UTC');
  const locale =
    String(opts.locale ?? '').trim() ||
    (typeof existingEntry.locale === 'string' && existingEntry.locale.trim() ? existingEntry.locale.trim() : 'en-US');

  const buildEntryFields = (base: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = {
      ...base,
      transport: type,
      host,
      port,
      expectedIp: probeRes.expectedIp,
      locale,
      timezone,
      country,
      label,
    };
    if (effectiveUsername) {
      next.username = effectiveUsername;
    }
    if (effectivePassword) {
      next.password = effectivePassword;
    }
    return next;
  };

  let nextDoc: Record<string, unknown>;
  if (!existingDoc || typeof existingDoc.egressId !== 'string' || !existingDoc.egressId.trim()) {
    nextDoc = {
      ...(existingDoc || {}),
      egressId,
      ...buildEntryFields(existingDoc || {}),
    };
  } else if (isTopLevelTarget) {
    nextDoc = {
      ...buildEntryFields(existingDoc),
      egressId,
    };
    // Ensure exits and rateLimit are preserved untouched.
    if (existingDoc.exits !== undefined) nextDoc.exits = existingDoc.exits;
    if (existingDoc.rateLimit !== undefined) nextDoc.rateLimit = existingDoc.rateLimit;
  } else {
    const nextExits: Record<string, unknown> = {
      ...existingExits,
      [egressId]: buildEntryFields(existingEntry),
    };
    nextDoc = {
      ...existingDoc,
      exits: nextExits,
    };
  }

  atomicWriteJson0600(guardConfigPath(root), nextDoc);

  const safeList = listConfiguredEgresses(root);
  const safeEgress = safeList.find((e) => e.egressId === egressId) ?? {
    egressId,
    type,
    host,
    port,
    expectedIp: probeRes.expectedIp,
    label,
    country,
    region: country !== 'UN' ? country : label,
    locale,
    tz: timezone,
    isDefault: Boolean(nextDoc.egressId === egressId),
  };

  return {
    ok: true,
    created: !existed,
    probedIp: probeRes.expectedIp,
    egress: safeEgress,
  };
}

/**
 * Update global concurrency pool settings (`defaultMaxConcurrent` and/or `requireIndependentEgress`).
 * When `maxConcurrent` is set globally, all accounts inherit the updated cap unless overridden later.
 */
export function setPoolGlobalSettings(
  root: string,
  opts: {
    maxConcurrent?: number;
    requireIndependentEgress?: boolean;
  } & ScanLeasesOptions = {},
): PoolMutationResult {
  const current = readPoolConfig(root);
  const patch: Partial<AccountPoolConfig> = {};
  if (opts.maxConcurrent !== undefined) {
    const parsedMax = parseStrictMaxConcurrent(opts.maxConcurrent);
    patch.defaultMaxConcurrent = parsedMax;
    const nextAccounts: Record<string, PoolAccountConfig> = {};
    for (const [email, cfg] of Object.entries(current.accounts)) {
      nextAccounts[email] = { enabled: cfg.enabled };
    }
    patch.accounts = nextAccounts;
  }
  if (opts.requireIndependentEgress !== undefined) {
    patch.requireIndependentEgress = Boolean(opts.requireIndependentEgress);
  }
  return savePoolConfig(root, patch, opts);
}

/**
 * Read non-sensitive metadata for all configured exits in `<root>/private/guard.json`.
 * NEVER returns proxy username, password, probeAuth, rateLimit token/ca, or any credentials.
 */
export function listConfiguredEgresses(root: string): SafeEgressSummary[] {
  let ids: string[];
  try {
    ids = guardExitIds(root);
  } catch {
    return [];
  }
  if (!ids.length) return [];

  let defaultId: string | null = null;
  try {
    defaultId = loadGuardConfig(root)?.egress.id ?? null;
  } catch {
    defaultId = null;
  }

  const out: SafeEgressSummary[] = [];
  for (const id of ids) {
    let cfg: GuardConfig | null = null;
    try {
      cfg = loadGuardConfigFor(root, id);
    } catch {
      continue;
    }
    if (!cfg) continue;
    const country = String(cfg.country || 'UN');
    const label = String(cfg.label || cfg.egress.id);
    out.push({
      egressId: String(cfg.egress.id),
      type: cfg.egress.transport === 'http-connect' ? 'http-connect' : 'socks5',
      host: String(cfg.egress.host),
      port: Number(cfg.egress.port),
      expectedIp: String(cfg.egress.expectedIp),
      label,
      country,
      region: country !== 'UN' ? country : label,
      locale: String(cfg.egress.locale || 'en-US'),
      tz: String(cfg.egress.timezone || 'UTC'),
      isDefault: Boolean(defaultId && cfg.egress.id === defaultId),
    });
  }
  return out;
}

function buildSharedEgressGroups(
  entries: Array<{ account: string; egress: EgressResolution }>,
): { groups: SharedEgressGroup[]; notice: string | null } {
  const byEgressId = new Map<string, string[]>();
  const byEndpoint = new Map<string, string[]>();
  const byExpectedIp = new Map<string, string[]>();

  for (const item of entries) {
    if (item.egress.egressId) {
      const list = byEgressId.get(item.egress.egressId) ?? [];
      list.push(item.account);
      byEgressId.set(item.egress.egressId, list);
    }
    if (item.egress.endpoint) {
      const list = byEndpoint.get(item.egress.endpoint) ?? [];
      list.push(item.account);
      byEndpoint.set(item.egress.endpoint, list);
    }
    if (item.egress.expectedIp) {
      const list = byExpectedIp.get(item.egress.expectedIp) ?? [];
      list.push(item.account);
      byExpectedIp.set(item.egress.expectedIp, list);
    }
  }

  const groups: SharedEgressGroup[] = [];
  const coveredAccountSets = new Set<string>();

  for (const [key, list] of byEgressId.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.localeCompare(b));
    coveredAccountSets.add(sorted.join('|'));
    groups.push({
      reason: 'shared_egress_id',
      key,
      accounts: sorted,
      detail: `${sorted.join('、')} 共用出口 ${key}`,
    });
  }

  for (const [key, list] of byEndpoint.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.localeCompare(b));
    const sig = sorted.join('|');
    if (coveredAccountSets.has(sig)) continue;
    coveredAccountSets.add(sig);
    groups.push({
      reason: 'shared_endpoint',
      key,
      accounts: sorted,
      detail: `${sorted.join('、')} 共用代理地址 ${key}`,
    });
  }

  for (const [key, list] of byExpectedIp.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.localeCompare(b));
    const sig = sorted.join('|');
    if (coveredAccountSets.has(sig)) continue;
    coveredAccountSets.add(sig);
    groups.push({
      reason: 'shared_expected_ip',
      key,
      accounts: sorted,
      detail: `${sorted.join('、')} 共用出口 IP ${key}`,
    });
  }

  const notice = groups.length > 0 ? groups.map((g) => g.detail).join('；') : null;
  return { groups, notice };
}

/**
 * Validate a proposed multi-account pool selection before saving.
 * Always enforces fail-closed per-account checks:
 *  - non-empty selection (>= 1 account)
 *  - every selected account has valid auth.json
 *  - every selected account binds an explicit, valid egress in guard.json (no bare/direct relay)
 * Only blocks shared egressId / proxy host:port / expectedIp when `requireIndependentEgress === true`.
 */
export function validatePoolSelection(
  root: string,
  rawAccounts: Iterable<string>,
  opts: { requireIndependentEgress?: boolean } = {},
): PoolSelectionValidation {
  const requireIndependentEgress =
    opts.requireIndependentEgress !== undefined
      ? Boolean(opts.requireIndependentEgress)
      : Boolean(readPoolConfig(root).requireIndependentEgress);
  const authAccounts = listGemAccounts(root);
  const authByAccount = new Map<string, GemAccountSummary>();
  for (const a of authAccounts) {
    authByAccount.set(a.account, a);
  }

  const accounts = normalizeEnabledAccountsList(rawAccounts, authByAccount.keys());
  const errors: string[] = [];
  const conflicts: PoolEgressConflict[] = [];
  const invalidAccounts: Array<{ account: string; reason: string }> = [];

  if (accounts.length === 0) {
    errors.push('At least 1 account must be selected for concurrency pool (empty list is not allowed)');
    return {
      ok: false,
      accounts,
      requireIndependentEgress,
      errors,
      conflicts,
      sharedEgressGroups: [],
      sharedEgressNotice: null,
      invalidAccounts,
    };
  }

  const resolved: Array<{ account: string; egress: EgressResolution }> = [];
  for (const account of accounts) {
    const auth = authByAccount.get(account) ?? null;
    if (!auth) {
      const reason = 'account not authenticated (missing auth.json)';
      invalidAccounts.push({ account, reason });
      errors.push(`${account}: ${reason}`);
      continue;
    }
    const egress = resolveAccountEgressForPool(root, auth.egressId);
    if (egress.individualError) {
      invalidAccounts.push({ account, reason: egress.individualError });
      errors.push(`${account}: ${egress.individualError}`);
      continue;
    }
    resolved.push({ account, egress });
  }

  const { groups: sharedEgressGroups, notice: sharedEgressNotice } = buildSharedEgressGroups(resolved);

  if (requireIndependentEgress) {
    for (let i = 0; i < resolved.length; i++) {
      for (let j = i + 1; j < resolved.length; j++) {
        const a = resolved[i];
        const b = resolved[j];
        if (a.egress.egressId && a.egress.egressId === b.egress.egressId) {
          const detail = `shared egressId "${a.egress.egressId}" between ${a.account} and ${b.account}`;
          conflicts.push({ accounts: [a.account, b.account], reason: 'shared_egress_id', detail });
          errors.push(detail);
        } else if (a.egress.endpoint && a.egress.endpoint === b.egress.endpoint) {
          const detail = `shared proxy endpoint ${a.egress.endpoint} between ${a.account} and ${b.account}`;
          conflicts.push({ accounts: [a.account, b.account], reason: 'shared_endpoint', detail });
          errors.push(detail);
        } else if (a.egress.expectedIp && a.egress.expectedIp === b.egress.expectedIp) {
          const detail = `shared expectedIp ${a.egress.expectedIp} between ${a.account} and ${b.account}`;
          conflicts.push({ accounts: [a.account, b.account], reason: 'shared_expected_ip', detail });
          errors.push(detail);
        }
      }
    }
  }

  return {
    ok: errors.length === 0 && conflicts.length === 0 && invalidAccounts.length === 0,
    accounts,
    requireIndependentEgress,
    errors,
    conflicts,
    sharedEgressGroups,
    sharedEgressNotice,
    invalidAccounts,
  };
}

export function evaluatePoolStatus(root: string, opts: EvaluatePoolOptions = {}): PoolStatusSnapshot {
  const nowMs = opts.now ?? Date.now();
  const config = opts.configOverride ?? readPoolConfig(root);
  const activeAccount = readActiveAccount(root);
  const authAccounts = listGemAccounts(root);
  const configuredEgresses = listConfiguredEgresses(root);
  const authMap = new Map<string, GemAccountSummary>();
  for (const a of authAccounts) {
    authMap.set(a.account, a);
  }

  const normalizedWhitelist: string[] | null = Array.isArray(config.enabledAccounts)
    ? normalizeEnabledAccountsList(config.enabledAccounts, authMap.keys())
    : null;
  const whitelistSet: Set<string> | null = normalizedWhitelist !== null ? new Set(normalizedWhitelist) : null;

  const allEmails = new Set<string>([
    ...authMap.keys(),
    ...Object.keys(config.accounts || {}),
    ...(normalizedWhitelist ?? []),
  ]);
  const sortedEmails = [...allEmails].sort((a, b) => a.localeCompare(b));

  const leaseScan = scanAllLeases(root, opts);
  const cooldowns = readAccountCooldowns(root, { now: nowMs, prune: true });
  const usage = readPoolUsage(root);

  // First pass: resolve each account's auth + individual egress
  interface DraftEntry {
    account: string;
    auth: GemAccountSummary | null;
    enabled: boolean;
    maxConcurrent: number;
    egress: EgressResolution;
  }

  const drafts: DraftEntry[] = sortedEmails.map((email) => {
    const auth = authMap.get(email) ?? null;
    const cfg = config.accounts[email];
    const enabled =
      whitelistSet !== null
        ? whitelistSet.has(email)
        : cfg !== undefined
          ? cfg.enabled !== false
          : true;
    const maxConcurrent = clampMaxConcurrent(cfg?.maxConcurrent, config.defaultMaxConcurrent);
    const egress = auth
      ? resolveAccountEgressForPool(root, auth.egressId)
      : {
          egressId: null,
          endpoint: null,
          expectedIp: null,
          individualError: 'account not authenticated',
        };
    return { account: email, auth, enabled, maxConcurrent, egress };
  });

  const requireIndependentEgress = Boolean(config.requireIndependentEgress === true);

  // Second pass: detect shared egressId / proxy host:port / expectedIp among ENABLED accounts
  const byEgressId = new Map<string, string[]>();
  const byEndpoint = new Map<string, string[]>();
  const byExpectedIp = new Map<string, string[]>();
  const enabledValidEntries: Array<{ account: string; egress: EgressResolution }> = [];

  for (const d of drafts) {
    if (!d.enabled || !d.auth || d.egress.individualError) continue;
    enabledValidEntries.push({ account: d.account, egress: d.egress });
    if (d.egress.egressId) {
      const list = byEgressId.get(d.egress.egressId) ?? [];
      list.push(d.account);
      byEgressId.set(d.egress.egressId, list);
    }
    if (d.egress.endpoint) {
      const list = byEndpoint.get(d.egress.endpoint) ?? [];
      list.push(d.account);
      byEndpoint.set(d.egress.endpoint, list);
    }
    if (d.egress.expectedIp) {
      const list = byExpectedIp.get(d.egress.expectedIp) ?? [];
      list.push(d.account);
      byExpectedIp.set(d.egress.expectedIp, list);
    }
  }

  const { groups: sharedEgressGroups, notice: sharedEgressNotice } = buildSharedEgressGroups(enabledValidEntries);

  const warnings: string[] = [];
  const accounts: PoolAccountStatus[] = [];
  let totalCapacity = 0;
  let enabledCount = 0;
  let eligibleCount = 0;

  for (const d of drafts) {
    const egressErrors: string[] = [];
    const ineligibleReasons: string[] = [];

    if (!d.auth) {
      egressErrors.push('account not authenticated');
    } else if (d.egress.individualError) {
      egressErrors.push(d.egress.individualError);
    }

    if (d.enabled) {
      enabledCount++;
      if (requireIndependentEgress && d.auth && !d.egress.individualError) {
        const sameId = (d.egress.egressId ? byEgressId.get(d.egress.egressId) : null) ?? [];
        const otherSameId = sameId.filter((e) => e !== d.account);
        if (otherSameId.length > 0) {
          egressErrors.push(`shared egressId "${d.egress.egressId}" with ${otherSameId.join(', ')}`);
        }

        const sameEndpoint = (d.egress.endpoint ? byEndpoint.get(d.egress.endpoint) : null) ?? [];
        const otherSameEndpoint = sameEndpoint.filter((e) => e !== d.account && !otherSameId.includes(e));
        if (otherSameEndpoint.length > 0) {
          egressErrors.push(`shared proxy endpoint ${d.egress.endpoint} with ${otherSameEndpoint.join(', ')}`);
        }

        const sameIp = (d.egress.expectedIp ? byExpectedIp.get(d.egress.expectedIp) : null) ?? [];
        const otherSameIp = sameIp.filter((e) => e !== d.account && !otherSameId.includes(e));
        if (otherSameIp.length > 0) {
          egressErrors.push(`shared expectedIp ${d.egress.expectedIp} with ${otherSameIp.join(', ')}`);
        }
      }
      ineligibleReasons.push(...egressErrors);
    } else {
      ineligibleReasons.push('disabled in pool config');
    }

    const independentEgress: IndependentEgressCheck = {
      ok: egressErrors.length === 0,
      reason: egressErrors.length > 0 ? egressErrors.join('; ') : null,
      egressId: d.egress.egressId,
      endpoint: d.egress.endpoint,
      expectedIp: d.egress.expectedIp,
    };

    const eligible = d.enabled && Boolean(d.auth) && independentEgress.ok;
    if (eligible) {
      eligibleCount++;
      totalCapacity += d.maxConcurrent;
    } else if (d.enabled && ineligibleReasons.length > 0) {
      warnings.push(`${d.account}: ineligible (${ineligibleReasons.join('; ')})`);
    }

    const leases = leaseScan.byAccount[d.account] ?? [];
    const cd = cooldowns[d.account] ?? null;
    const cooldownRemainingMs = cd && cd.until > nowMs ? cd.until - nowMs : 0;

    accounts.push({
      account: d.account,
      enabled: d.enabled,
      eligible,
      ineligibleReasons,
      egressId: d.egress.egressId,
      endpoint: d.egress.endpoint,
      expectedIp: d.egress.expectedIp,
      independentEgress,
      activeLeases: leases.length,
      leases,
      maxConcurrent: d.maxConcurrent,
      cooldownUntil: cooldownRemainingMs > 0 ? cd!.until : null,
      cooldownRemainingMs,
      cooldownReason: cooldownRemainingMs > 0 ? cd!.reason : null,
      lastUsedAt: usage[d.account] ?? 0,
      active: Boolean(activeAccount && d.account === activeAccount),
      hasRefreshToken: Boolean(d.auth?.hasRefreshToken),
      expiresAt: Number(d.auth?.expiresAt || 0),
    });
  }

  return {
    mode: config.mode,
    defaultMaxConcurrent: config.defaultMaxConcurrent,
    requireIndependentEgress,
    activeAccount,
    enabledAccounts: normalizedWhitelist,
    configuredEgresses,
    sharedEgressGroups,
    sharedEgressNotice,
    totalActiveLeases: leaseScan.total,
    totalCapacity,
    enabledCount,
    eligibleCount,
    reapedLeases: leaseScan.reaped,
    accounts,
    warnings,
    evaluatedAt: nowMs,
  };
}

export function selectPoolAccount(
  root: string,
  opts: SelectPoolAccountOptions = {},
): { selected: PoolAccountStatus | null; status: PoolStatusSnapshot; reason: string | null } {
  const status = evaluatePoolStatus(root, opts);
  const excluded = new Set<string>(opts.excludeAccounts ? [...opts.excludeAccounts] : []);

  const candidates = status.accounts.filter(
    (a) =>
      a.enabled &&
      a.eligible &&
      !excluded.has(a.account) &&
      a.cooldownRemainingMs <= 0 &&
      a.activeLeases < a.maxConcurrent,
  );

  if (candidates.length === 0) {
    let reason = 'no eligible accounts available in pool';
    if (status.eligibleCount === 0) {
      reason =
        status.warnings.length > 0
          ? `no eligible accounts with independent egress (${status.warnings.join('; ')})`
          : 'no eligible accounts configured with independent egress';
    } else {
      const remaining = status.accounts.filter((a) => a.enabled && a.eligible && !excluded.has(a.account));
      if (remaining.length === 0) {
        reason = 'all eligible pool accounts have been tried or excluded';
      } else if (remaining.every((a) => a.cooldownRemainingMs > 0)) {
        const soonest = Math.min(...remaining.map((a) => a.cooldownRemainingMs));
        reason = `all eligible pool accounts are cooling down (next available in ${Math.ceil(soonest / 1000)}s)`;
      } else {
        reason = `all eligible pool accounts reached concurrency limit (${status.totalActiveLeases}/${status.totalCapacity})`;
      }
    }
    return { selected: null, status, reason };
  }

  candidates.sort((a, b) => {
    if (a.activeLeases !== b.activeLeases) return a.activeLeases - b.activeLeases;
    if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
    return a.account.localeCompare(b.account);
  });

  return { selected: candidates[0], status, reason: null };
}

export function savePoolConfig(
  root: string,
  patch: Partial<AccountPoolConfig>,
  opts: ScanLeasesOptions = {},
): PoolMutationResult {
  const current = readPoolConfig(root);
  const nextMode: PoolMode =
    patch.mode === 'pool' ? 'pool' : patch.mode === 'single' ? 'single' : current.mode;
  const nextRequireIndependent =
    patch.requireIndependentEgress !== undefined
      ? Boolean(patch.requireIndependentEgress)
      : Boolean(current.requireIndependentEgress);

  let nextEnabledAccounts: string[] | null =
    patch.enabledAccounts === undefined ? (current.enabledAccounts ?? null) : patch.enabledAccounts;
  let validation: PoolSelectionValidation | undefined;

  if (Array.isArray(nextEnabledAccounts)) {
    validation = validatePoolSelection(root, nextEnabledAccounts, {
      requireIndependentEgress: nextRequireIndependent,
    });
    if (!validation.ok) {
      return {
        ok: false,
        error: `Pool selection validation failed: ${validation.errors.join('; ')}`,
        warnings: validation.errors,
        conflicts: validation.conflicts,
        validation,
        status: evaluatePoolStatus(root, opts),
      };
    }
    nextEnabledAccounts = validation.accounts;
  }

  const nextAccounts: Record<string, PoolAccountConfig> =
    patch.accounts !== undefined ? { ...patch.accounts } : { ...current.accounts };
  if (Array.isArray(nextEnabledAccounts)) {
    const selectedSet = new Set(nextEnabledAccounts);
    for (const email of nextEnabledAccounts) {
      const existing = nextAccounts[email];
      nextAccounts[email] = {
        enabled: true,
        ...(existing?.maxConcurrent !== undefined ? { maxConcurrent: existing.maxConcurrent } : {}),
      };
    }
    for (const [email, cfg] of Object.entries(nextAccounts)) {
      if (!selectedSet.has(email)) {
        nextAccounts[email] = { ...cfg, enabled: false };
      }
    }
  }

  const candidateConfig: AccountPoolConfig = {
    version: POOL_CONFIG_VERSION,
    mode: nextMode,
    defaultMaxConcurrent:
      patch.defaultMaxConcurrent !== undefined
        ? clampMaxConcurrent(patch.defaultMaxConcurrent, current.defaultMaxConcurrent)
        : current.defaultMaxConcurrent,
    requireIndependentEgress: nextRequireIndependent,
    enabledAccounts: nextEnabledAccounts,
    accounts: nextAccounts,
  };

  const preview = evaluatePoolStatus(root, { ...opts, configOverride: candidateConfig });
  if (nextMode === 'pool' && preview.eligibleCount === 0) {
    const requirementLabel = nextRequireIndependent ? 'independent egress' : 'valid guard.json egress';
    const detail =
      preview.warnings.length > 0
        ? preview.warnings.join('; ')
        : `no authenticated accounts with ${requirementLabel} configured in guard.json`;
    return {
      ok: false,
      error: `Cannot enable pool mode: zero eligible accounts satisfy ${requirementLabel} requirement (${detail})`,
      warnings: preview.warnings,
      ...(validation ? { validation, conflicts: validation.conflicts } : {}),
      status: evaluatePoolStatus(root, opts),
    };
  }

  writePoolConfig(root, candidateConfig);
  const status = evaluatePoolStatus(root, opts);
  return {
    ok: true,
    warnings: status.warnings,
    ...(validation ? { validation, conflicts: validation.conflicts } : {}),
    status,
  };
}

export function setPoolEnabledAccounts(
  root: string,
  accounts: string[] | null,
  opts: { mode?: PoolMode; requireIndependentEgress?: boolean } & ScanLeasesOptions = {},
): PoolMutationResult {
  return savePoolConfig(
    root,
    {
      enabledAccounts: accounts,
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.requireIndependentEgress !== undefined
        ? { requireIndependentEgress: opts.requireIndependentEgress }
        : {}),
    },
    opts,
  );
}

export function enablePoolMode(
  root: string,
  opts: ScanLeasesOptions & { accounts?: string[] | null; requireIndependentEgress?: boolean } = {},
): PoolMutationResult {
  return savePoolConfig(
    root,
    {
      mode: 'pool',
      ...(opts.accounts !== undefined ? { enabledAccounts: opts.accounts } : {}),
      ...(opts.requireIndependentEgress !== undefined
        ? { requireIndependentEgress: opts.requireIndependentEgress }
        : {}),
    },
    opts,
  );
}

export function disablePoolMode(root: string, opts: ScanLeasesOptions = {}): { ok: true; status: PoolStatusSnapshot } {
  writePoolConfig(root, { mode: 'single' });
  return {
    ok: true,
    status: evaluatePoolStatus(root, opts),
  };
}

export function setPoolAccountConfig(
  root: string,
  email: string,
  opts: {
    maxConcurrent?: number;
    enabled?: boolean;
  } & ScanLeasesOptions = {},
): PoolMutationResult {
  const target = String(email || '').trim();
  if (!target) {
    return {
      ok: false,
      error: 'Account email is required',
      warnings: [],
      status: evaluatePoolStatus(root, opts),
    };
  }

  const current = readPoolConfig(root);
  const existing = current.accounts[target];
  const currentlyInWhitelist =
    Array.isArray(current.enabledAccounts) ? current.enabledAccounts.includes(target) : null;
  const nextEnabled =
    opts.enabled !== undefined
      ? Boolean(opts.enabled)
      : currentlyInWhitelist !== null
        ? currentlyInWhitelist
        : existing
          ? existing.enabled
          : true;

  let nextMax: number | undefined = existing?.maxConcurrent;
  if (opts.maxConcurrent !== undefined) {
    nextMax = parseStrictMaxConcurrent(opts.maxConcurrent);
  } else if (nextMax === undefined) {
    nextMax = current.defaultMaxConcurrent;
  }

  const auth = readGemAuth(root, target);
  if (nextEnabled && !auth?.account) {
    return {
      ok: false,
      error: `Account not found: ${target}`,
      warnings: [],
      status: evaluatePoolStatus(root, opts),
    };
  }

  let nextEnabledAccounts: string[] | null = current.enabledAccounts ?? null;
  if (Array.isArray(nextEnabledAccounts)) {
    if (nextEnabled) {
      nextEnabledAccounts = normalizeEnabledAccountsList([...nextEnabledAccounts, target]);
    } else {
      nextEnabledAccounts = nextEnabledAccounts.filter((a) => a !== target);
    }
  }

  const candidateConfig: AccountPoolConfig = {
    ...current,
    enabledAccounts: nextEnabledAccounts,
    accounts: {
      ...current.accounts,
      [target]: {
        enabled: nextEnabled,
        maxConcurrent: nextMax,
      },
    },
  };

  const preview = evaluatePoolStatus(root, { ...opts, configOverride: candidateConfig });
  const targetStatus = preview.accounts.find((a) => a.account === target);

  // Never silently admit an account that violates independent egress into the enabled pool.
  if (nextEnabled && (!targetStatus || !targetStatus.eligible)) {
    const reason =
      targetStatus?.ineligibleReasons.join('; ') || 'independent egress validation failed';
    return {
      ok: false,
      error: `Cannot enable ${target} in pool: ${reason}`,
      warnings: preview.warnings,
      account: targetStatus,
      status: evaluatePoolStatus(root, opts),
    };
  }

  writePoolConfig(root, {
    accounts: candidateConfig.accounts,
    enabledAccounts: candidateConfig.enabledAccounts,
  });
  const finalStatus = evaluatePoolStatus(root, opts);
  const finalAccount = finalStatus.accounts.find((a) => a.account === target);
  return {
    ok: true,
    warnings: finalStatus.warnings,
    account: finalAccount,
    status: finalStatus,
  };
}

/**
 * Detect upstream Janus concurrency cap / 15-task limit / RESOURCE_EXHAUSTED / HTTP 429 errors
 * eligible for first-turn automatic overflow + short cooldown.
 */
export function isJanusConcurrencyLimitError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: unknown }).message || '')
          : String(err || '');
  if (!msg) return false;
  return (
    /\bRESOURCE_EXHAUSTED\b/i.test(msg) ||
    /\bgrpc[-_ ]?status\s*[:=]\s*8\b/i.test(msg) ||
    /\b(?:http\s*)?429\b/i.test(msg) ||
    /\btoo\s+many\s+requests\b/i.test(msg) ||
    /\b(?:max(?:imum)?|exceed(?:ed)?|reached|hit|limit)\b.{0,40}\b(?:15|concurrent|active\s+tasks?)\b/i.test(msg) ||
    /\b(?:concurrent|active\s+tasks?|parallel\s+tasks?)\b.{0,40}\b(?:limit|cap|exceeded|maximum|15|reached)\b/i.test(msg) ||
    /\b15\s*(?:concurrent|active|simultaneous)?\s*(?:tasks?|sessions?|requests?)\b/i.test(msg) ||
    /并发上限|并发限制|并发数超限|15\s*(?:个|条|项)?(?:任务|并发|会话)/i.test(msg) ||
    /\brate[\s_-]*limit(?:ed|s)?\b/i.test(msg)
  );
}
