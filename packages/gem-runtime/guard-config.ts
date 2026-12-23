import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadPublicEgress, PUBLIC_EGRESS, type PublicEgressEntry } from './guard-egress-config.ts';
import { assertEgressEnvironment, assertLiteralIpv4 } from './guard-manifest.ts';
import type { ProbeAuth } from './guard-manifest.ts';

export interface GuardRateLimitConfig {
  host: string;
  port: number;
  servername: string;
  token: string;
  ca: string;
}

export interface GuardCredentialInput {
  transport?: unknown;
  host?: unknown;
  port?: unknown;
  expectedIp?: unknown;
  locale?: unknown;
  timezone?: unknown;
  label?: unknown;
  country?: unknown;
  username?: unknown;
  password?: unknown;
  probeAuth?: {
    username: string;
    password: string;
  } | null;
}

export interface GuardEgressConfig {
  id: string;
  transport?: 'socks5' | 'http-connect';
  host: string;
  port: number;
  expectedIp: string;
  locale: string;
  timezone: string;
  username: string;
  password: string;
  probeAuth?: ProbeAuth;
}

export interface GuardConfig {
  egress: GuardEgressConfig;
  rateLimit: GuardRateLimitConfig | null;
  label: string;
  country: string;
  probe?: (port: number) => Promise<string>;
}

interface GuardDoc extends GuardCredentialInput {
  egressId?: unknown;
  rateLimit?: GuardRateLimitConfig | null;
  exits?: Record<string, GuardCredentialInput | undefined> | null;
}

// Locked-egress configuration (Jiatao's scheme). <root>/private/guard.json holds
// only the credentials; host, port, expected IP, locale and time zone come from
// the public topology table, so a stale or edited file cannot point elsewhere.
//   {"egressId":"jp-17","username":"…","password":"…",
//    "probeAuth":{"username":"…","password":"…"},      // optional, ipify probe account
//    "rateLimit":{"host":…,"port":…,"servername":…,"token":…,"ca":…}}  // optional turn ledger
// No file = unguarded (direct relay). A file that is present but wrong refuses
// to start the CLI instead of silently falling back to a direct connection.
export function guardConfigPath(root: string): string {
  return join(root, 'private/guard.json');
}

export function loadGuardConfig(root: string): GuardConfig | null {
  const doc = readGuardDoc(root);
  if (!doc) return null;
  return buildGuard(doc.egressId, doc, doc.rateLimit || null, 'guard.json');
}

function readGuardDoc(root: string): GuardDoc | null {
  const file = guardConfigPath(root);
  if (!existsSync(file)) return null;
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
    throw Error('guard.json must be private (chmod 600): ' + file);
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as GuardDoc;
  } catch {
    throw Error('guard.json is not valid JSON');
  }
}

function egressCatalog(): PublicEgressEntry[] {
  const envEntries = loadPublicEgress();
  return envEntries.length > 0 ? envEntries : PUBLIC_EGRESS;
}

// One exit: host, port, expected IP, locale and time zone from the public table (or inline guard.json topology);
// only validated literal IPv4 endpoints are accepted.
function buildGuard(
  id: unknown,
  cred: GuardCredentialInput | null | undefined,
  rateLimit: GuardRateLimitConfig | null,
  where: string,
): GuardConfig {
  const catalog = egressCatalog();
  const tableDef = catalog.find(item => item.id === id);
  const inlineDef: PublicEgressEntry | null =
    !tableDef &&
    typeof id === 'string' &&
    id.trim() &&
    typeof cred?.host === 'string' &&
    Number.isInteger(Number(cred?.port)) &&
    typeof cred?.expectedIp === 'string'
      ? {
          id,
          transport: cred?.transport === 'http-connect' ? 'http-connect' : 'socks5',
          host: cred.host,
          port: Number(cred.port),
          expectedIp: cred.expectedIp,
          locale: typeof cred.locale === 'string' && cred.locale.trim() ? cred.locale : 'en-US',
          timezone: typeof cred.timezone === 'string' && cred.timezone.trim() ? cred.timezone : 'UTC',
          label: typeof cred.label === 'string' && cred.label.trim() ? cred.label : id,
          country: typeof cred.country === 'string' && cred.country.trim() ? cred.country : 'UN',
        }
      : null;
  const def = tableDef || inlineDef;
  if (!def) {
    throw Error(where + ': unknown egressId (use ' + catalog.map(item => item.id).join(', ') + ')');
  }
  const transport: 'socks5' | 'http-connect' =
    def.transport === 'http-connect' || cred?.transport === 'http-connect' ? 'http-connect' : 'socks5';
  if (transport === 'socks5') {
    for (const key of ['username', 'password'] as const) {
      if (typeof cred?.[key] !== 'string' || !cred[key]) {
        throw Error(where + ': ' + key + ' is required');
      }
    }
  }
  const username = typeof cred?.username === 'string' ? cred.username : '';
  const password = typeof cred?.password === 'string' ? cred.password : '';
  const egress: GuardEgressConfig = {
    id: def.id,
    transport,
    host: def.host,
    port: def.port,
    expectedIp: def.expectedIp,
    locale: def.locale,
    timezone: def.timezone,
    username,
    password,
    ...(cred?.probeAuth ? { probeAuth: { username: cred.probeAuth.username, password: cred.probeAuth.password } } : {}),
  };
  assertLiteralIpv4(egress.host, 'egress.host');
  assertLiteralIpv4(egress.expectedIp, 'egress.expectedIp');
  assertEgressEnvironment(egress);
  return { egress, rateLimit, label: def.label, country: def.country };
}

// Hachimi (user 2026-11-05): every author has its own exit and its own CLI. Besides the app's own exit (egressId above),
// guard.json may list more exits, each with its own credentials:
//   "exits":{"jp-24":{"username":"…","password":"…","probeAuth":{…}},"us":{"username":"…","password":"…"}}
// The app itself (locale, status pill, the legacy author) keeps using egressId; an author that chose one of these
// exits runs its CLI and probes through it.
/** Ids of every exit the file has credentials for, the app's own first. */
export function guardExitIds(root: string): string[] {
  const doc = readGuardDoc(root);
  if (!doc) return [];
  const ids = [
    doc.egressId,
    ...Object.keys(doc.exits && typeof doc.exits === 'object' ? doc.exits : {}),
  ];
  const catalog = egressCatalog();
  return [...new Set(ids)].filter(
    (id): id is string =>
      typeof id === 'string' &&
      (catalog.some(item => item.id === id) ||
        (id === doc.egressId && typeof doc.host === 'string') ||
        Boolean(doc.exits?.[id] && typeof doc.exits[id]?.host === 'string')),
  );
}

/** The guard configuration of one exit by id (the app's own, or one under "exits"); null when the file has none. */
export function loadGuardConfigFor(root: string, id?: string | null): GuardConfig | null {
  const doc = readGuardDoc(root);
  if (!doc) return null;
  if (!id || id === doc.egressId) return loadGuardConfig(root);
  const cred = doc.exits?.[id];
  if (!cred) throw Error('guard.json: exit ' + id + ' has no credentials');
  return buildGuard(id, cred, doc.rateLimit || null, 'guard.json exits.' + id);
}
