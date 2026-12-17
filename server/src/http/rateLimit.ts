import type { IncomingMessage } from 'node:http';
import { getConfig } from '../config.ts';
import { clientIp as resolveClientIp, createProxyMisconfigurationWarner } from '../clientIp.ts';

/** Per-IP fixed-window counters shared by all HTTP route groups in this process. */
const MAX_RATE_BUCKETS = 10_000;
let nextRateSweepAt = 0;
const attempts = new Map<string, { count: number; resetAt: number }>();

export function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  if (now >= nextRateSweepAt) {
    nextRateSweepAt = now + 1_000;
    for (const [k, entry] of attempts) if (entry.resetAt <= now) attempts.delete(k);
  }
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    if (!entry && attempts.size >= MAX_RATE_BUCKETS) return true;
    attempts.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  entry.count += 1;
  return entry.count > max;
}

const warnProxyMisconfiguration = createProxyMisconfigurationWarner();

/** Resolve the address using the configured trust boundary. */
export function clientIp(req: IncomingMessage): string {
  const source = getConfig().trustedIpSource ?? 'socket';
  warnProxyMisconfiguration(req.headers, source);
  return resolveClientIp(req, source);
}


/**
 * Clear the per-IP counters.
 *
 * Used by tests to keep one test's attempts from consuming another's budget, and
 * available operationally to clear a burst after a false positive — the alternative
 * is an operator restarting the process to unblock a user.
 */
export function resetRateLimits(): void {
  attempts.clear();
  nextRateSweepAt = 0;
}
