/**
 * Host screening for outbound URLs, so the server never fetches an address it was not
 * meant to reach.
 *
 * A provider OAuth token response names the avatar URL, and that value is parsed rather
 * than verified — so before the server requests it, the host has to be checked. `https:`
 * alone is not enough: a URL can name the loopback interface or a link-local address
 * (`169.254.169.254`, the cloud metadata endpoint) and still be a well-formed `https:`
 * URL. This module is the check; callers do the requesting and re-check on every redirect
 * hop, because a public host can answer a redirect to an internal one.
 *
 * `ponytail:` this screens the literal host, not where a public name resolves, so a
 * rebinding DNS answer could still point at an internal address. The upgrade path is to
 * resolve the name and pin the connection to the resolved address.
 */
import { isIPv4, isIPv6 } from 'node:net';
import { lookup } from 'node:dns/promises';

/** Hostnames that name a local or internal service. */
const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/** IPv4 first octets with no publicly routable host. */
const NON_ROUTABLE_FIRST_OCTET = [0, 10, 127];

/**
 * Whether a dotted-quad IPv4 address is one the server refuses to fetch from: "this
 * network", private, loopback, CGNAT, link-local, the reserved/test blocks, and
 * multicast-and-above. No provider CDN lives in any of them.
 */
function blockedIpv4(octets: number[]): boolean {
  if (octets.some((n) => Number.isNaN(n))) return true;
  if (octets.some((n) => n > 255)) return true;
  const [a, b] = octets;
  if (NON_ROUTABLE_FIRST_OCTET.includes(a)) return true;
  if (a >= 224) return true;
  if (a === 100) {
    if (b >= 64) {
      if (b <= 127) return true;
    }
  }
  if (a === 169) {
    if (b === 254) return true;
  }
  if (a === 172) {
    if (b >= 16) {
      if (b <= 31) return true;
    }
  }
  if (a === 192) {
    if (b === 0) return true;
    if (b === 168) return true;
  }
  if (a === 198) {
    if (b === 18) return true;
    if (b === 19) return true;
    if (b === 51) return true;
  }
  if (a === 203) {
    if (b === 0) return true;
  }
  return false;
}

function parseIpv6Groups(addr: string): number[] | null {
  const bare = addr.toLowerCase().split('%')[0];
  if (!isIPv6(bare)) return null;
  let working = bare;
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.includes('.')) {
    const tail = working.slice(lastColon + 1);
    if (!isIPv4(tail)) return null;
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const fill = 8 - (left.length + right.length);
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const parts = [...left, ...Array<string>(fill).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const groups = parts.map((p) => parseInt(p, 16));
  return groups.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : groups;
}

/** Whether an IPv6 address is loopback, unspecified, private, transition-embedded private IPv4, or reserved. */
function blockedIpv6(addr: string): boolean {
  const g = parseIpv6Groups(addr);
  if (!g) return true;
  const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // Unspecified (::) or loopback (::1)
  if (allZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  if (allZeroPrefix6 && (g[5] === 0xffff || g[5] === 0)) {
    return blockedIpv4([(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff]);
  }
  // NAT64 well-known prefix (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0x0001) return true;
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return blockedIpv4([(g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff]);
    }
  }
  // 6to4 (2002::/16) — embeds IPv4 in g[1], g[2]
  if (g[0] === 0x2002) {
    return blockedIpv4([(g[1]! >> 8) & 0xff, g[1]! & 0xff, (g[2]! >> 8) & 0xff, g[2]! & 0xff]);
  }
  // Discard-only (100::/64)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Teredo (2001:0000::/32) and documentation (2001:db8::/32)
  if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;
  // Unique-local (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  if ((g[0]! & 0xffc0) === 0xfec0) return true;
  if ((g[0]! & 0xff00) === 0xff00) return true;
  return false;
}

/** Whether a host must not be fetched. IPv4-mapped IPv6 literals (`::ffff:127.0.0.1`) unwrap to IPv4. */
export function isBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  const host = lower.endsWith('.') ? lower.slice(0, -1) : lower;
  if (!host || host === 'localhost') return true;
  if (LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;

  const bare = host.startsWith('[') ? host.slice(1, -1) : host;
  if (isIPv4(bare)) return blockedIpv4(bare.split('.').map(Number));
  if (bare.includes(':')) {
    if (isIPv6(bare)) return blockedIpv6(bare);
    return true;
  }
  return false;
}

export interface ResolvedSafeHost {
  address: string;
  family: 4 | 6;
}

/**
 * Resolve a hostname once, verify every returned A/AAAA record is publicly routable,
 * and return the pinned IP so callers can connect directly without a second DNS lookup
 * (closing DNS rebinding TOCTOU). Fails closed on DNS errors or mixed public/private sets.
 */
export async function resolveSafeHost(
  hostname: string,
  resolver: (host: string) => Promise<Array<{ address: string; family: number }>> = (h) => lookup(h, { all: true }),
): Promise<ResolvedSafeHost | null> {
  if (isBlockedHost(hostname)) return null;
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIPv4(bare)) return { address: bare, family: 4 };
  if (isIPv6(bare)) return { address: bare, family: 6 };
  try {
    const records = await resolver(bare);
    if (!Array.isArray(records) || records.length === 0) return null;
    if (records.some((rec) => isBlockedHost(rec.address))) return null;
    const first = records[0]!;
    const family: 4 | 6 = first.family === 6 || isIPv6(first.address) ? 6 : 4;
    return { address: first.address, family };
  } catch {
    return null;
  }
}

/** Screen both the literal host and all DNS-resolved addresses against internal/private ranges. */
export async function isBlockedResolvedHost(hostname: string): Promise<boolean> {
  if (isBlockedHost(hostname)) return true;
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIPv4(bare) || isIPv6(bare) || bare.endsWith('.test')) return false;
  return (await resolveSafeHost(bare)) === null;
}
