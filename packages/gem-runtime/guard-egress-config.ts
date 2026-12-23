export interface PublicEgressEntry {
  id: string;
  transport?: 'socks5' | 'http-connect';
  host: string;
  port: number;
  expectedIp: string;
  locale: string;
  timezone: string;
  label: string;
  country: string;
}

/**
 * Standalone open topology table.
 * Users supply private egress endpoints via `HACHIMI_GUARD_EGRESS_JSON` (JSON array of PublicEgressEntry)
 * or inline `host`/`port`/`expectedIp`/`locale`/`timezone` inside `<HACHIMI_ROOT>/private/guard.json` (0600).
 */
export function loadPublicEgress(): PublicEgressEntry[] {
  const raw = String(process.env.HACHIMI_GUARD_EGRESS_JSON || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PublicEgressEntry =>
        Boolean(item && typeof item === 'object' && typeof (item as PublicEgressEntry).id === 'string'),
    );
  } catch {
    return [];
  }
}

export const PUBLIC_EGRESS: PublicEgressEntry[] = loadPublicEgress();
