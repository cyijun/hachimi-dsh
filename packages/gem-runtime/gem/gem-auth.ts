// Per-account OAuth2 authentication for Hachimi's Janus (Gemini) CLI/Author.
// - Uses Gemini.app (Janus) official desktop OAuth2 client config stored in <root>/private/gem-oauth-client.json (0600).
// - Default initial login uses standalone RFC 8252 S256 PKCE (loopback browser redirect or --no-browser paste),
//   with zero orangeFinger/Playwright dependency.
// - Optional legacy login via orangeFinger profile cookies remains available behind `--legacy-orangefinger`.
// - Token exchange & refreshes run headlessly via https://www.googleapis.com/oauth2/v4/token through the
//   account's locked Hachimi exit bridge (startBridge + createGuard, fail-closed).
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import {
  resolveOdonutBin,
  resolveOrangeFingerDir,
  resolvePlaywrightModulePath,
} from '../config.ts';
import { guardExitIds, loadGuardConfig, loadGuardConfigFor } from '../guard-config.ts';
import {
  httpsRequestViaProxy,
  JANUS_HTTP_USER_AGENT,
  openLockedEgress,
  type LockedEgressHandle,
} from './gem-rpc.ts';

const getOdonutBin = (): string => resolveOdonutBin();
const getOrangeFingerDir = (): string => resolveOrangeFingerDir();

export interface OAuthClientConfig {
  client_id: string;
  client_secret: string;
  auth_uri: string;
  token_uri: string;
  scopes: string[];
  [key: string]: unknown;
}

export interface GemAuthRecord {
  account: string;
  profileId?: string;
  egressId?: string | null;
  deviceId?: string;
  clientInstanceId?: string;
  access_token: string;
  refresh_token: string;
  token_type?: string;
  scope?: string;
  expires_at: number;
  updated_at?: number;
  tosAccepted?: boolean;
  tosVersion?: number | string;
  [key: string]: unknown;
}

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
}

export interface LoginViaOrangeFingerOptions {
  root: string;
  account: string;
  profileId: string;
  egressId?: string | null;
  scopes?: string[] | null;
  timeoutMs?: number;
}

export interface LoginViaOrangeFingerResult {
  ok: true;
  account: string;
  profileId: string;
  egressId: string | null | undefined;
  exitIp: string;
  deviceId: string;
  hasRefreshToken: boolean;
  expiresAt: number;
}

export interface PkceTokenExchangeParams {
  tokenUri: string;
  params: Record<string, string>;
  egress: LockedEgressHandle | null;
  signal?: AbortSignal | null;
}

export type PkceFetchTokenFn = (req: PkceTokenExchangeParams) => Promise<OAuthTokenResponse>;

export interface LoginViaPkceOptions {
  root: string;
  account: string;
  egressId?: string | null;
  scopes?: string[] | null;
  noBrowser?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal | null;
  callbackPort?: number;
  fetchToken?: PkceFetchTokenFn;
  openEgress?: typeof openLockedEgress;
  openUrl?: (url: string) => void | Promise<void>;
  promptInput?: (prompt: string) => Promise<string>;
  onOutput?: (line: string) => void;
}

export interface LoginViaPkceResult {
  ok: true;
  mode: 'pkce-browser' | 'pkce-no-browser';
  account: string;
  egressId: string | null | undefined;
  exitIp: string;
  deviceId: string;
  hasRefreshToken: boolean;
  expiresAt: number;
}

export interface GemAccountSummary {
  account: string;
  profileId?: string;
  egressId?: string | null;
  deviceId?: string;
  hasRefreshToken: boolean;
  tosAccepted: boolean;
  expiresAt: number;
  active: boolean;
}

export interface ActiveAccountRecord {
  account: string;
  updatedAt: number;
}

export interface RemoveGemAccountResult {
  removed: boolean;
  clearedActive: boolean;
  account: string;
}

export interface SetGemAccountEgressResult {
  ok: true;
  account: string;
  previousEgressId: string | null;
  egressId: string;
}

export interface ResolveGemAccountOptions {
  explicitAccount?: string | null;
  configAccount?: string | null;
  envAccount?: string | null;
}

export interface GetAccessTokenOptions {
  root: string;
  account: string;
  egressId?: string | null;
  egress?: LockedEgressHandle | null;
  forceRefresh?: boolean;
  signal?: AbortSignal | null;
}

export interface AccessTokenResult {
  accessToken: string;
  auth: GemAuthRecord;
}

interface RawExportedCookie {
  name?: string;
  value?: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  expirationDate?: number;
}

interface PlaywrightCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

