export interface ProbeAuth {
  username: string;
  password: string;
}

export interface EgressEnvironment {
  locale: string;
  timezone: string;
}

/**
 * Validate that a value is a strict literal IPv4 address (four decimal octets
 * 0-255, no leading zeros, no hostnames or CIDR suffixes).
 */
export function assertLiteralIpv4(value: unknown, label = 'ip'): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a literal IPv4 address`);
  }
  const parts = value.split('.');
  if (parts.length !== 4) {
    throw new Error(`${label} must be a literal IPv4 address: ${value}`);
  }
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0'))) {
      throw new Error(`${label} must be a literal IPv4 address: ${value}`);
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      throw new Error(`${label} must be a literal IPv4 address: ${value}`);
    }
  }
  return value;
}

/**
 * Validate egress locale and timezone fields before opening a locked bridge.
 */
export function assertEgressEnvironment(egress: EgressEnvironment): void {
  if (typeof egress?.locale !== 'string' || !egress.locale.trim()) {
    throw new Error('egress.locale is required');
  }
  if (typeof egress?.timezone !== 'string' || !egress.timezone.trim()) {
    throw new Error('egress.timezone is required');
  }
}
