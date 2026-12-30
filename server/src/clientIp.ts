import type { IncomingHttpHeaders } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
export type TrustedIpSource = 'socket' | 'cf' | 'xff';

function expandIpv6(raw: string): number[] | null {
  const bare = raw.toLowerCase().split('%')[0];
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

/** Normalize raw client IP: unwrap IPv4-mapped IPv6 and aggregate IPv6 to /64. */
export function normalizeClientIp(raw: string): string {
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed) return 'unknown';
  if (isIPv4(trimmed)) return trimmed;
  const groups = expandIpv6(trimmed);
  if (!groups) return trimmed;
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) -> a.b.c.d
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return `${a}.${b}.${c}.${d}`;
  }
  // Aggregate IPv6 addresses to /64 prefix so host-bit rotation cannot bypass rate limits.
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

/**
 * The parts of a request this module reads.
 *
 * Narrower than `IncomingMessage` on purpose: a test can pass `{ headers, socket }`
 * without fabricating a `net.Socket`, and the compiler still checks what matters —
 * `remoteAddress` exists and headers are a string map.
 */
export type ClientIpRequest = {
  headers: IncomingHttpHeaders;
  socket: { remoteAddress?: string | null };
};

/** Header modes require an isolated origin and a proxy that overwrites the selected header. */
export function clientIp(req: ClientIpRequest, source: TrustedIpSource): string {
  const socket = normalizeClientIp(req.socket.remoteAddress ?? 'unknown');
  const header = source === 'cf' ? req.headers['cf-connecting-ip'] : source === 'xff' ? req.headers['x-forwarded-for'] : undefined;
  if (typeof header !== 'string') return socket;
  const value = source === 'xff' ? header.split(',').pop() : header;
  return value?.trim() ? normalizeClientIp(value) : socket;
}

/**
 * Warn once when a forwarding header proves the socket address is not the client.
 *
 * `socket` is the right default: a client can forge any header, so only the socket
 * address is trustworthy by itself. Behind a proxy it is also wrong — every request
 * then carries the proxy's address, so all users share one rate-limit bucket and a
 * single host can exhaust it. That misconfiguration looks healthy, so it is called
 * out once instead of failing silently.
 *
 * A factory rather than module-level state so a test can own its own "already
 * warned" flag and assert the one-shot behaviour without depending on test order.
 */
export function createProxyMisconfigurationWarner(
  warn: (message: string) => void = console.warn,
): (headers: IncomingHttpHeaders, source: TrustedIpSource) => void {
  let warned = false;
  return (headers, source) => {
    if (warned || source !== 'socket') return;
    if (!headers['x-forwarded-for'] && !headers['cf-connecting-ip']) return;
    warned = true;
    warn('[hrt] TRUSTED_IP_SOURCE=socket but a forwarding header arrived: '
      + 'every client shares one rate-limit bucket. Set TRUSTED_IP_SOURCE=xff or cf '
      + 'behind a proxy that overwrites that header.');
  };
}