interface PlaywrightLocator {
  first(): PlaywrightLocator;
  filter(opts: { hasText: RegExp }): PlaywrightLocator;
  isVisible(): Promise<boolean>;
  click(): Promise<void>;
}

interface PlaywrightPage {
  on(event: 'request', listener: (req: { url(): string }) => void): void;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  locator(selector: string): PlaywrightLocator;
  url(): string;
}

interface PlaywrightContext {
  addCookies(cookies: PlaywrightCookie[]): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
}

interface PlaywrightBrowser {
  newContext(opts: { userAgent: string; viewport: { width: number; height: number } }): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  chromium: {
    launch(opts: {
      headless: boolean;
      proxy: { server: string; bypass: string };
      args: string[];
      executablePath?: string;
    }): Promise<PlaywrightBrowser>;
  };
}

interface CdpPendingEntry {
  res: (value: unknown) => void;
  rej: (err: Error) => void;
  t: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function base64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function oauthClientConfigPath(root: string): string {
  return join(root, 'private', 'gem-oauth-client.json');
}

export function loadOAuthClientConfig(root: string): OAuthClientConfig {
  const p = oauthClientConfigPath(root);
  if (!existsSync(p)) {
    throw new Error(`Missing Janus OAuth client config: ${p}`);
  }
  return JSON.parse(readFileSync(p, 'utf8')) as OAuthClientConfig;
}

export function gemHomeOf(root: string, account: string): string {
  const raw = String(account || '').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw === '.' || raw === '..') {
    throw new Error('gem-auth: invalid account');
  }
  const safe = raw.replace(/[^a-zA-Z0-9._@-]/g, '_');
  if (!safe || safe === '.' || safe === '..') throw new Error('gem-auth: account is required');
  return join(root, 'private', 'gem-homes', safe);
}

export function gemAuthPath(root: string, account: string): string {
  return join(gemHomeOf(root, account), 'auth.json');
}

export function readGemAuth(root: string, account: string): GemAuthRecord | null {
  try {
    const p = gemAuthPath(root, account);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8')) as GemAuthRecord;
  } catch {
    return null;
  }
}

function atomicWriteJson0600(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, filePath);
}

export function writeGemAuth(root: string, account: string, doc: GemAuthRecord): void {
  atomicWriteJson0600(gemAuthPath(root, account), doc);
}

export function activeAccountPath(root: string): string {
  return join(root, 'state', 'active-account.json');
}

export function readActiveAccount(root: string): string | null {
  const p = activeAccountPath(root);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<ActiveAccountRecord> | null;
    if (parsed && typeof parsed.account === 'string' && parsed.account.trim()) {
      return parsed.account.trim();
    }
  } catch {}
  return null;
}

export function clearActiveAccount(root: string): boolean {
  const p = activeAccountPath(root);
  if (!existsSync(p)) return false;
  unlinkSync(p);
  return true;
}

export function writeActiveAccount(root: string, account: string | null): void {
  const trimmed = String(account ?? '').trim();
  if (!trimmed) {
    clearActiveAccount(root);
    return;
  }
  const record: ActiveAccountRecord = {
    account: trimmed,
    updatedAt: Date.now(),
  };
  atomicWriteJson0600(activeAccountPath(root), record);
}

export function listGemAccounts(root: string): GemAccountSummary[] {
  const dir = join(root, 'private', 'gem-homes');
  if (!existsSync(dir)) return [];
  const active = readActiveAccount(root);
  const out: GemAccountSummary[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const auth = readGemAuth(root, entry.name);
    if (!auth?.account) continue;
    out.push({
      account: auth.account,
      profileId: auth.profileId,
      egressId: auth.egressId,
      deviceId: auth.deviceId,
      hasRefreshToken: Boolean(auth.refresh_token),
      tosAccepted: Boolean(auth.tosAccepted),
      expiresAt: Number(auth.expires_at || 0),
      active: Boolean(active && auth.account === active),
    });
  }
  return out.sort((a, b) => a.account.localeCompare(b.account));
}

export function resolveGemAccount(
  root: string,
  options: ResolveGemAccountOptions = {},
): string | null {
  const explicit = String(options.explicitAccount || '').trim();
  if (explicit) return explicit;
  const active = readActiveAccount(root);
  if (active) return active;
  const cfgAcct = String(options.configAccount || '').trim();
  if (cfgAcct) return cfgAcct;
  const envRaw = options.envAccount !== undefined ? options.envAccount : process.env.HACHIMI_ACCOUNT;
  const envAcct = String(envRaw || '').trim();
  if (envAcct) return envAcct;
  const first = listGemAccounts(root)[0];
  return first?.account || null;
}

