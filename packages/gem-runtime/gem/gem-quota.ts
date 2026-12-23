// Native headless Janus gRPC quota probe (`RobinService/GetUsageInfo`) for Hachimi `Gem` authors.
// ~200ms pure HTTP/2 gRPC strictly through each author's locked exit bridge — zero browser, zero web scraping.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHachimiRoot } from '../config.ts';
import { readGemAuth, type GemAuthRecord } from './gem-auth.ts';
import { fetchGemQuota } from './gem-client.ts';

export interface GemQuotaWindowReading {
  utilization: number;
  resetsAt: number;
  status: 'allowed' | 'rejected';
}

export interface GemQuotaReading {
  status: 'allowed' | 'rejected';
  resetsAt?: number;
  unifiedWindows: {
    five_hour: GemQuotaWindowReading;
    seven_day: GemQuotaWindowReading;
  };
}

export interface GemQuotaRawEntry {
  tier: string;
  tierName: string;
  h5Pct: number;
  wkPct: number;
  h5Rem: number | null;
  wkRem: number | null;
  h5: { pct: number; remaining: number | null; refreshesAt: string | null };
  wk: { pct: number; remaining: number | null; refreshesAt: string | null };
  updatedAt: number;
}

export type ProbeGemProfileResult =
  | { ok: true; reading: GemQuotaReading; tier: string }
  | { ok: false; error: string };

export interface ProbeGemProfileOptions {
  force?: boolean;
  root?: string;
  egressId?: string | null;
}

interface ProbeCacheEntry {
  at: number;
  res: ProbeGemProfileResult;
  raw: GemQuotaRawEntry;
  egressId: string | null;
}

const PROBE_CACHE_MS = 3 * 60 * 1000;
const probeCache = new Map<string, ProbeCacheEntry>(); // key (profileId or email) -> { at, res, raw }

function resolveAuthByKey(root: string | null | undefined, key: unknown): GemAuthRecord | null {
  const r = resolveHachimiRoot(root);
  const k = String(key || '').trim();
  if (!k) return null;
  const direct = readGemAuth(r, k);
  if (direct) return direct;
  const homesDir = join(r, 'private', 'gem-homes');
  if (!existsSync(homesDir)) return null;
  for (const d of readdirSync(homesDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const auth = readGemAuth(r, d.name);
    if (auth && (auth.profileId === k || auth.account === k)) return auth;
  }
  return null;
}

export function triggerGemQuotaRefresh(): boolean {
  return false;
}

export function gemQuotaOf(root: string | null | undefined, profileIdOrAccount: string | null | undefined): GemQuotaRawEntry | null {
  if (!profileIdOrAccount) return null;
  const hit = probeCache.get(profileIdOrAccount)?.raw;
  if (hit) return hit;
  const auth = resolveAuthByKey(root, profileIdOrAccount);
  if (auth) {
    return (auth.account ? probeCache.get(auth.account)?.raw : undefined)
      || (auth.profileId ? probeCache.get(auth.profileId)?.raw : undefined)
      || null;
  }
  return null;
}

/** Probe a Gem author's 5h & weekly quota via native Janus gRPC (`RobinService/GetUsageInfo`). */
export async function probeGemProfile(
  profileIdOrAccount: string | null | undefined,
  { force = false, root, egressId = null }: ProbeGemProfileOptions = {},
): Promise<ProbeGemProfileResult> {
  const resolvedRoot = resolveHachimiRoot(root);
  const key = String(profileIdOrAccount || '').trim();
  if (!key) return { ok: false, error: 'missing gem account/profileId' };

  const cached = probeCache.get(key);
  const wantEgress = egressId || null;
  if (!force && cached && Date.now() - cached.at < PROBE_CACHE_MS && (!wantEgress || cached.egressId === wantEgress)) {
    return cached.res;
  }

  const auth = resolveAuthByKey(resolvedRoot, key);
  if (!auth) {
    return { ok: false, error: `gem auth not found for ${key} (run gem auth login)` };
  }

  const effectiveEgressId = wantEgress || auth.egressId || null;
  try {
    const q = await fetchGemQuota({
      root: resolvedRoot,
      account: auth.account,
      egressId: effectiveEgressId,
      profileId: auth.profileId,
    });
    const h5 = q.reading?.windows?.five_hour || { utilization: 0, resetsAt: 0 };
    const wk = q.reading?.windows?.seven_day || { utilization: 0, resetsAt: 0 };
    const h5Pool = q.pools?.find((p) => p.poolType === 1);
    const wkPool = q.pools?.find((p) => p.poolType === 2);
    const rejected = q.reading?.status === 'rejected' || h5.utilization >= 1 || wk.utilization >= 1;

    const reading: GemQuotaReading = {
      status: rejected ? 'rejected' : 'allowed',
      ...(q.reading?.resetsAt ? { resetsAt: q.reading.resetsAt } : {}),
      unifiedWindows: {
        five_hour: { utilization: h5.utilization, resetsAt: h5.resetsAt || 0, status: h5.utilization >= 1 ? 'rejected' : 'allowed' },
        seven_day: { utilization: wk.utilization, resetsAt: wk.resetsAt || 0, status: wk.utilization >= 1 ? 'rejected' : 'allowed' },
      },
    };
    const tierCode = q.tier === 3 ? 'TIER2' : q.tier === 2 ? 'TIER1' : 'TIER0';
    const raw: GemQuotaRawEntry = {
      tier: tierCode,
      tierName: q.tierName,
      h5Pct: Math.round(h5.utilization * 1000) / 10,
      wkPct: Math.round(wk.utilization * 1000) / 10,
      h5Rem: h5Pool?.remaining ?? null,
      wkRem: wkPool?.remaining ?? null,
      h5: { pct: Math.round(h5.utilization * 1000) / 10, remaining: h5Pool?.remaining ?? null, refreshesAt: h5.resetsAt ? new Date(h5.resetsAt * 1000).toISOString() : null },
      wk: { pct: Math.round(wk.utilization * 1000) / 10, remaining: wkPool?.remaining ?? null, refreshesAt: wk.resetsAt ? new Date(wk.resetsAt * 1000).toISOString() : null },
      updatedAt: Date.now(),
    };
    const res: ProbeGemProfileResult = { ok: true, reading, tier: tierCode };
    const entry: ProbeCacheEntry = { at: Date.now(), res, raw, egressId: effectiveEgressId || null };
    probeCache.set(key, entry);
    if (auth.account) probeCache.set(auth.account, entry);
    if (auth.profileId) probeCache.set(auth.profileId, entry);
    return res;
  } catch (err) {
    return { ok: false, error: `gem quota gRPC failed: ${(err as Error | null)?.message || err}` };
  }
}