export function removeGemAccount(root: string, account: string): RemoveGemAccountResult {
  const raw = String(account || '').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw === '.' || raw === '..') {
    throw new Error(`Invalid account name: ${account}`);
  }
  const homesDir = resolve(root, 'private', 'gem-homes');
  const targetDir = resolve(gemHomeOf(root, raw));
  const rel = relative(homesDir, targetDir);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.includes(sep)) {
    throw new Error(`Refusing to delete path outside gem-homes: ${account}`);
  }
  let removed = false;
  if (existsSync(targetDir)) {
    const st = lstatSync(targetDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to delete symlinked account directory: ${account}`);
    }
    const realHomes = realpathSync(homesDir);
    const realTarget = realpathSync(targetDir);
    if (!realTarget.startsWith(realHomes + sep)) {
      throw new Error(`Refusing to delete resolved path outside gem-homes: ${account}`);
    }
    rmSync(targetDir, { recursive: true, force: true });
    removed = true;
  }
  let clearedActive = false;
  const active = readActiveAccount(root);
  if (active && active === raw) {
    clearedActive = clearActiveAccount(root);
  }
  return { removed, clearedActive, account: raw };
}

/**
 * Rebind an authenticated account's `egressId` in `<root>/private/gem-homes/<account>/auth.json`
 * using 0600 atomic write. Validates that both the account's auth.json and the target egressId
 * in guard.json exist. Preserves all existing token/device fields and NEVER returns any token.
 */
export function setGemAccountEgress(
  root: string,
  account: string,
  egressId: string,
): SetGemAccountEgressResult {
  const acct = String(account || '').trim();
  if (!acct) {
    throw new Error('gem-auth: account is required');
  }
  const targetEgress = String(egressId || '').trim();
  if (!targetEgress) {
    throw new Error('gem-auth: egressId is required');
  }
  const existing = readGemAuth(root, acct);
  if (!existing?.account) {
    throw new Error(`Account not found: ${acct}`);
  }
  const configuredIds = guardExitIds(root);
  if (!configuredIds.includes(targetEgress)) {
    throw new Error(`Egress "${targetEgress}" is not configured in guard.json`);
  }
  const guardCfg = loadGuardConfigFor(root, targetEgress);
  if (!guardCfg) {
    throw new Error(`Egress "${targetEgress}" could not be loaded from guard.json`);
  }
  const previousEgressId = typeof existing.egressId === 'string' && existing.egressId.trim()
    ? existing.egressId.trim()
    : null;
  const updated: GemAuthRecord = {
    ...existing,
    egressId: guardCfg.egress.id,
    updated_at: Date.now(),
  };
  writeGemAuth(root, existing.account, updated);
  return {
    ok: true,
    account: existing.account,
    previousEgressId,
    egressId: guardCfg.egress.id,
  };
}

function odonutCall(cmd: string, payload: Record<string, unknown>, timeout = 45000): unknown {
  const home = homedir();
  const out = execFileSync(getOdonutBin(), ['call', cmd, JSON.stringify(payload || {})], {
    encoding: 'utf8',
    timeout,
    env: { ...process.env, HOME: home, PATH: `${join(home, '.local/bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` },
  });
  const trimmed = out.trim();
  if (!trimmed || trimmed === 'null') return null;
  try { return JSON.parse(trimmed) as unknown; } catch { return trimmed; }
}

function _loadProfileMeta(profileId: string): unknown {
  return JSON.parse(readFileSync(join(getOrangeFingerDir(), 'profiles', profileId, 'metadata.json'), 'utf8')) as unknown;
}

class _MiniCdp {
  wsUrl: string;
  ws: WebSocket | null;
  seq: number;
  pending: Map<number, CdpPendingEntry>;

  constructor(wsUrl: string) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }

  connect(timeoutMs = 15000): Promise<this> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP connect timeout')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(this); });
      ws.addEventListener('error', (e) => {
        clearTimeout(t);
        const msg = (e as { message?: string } | null)?.message;
        reject(new Error(msg || 'CDP error'));
      });
      ws.addEventListener('close', () => {
        for (const p of this.pending.values()) { clearTimeout(p.t); p.rej(new Error('CDP closed')); }
        this.pending.clear();
      });
      ws.addEventListener('message', (ev) => {
        let m: { id?: number; error?: { message?: string }; result?: unknown };
        try { m = JSON.parse(String(ev.data)) as typeof m; } catch { return; }
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (p) {
            clearTimeout(p.t);
            if (m.error) p.rej(new Error(m.error.message || JSON.stringify(m.error)));
            else p.res(m.result);
          }
        }
      });
    });
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<unknown> {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      if (!this.ws) {
        rej(new Error('CDP not connected'));
        return;
      }
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`CDP ${method} timeout`)); }, timeoutMs);
      this.pending.set(id, { res, rej, t });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expr: string, timeoutMs = 15000): Promise<unknown> {
    const r = (await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs)) as {
      exceptionDetails?: { exception?: { description?: string }; text?: string };
      result?: { value?: unknown };
    } | null;
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JS error');
    return r?.result?.value;
  }

  close(): void { try { this.ws?.close(); } catch {} }
}

void _loadProfileMeta;
void _MiniCdp;

/**
 * Exchange an OAuth authorization code or refresh_token via the account's locked egress proxy.
 */
async function postTokenForm(
  egress: LockedEgressHandle,
  tokenUri: string,
  params: Record<string, string>,
  signal: AbortSignal | null = null,
): Promise<OAuthTokenResponse> {
  const form = new URLSearchParams(params).toString();
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw new Error('aborted');
    const res = await httpsRequestViaProxy(egress, {
      url: tokenUri,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': JANUS_HTTP_USER_AGENT,
      },
      body: form,
      timeoutMs: 25000,
      signal,
    });
    let json: OAuthTokenResponse | null = null;
    try { json = JSON.parse(res.text) as OAuthTokenResponse; } catch {}
    if (res.status === 200 && json?.access_token) return json;
    lastErr = new Error(`OAuth token exchange failed (HTTP ${res.status}): ${json?.error_description || json?.error || res.text.slice(0, 300)}`);
    if (res.status >= 500 && res.status < 600 && attempt === 0 && !signal?.aborted) {
      await sleep(600);
      continue;
    }
    throw lastErr;
  }
  throw lastErr || new Error('OAuth token exchange failed');
}

export interface OpenUrlSpawnSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * Build a platform-specific browser launch specification without passing raw URLs through `cmd.exe`
 * (which splits on `&` and corrupts multi-parameter OAuth URLs on Windows).
 */
export function buildOpenUrlSpawnSpec(
  url: string,
  platform: NodeJS.Platform = process.platform,
): OpenUrlSpawnSpec {
  const trimmed = String(url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error(`Refusing to open non-http(s) URL: ${trimmed}`);
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [trimmed] };
  }
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        'Start-Process -FilePath $env:HACHIMI_OPEN_URL',
      ],
      env: { ...process.env, HACHIMI_OPEN_URL: trimmed },
    };
  }
  return { command: 'xdg-open', args: [trimmed] };
}

function defaultOpenUrl(url: string): void {
  const spec = buildOpenUrlSpawnSpec(url, process.platform);
  const child = spawn(spec.command, spec.args, {
    detached: true,
    stdio: 'ignore',
    ...(spec.env ? { env: spec.env } : {}),
  });
  child.on('error', () => {});
  child.unref();
}

function defaultPromptInput(promptText: string): Promise<string> {
  return new Promise((resolvePrompt, rejectPrompt) => {
    let settled = false;
    const isTty = Boolean(process.stdin.isTTY);
    if (!isTty) {
      process.stderr.write(promptText);
      const rl = createInterface({ input: process.stdin, terminal: false });
      rl.once('line', (line) => {
        if (settled) return;
        settled = true;
        rl.close();
        resolvePrompt(line);
      });
      rl.once('close', () => {
        if (settled) return;
        settled = true;
        rejectPrompt(new Error('OAuth callback input aborted (stdin closed)'));
      });
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.once('close', () => {
      if (settled) return;
      settled = true;
      rejectPrompt(new Error('OAuth callback input aborted (stdin closed)'));
    });
    rl.question(promptText, (answer) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolvePrompt(answer);
    });
  });
}

/**
 * Parse a pasted OAuth redirect URL (e.g. `http://127.0.0.1:49152/?state=...&code=...`),
 * query string, or bare authorization code, validating `state` whenever present.
 */
export function parsePkceCallbackInput(rawInput: string, expectedState: string): string {
  let trimmed = String(rawInput || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) {
    throw new Error('Empty OAuth callback input');
  }
  const looksLikeUrlOrQuery =
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('?') ||
    /(?:^|[?&])(code|error|state)=/.test(trimmed);
  if (looksLikeUrlOrQuery) {
    const urlStr = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : trimmed.startsWith('?')
        ? `http://127.0.0.1/${trimmed}`
        : `http://127.0.0.1/?${trimmed}`;
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new Error('Malformed OAuth redirect URL');
    }
    const oauthErr = parsed.searchParams.get('error');
    if (oauthErr) {
      throw new Error(`Google OAuth returned error=${oauthErr}`);
    }
    const gotState = parsed.searchParams.get('state');
    if (gotState !== null && gotState !== expectedState) {
      throw new Error('OAuth state mismatch');
    }
    const code = parsed.searchParams.get('code');
    if (!code) {
      throw new Error('No authorization code found in pasted redirect URL');
    }
    return code;
  }
  if (/\s/.test(trimmed)) {
    throw new Error('Invalid authorization code input');
  }
  return trimmed;
}

/**
 * Standalone RFC 8252 S256 PKCE OAuth2 login (zero orangeFinger / Playwright dependency).
 * - Browser mode (default): binds an ephemeral `http://127.0.0.1:<port>` loopback callback server,
 *   opens the Google OAuth consent URL in the user's browser, verifies `state`, and exchanges the
 *   authorization code strictly through the account's locked egress proxy.
 * - `--no-browser` mode: prints the authorization URL and accepts either the full pasted redirect
 *   URL or a bare authorization `code` from stdin.
 */
export async function loginViaPkce({
  root,
  account,
  egressId = null,
  scopes = null,
  noBrowser = false,
  timeoutMs = 180_000,
  signal = null,
  callbackPort,
  fetchToken,
  openEgress,
  openUrl = defaultOpenUrl,
  promptInput = defaultPromptInput,
  onOutput = (line: string) => { process.stderr.write(`${line}\n`); },
}: LoginViaPkceOptions): Promise<LoginViaPkceResult> {
  const acct = String(account || '').trim();
  if (!acct) throw new Error('gem-auth: account is required');
  if (signal?.aborted) throw new Error('aborted');

  const cfg = loadOAuthClientConfig(root);
  const prev = readGemAuth(root, acct);
  let effectiveEgressId: string | null = egressId ?? prev?.egressId ?? null;
  if (!effectiveEgressId && !fetchToken) {
    try {
      effectiveEgressId = loadGuardConfig(root)?.egress.id ?? null;
    } catch {}
  }

  const state = base64url(randomBytes(24));
  const codeVerifier = base64url(randomBytes(32));
  const codeChallenge = base64url(createHash('sha256').update(codeVerifier).digest());
  const scopeList = scopes || cfg.scopes;

  const buildAuthUrl = (redirectUri: string): URL => {
    const authUrl = new URL(cfg.auth_uri);
    authUrl.searchParams.set('client_id', cfg.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', scopeList.join(' '));
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('login_hint', acct);
    return authUrl;
  };

  let egress: LockedEgressHandle | null = null;
  let server: http.Server | null = null;
  try {
    if (!fetchToken || openEgress) {
      const opener = openEgress || openLockedEgress;
      egress = await opener(root, effectiveEgressId, { watch: false });
    }

    let redirectUri = '';
    let code = '';

    if (noBrowser) {
      const port = callbackPort ?? (49152 + (randomBytes(2).readUInt16BE(0) % 16383));
      redirectUri = `http://127.0.0.1:${port}`;
      const authUrl = buildAuthUrl(redirectUri);
      onOutput('Open this URL in a browser to complete Google OAuth:');
      onOutput(authUrl.toString());
      onOutput(`AUTH_URL=${authUrl.toString()}`);
      onOutput('After approving, paste the full redirect URL (http://127.0.0.1:...) or bare authorization code below.');
      const pasted = await raceWithSignal(promptInput('Redirect URL or code: '), signal);
      code = parsePkceCallbackInput(pasted, state);
    } else {
      let resolveCode!: (c: string) => void;
      let rejectCode!: (err: Error) => void;
      let settled = false;
      const codePromise = new Promise<string>((res, rej) => {
        resolveCode = (c) => {
          if (settled) return;
          settled = true;
          res(c);
        };
        rejectCode = (err) => {
          if (settled) return;
          settled = true;
          rej(err);
        };
      });
      // Prevent premature unhandledRejection if callback settles while openUrl() is still resolving
      codePromise.catch(() => {});

      server = http.createServer((req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (u.pathname === '/favicon.ico') {
            res.writeHead(404);
            res.end();
            return;
          }
          const errParam = u.searchParams.get('error');
          const codeParam = u.searchParams.get('code');
          const gotState = u.searchParams.get('state');
          if (errParam) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`OAuth error: ${errParam}`);
            rejectCode(new Error(`Google OAuth returned error=${errParam}`));
            return;
          }
          if (codeParam) {
            if (!gotState || gotState !== state) {
              res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('State mismatch');
              rejectCode(new Error('OAuth state mismatch'));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Hachimi gem OAuth OK</h3><p>You may close this tab and return to the terminal.</p></body></html>');
            resolveCode(codeParam);
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Waiting for OAuth callback...');
        } catch {
          res.writeHead(500);
          res.end('error');
        }
      });

      await new Promise<void>((res, rej) => {
        server!.once('error', rej);
        server!.listen(callbackPort ?? 0, '127.0.0.1', () => res());
      });
      const addr = server.address() as AddressInfo;
      redirectUri = `http://127.0.0.1:${addr.port}`;
      const authUrl = buildAuthUrl(redirectUri);

      onOutput(`Opening browser for Google OAuth (${acct})...`);
      onOutput(authUrl.toString());
      onOutput(`AUTH_URL=${authUrl.toString()}`);
      await openUrl(authUrl.toString());

      const timer = setTimeout(() => {
        rejectCode(new Error(`OAuth login timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      try {
        code = await raceWithSignal(codePromise, signal);
      } finally {
        clearTimeout(timer);
      }
    }

    const tokenParams: Record<string, string> = {
      code,
      client_id: cfg.client_id,
      client_secret: cfg.client_secret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    };

    const tokenData = fetchToken
      ? await fetchToken({ tokenUri: cfg.token_uri, params: tokenParams, egress, signal })
      : await postTokenForm(egress!, cfg.token_uri, tokenParams, signal);

    if (!tokenData?.access_token) {
      throw new Error('OAuth token exchange returned no access_token');
    }

    const latestPrev = readGemAuth(root, acct) || ({} as Partial<GemAuthRecord>);
    const resolvedEgressId = effectiveEgressId ?? egress?.egressId ?? latestPrev.egressId ?? null;
    const authDoc: GemAuthRecord = {
      ...latestPrev,
      account: acct,
      egressId: resolvedEgressId,
      deviceId: latestPrev.deviceId || randomUUID(),
      clientInstanceId: latestPrev.clientInstanceId || randomUUID(),
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || latestPrev.refresh_token || '',
      token_type: tokenData.token_type || 'Bearer',
      scope: tokenData.scope || scopeList.join(' '),
      expires_at: Date.now() + Number(tokenData.expires_in || 3600) * 1000,
      updated_at: Date.now(),
    };
    writeGemAuth(root, acct, authDoc);

    return {
      ok: true,
      mode: noBrowser ? 'pkce-no-browser' : 'pkce-browser',
      account: acct,
      egressId: authDoc.egressId,
      exitIp: egress?.ip || '',
      deviceId: authDoc.deviceId || '',
      hasRefreshToken: Boolean(authDoc.refresh_token),
      expiresAt: authDoc.expires_at,
    };
  } finally {
    if (server) {
      try { server.close(); } catch {}
    }
    try { egress?.close(); } catch {}
  }
}

/**
 * Headlessly acquire a fresh Janus OAuth2 token + refresh_token by exporting the account's
 * Google cookies from orangeFinger (`odonut call export_profile_cookies`) and completing
 * Google's first-party nativeapp OAuth consent strictly through the account's locked Hachimi
 * exit bridge (zero orangeFinger window/tabs launched; never bypasses CAPTCHA/2FA/password).
 */
export async function loginViaOrangeFinger({
  root,
  account,
  profileId,
  egressId,
  scopes = null,
  timeoutMs = 45000,
}: LoginViaOrangeFingerOptions): Promise<LoginViaOrangeFingerResult> {
  const cfg = loadOAuthClientConfig(root);
  const state = base64url(randomBytes(24));
  const codeVerifier = base64url(randomBytes(32));
  const codeChallenge = base64url(createHash('sha256').update(codeVerifier).digest());

  // 1. Export Google cookies directly from orangeFinger profile (50ms, no Wayfern launch!)
  const rawCookies = odonutCall('export_profile_cookies', { profileId, format: 'json' }, 20000);
  if (!Array.isArray(rawCookies) || !rawCookies.length) {
    throw new Error(`No cookies exported from orangeFinger profile ${profileId}`);
  }
  const googleCookies: PlaywrightCookie[] = (rawCookies as RawExportedCookie[])
    .filter((c): c is RawExportedCookie & { name: string; value: string; domain: string } =>
      Boolean(c?.name) && typeof c?.value === 'string' && /(^|\.)google\.com$/i.test(c.domain || ''),
    )
    .map((c) => {
      const sameSiteRaw = String(c.sameSite || '').toLowerCase();
      const sameSite: 'Strict' | 'Lax' | 'None' = sameSiteRaw === 'strict' ? 'Strict' : sameSiteRaw === 'none' ? 'None' : 'Lax';
      const item: PlaywrightCookie = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
        sameSite,
      };
      if (typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate) && c.expirationDate > 0) {
        item.expires = Math.floor(c.expirationDate);
      }
      return item;
    });
  if (!googleCookies.some((c) => c.name === 'SID' || c.name === '__Secure-1PSID')) {
    throw new Error(`orangeFinger profile ${profileId} is not signed into Google (missing SID/1PSID)`);
  }

  // 2. Open account's locked Hachimi exit bridge (fail-closed)
  const egress = await openLockedEgress(root, egressId, { profileId, watch: false });

  // 3. Bind local ephemeral loopback callback server
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((res, rej) => { resolveCode = res; rejectCode = rej; });
  const server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      const gotState = u.searchParams.get('state');
      if (err) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`OAuth error: ${err}`);
        rejectCode(new Error(`Google OAuth returned error=${err}`));
        return;
      }
      if (code) {
        if (gotState && gotState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('State mismatch');
          rejectCode(new Error('OAuth state mismatch'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><h3>Hachimi gem OAuth OK</h3></body></html>');
        resolveCode(code);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('Waiting for OAuth callback...');
    } catch {
      res.writeHead(500);
      res.end('error');
    }
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res());
  });
  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const redirectUri = `http://127.0.0.1:${port}`;
  const scopeList = scopes || cfg.scopes;
  const authUrl = new URL(cfg.auth_uri);
  authUrl.searchParams.set('client_id', cfg.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', scopeList.join(' '));
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  if (account) authUrl.searchParams.set('login_hint', account);

  let browser: PlaywrightBrowser | null = null;
  try {
    const pwModulePath: string = resolvePlaywrightModulePath();
    const { chromium } = (await import(pwModulePath)) as PlaywrightModule;
    const launchOpts: {
      headless: boolean;
      proxy: { server: string; bypass: string };
      args: string[];
      executablePath?: string;
    } = {
      headless: true,
      proxy: { server: egress.proxyUrl, bypass: '127.0.0.1,localhost' },
      args: [
        '--headless=new',
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
      ],
    };
    if (existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) {
      launchOpts.executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    }
    browser = await chromium.launch(launchOpts);
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
    });
    await context.addCookies(googleCookies);
    const page = await context.newPage();

    let code: string | null = null;
    let settled = false;
    let settledErr: Error | null = null;
    codePromise.then(
      (c) => { code = c; settled = true; },
      (err: unknown) => { settledErr = err instanceof Error ? err : new Error(String(err)); settled = true; },
    );

    page.on('request', (req) => {
      const uStr = req.url();
      if (uStr.startsWith(redirectUri)) {
        try {
          const parsed = new URL(uStr);
          const c = parsed.searchParams.get('code');
          if (c && !settled) { code = c; settled = true; resolveCode(c); }
        } catch {}
      }
    });

    await page.goto(authUrl.toString(), { waitUntil: 'networkidle', timeout: 25000 }).catch(() => {});

    const deadline = Date.now() + timeoutMs;
    while (!settled && Date.now() < deadline) {
      await sleep(600);
      if (settled) break;
      const snap = await page.evaluate(() => {
        const g = globalThis as unknown as {
          location?: { href?: string };
          document?: {
            body?: { innerText?: string };
            querySelector?: (sel: string) => unknown;
          };
        };
        const href = g.location?.href || '';
        const text = (g.document?.body?.innerText || '').slice(0, 1200);
        const hasCaptcha = !!g.document?.querySelector?.('iframe[src*="recaptcha"], #captchaimg, input[name="ca"]');
        const hasPassword = !!g.document?.querySelector?.('input[type="password"]:not([aria-hidden="true"])');
        return { href, text, hasCaptcha, hasPassword };
      }).catch(() => null);
      if (!snap) continue;
      if (snap.hasCaptcha) {
        throw new Error('OAUTH_BLOCKED_CAPTCHA: Google displayed a CAPTCHA challenge; interactive login required.');
      }
      if (snap.hasPassword || /verify it.?s you|2-step verification|enter your password/i.test(snap.text)) {
        throw new Error(`OAUTH_NEEDS_INTERACTIVE_LOGIN: profile ${profileId} requires Google sign-in / 2FA`);
      }

      // 1. Standard Google OAuth consent approve button (#submit_approve_access button) — check FIRST!
      const approveBtn = page.locator('#submit_approve_access button').first();
      if (await approveBtn.isVisible().catch(() => false)) {
        await approveBtn.click().catch(() => {});
        await sleep(1500);
        continue;
      }
      // 2. Account chooser tile (ONLY on /accountchooser or /selectaccount pages!)
      if (account && /accountchooser|selectaccount|oauthchooseaccount/i.test(snap.href)) {
        const acctLoc = page.locator(`[data-identifier="${account}" i], [data-email="${account}" i]`).first();
        if (await acctLoc.isVisible().catch(() => false)) {
          await acctLoc.click().catch(() => {});
          await sleep(1200);
          continue;
        }
      }
      // 3. Fallback Continue/Allow/Sign in button on consent pages
      const contBtn = page.locator('button:visible').filter({ hasText: /^(Continue|Allow|Sign in|登录|继续|允许|続行|許可|ログイン)$/i }).first();
      if (await contBtn.isVisible().catch(() => false)) {
        await contBtn.click().catch(() => {});
        await sleep(1500);
      }
    }

    if (settledErr) throw settledErr;
    if (!code) {
      const lastHref = await page.url();
      throw new Error(`OAuth login timed out after ${timeoutMs}ms (last url: ${lastHref.slice(0, 160)})`);
    }

    // 4. Exchange code -> tokens strictly through the SAME locked egress proxy!
    const tokenData = await postTokenForm(egress, cfg.token_uri, {
      code,
      client_id: cfg.client_id,
      client_secret: cfg.client_secret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    });

    const prev = readGemAuth(root, account) || ({} as Partial<GemAuthRecord>);
    const authDoc: GemAuthRecord = {
      account,
      profileId,
      egressId,
      deviceId: prev.deviceId || randomUUID(),
      clientInstanceId: prev.clientInstanceId || randomUUID(),
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || prev.refresh_token || '',
      token_type: tokenData.token_type || 'Bearer',
      scope: tokenData.scope || scopeList.join(' '),
      expires_at: Date.now() + Number(tokenData.expires_in || 3600) * 1000,
      updated_at: Date.now(),
    };
    writeGemAuth(root, account, authDoc);
    return {
      ok: true,
      account,
      profileId,
      egressId,
      exitIp: egress.ip,
      deviceId: authDoc.deviceId || '',
      hasRefreshToken: !!authDoc.refresh_token,
      expiresAt: authDoc.expires_at,
    };
  } finally {
    try { await browser?.close(); } catch {}
    try { server.close(); } catch {}
    egress.close();
  }
}

const refreshInFlight = new Map<string, Promise<AccessTokenResult>>(); // `${root}::${account}` -> Promise<{ accessToken, auth }>

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

/**
 * Pure headless access-token getter: refreshes automatically via locked egress proxy (zero browser!).
 * Accepts an optional already-open `egress` handle to avoid spinning up a second bridge.
 * Concurrent refreshes for the same account are coalesced so quota polls and live streams never race.
 */
export async function getAccessToken({
  root,
  account,
  egressId = null,
  egress = null,
  forceRefresh = false,
  signal = null,
}: GetAccessTokenOptions): Promise<AccessTokenResult> {
  if (signal?.aborted) throw new Error('aborted');
  const auth = readGemAuth(root, account);
  if (!auth) {
    throw new Error(`No gem auth stored for ${account}; run gem auth login first.`);
  }
  const effectiveEgressId = egressId || auth.egressId;
  if (!forceRefresh && auth.access_token && Number(auth.expires_at || 0) - Date.now() > 300_000) {
    return { accessToken: auth.access_token, auth };
  }
  if (!auth.refresh_token) {
    throw new Error(`Stored gem auth for ${account} has no refresh_token; re-login required.`);
  }
  const key = `${root || ''}::${account || ''}`;
  let inflight = refreshInFlight.get(key);
  if (!inflight) {
    inflight = (async () => {
      const cfg = loadOAuthClientConfig(root);
      const ownedEgress = egress ? null : await openLockedEgress(root, effectiveEgressId, { profileId: auth.profileId, watch: false });
      try {
        const activeEgress = egress || ownedEgress;
        if (!activeEgress) throw new Error('gem-auth: missing locked egress');
        const tokenData = await postTokenForm(activeEgress, cfg.token_uri, {
          client_id: cfg.client_id,
          client_secret: cfg.client_secret,
          refresh_token: auth.refresh_token,
          grant_type: 'refresh_token',
        });
        const latest = readGemAuth(root, account) || auth;
        const updated: GemAuthRecord = {
          ...latest,
          access_token: tokenData.access_token,
          refresh_token: tokenData.refresh_token || latest.refresh_token || auth.refresh_token,
          expires_at: Date.now() + Number(tokenData.expires_in || 3600) * 1000,
          updated_at: Date.now(),
        };
        writeGemAuth(root, account, updated);
        return { accessToken: updated.access_token, auth: updated };
      } finally {
        ownedEgress?.close();
      }
    })().finally(() => {
      if (refreshInFlight.get(key) === inflight) refreshInFlight.delete(key);
    });
    refreshInFlight.set(key, inflight);
  }
  return await raceWithSignal(inflight, signal);
}
