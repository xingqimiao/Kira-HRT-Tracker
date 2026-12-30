import type { FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { RequestDenied } from './response.ts';
import { getConfig } from '../config.ts';
import { clientIp as resolveClientIp, createProxyMisconfigurationWarner } from '../clientIp.ts';

/** IP and account fixed-window counters isolated by risk class so public endpoints cannot starve auth. */
const MAX_RATE_BUCKETS = 10_000;
const MAX_PUBLIC_BUCKETS = 5_000;
let nextRateSweepAt = 0;
const attempts = new Map<string, { count: number; resetAt: number }>();
const publicAttempts = new Map<string, { count: number; resetAt: number }>();

function rateLimitedIn(
  store: Map<string, { count: number; resetAt: number }>,
  cap: number,
  key: string,
  max: number,
  windowMs: number,
  evictOldestOnFull: boolean,
): boolean {
  const now = Date.now();
  if (now >= nextRateSweepAt) {
    nextRateSweepAt = now + 1_000;
    for (const [k, entry] of attempts) if (entry.resetAt <= now) attempts.delete(k);
    for (const [k, entry] of publicAttempts) if (entry.resetAt <= now) publicAttempts.delete(k);
  }
  const entry = store.get(key);
  if (!entry || entry.resetAt <= now) {
    if (!entry && store.size >= cap) {
      for (const [k, e] of store) if (e.resetAt <= now) store.delete(k);
      if (store.size >= cap) {
        if (!evictOldestOnFull) return true;
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
    }
    store.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  entry.count += 1;
  return entry.count > max;
}

export function rateLimited(key: string, max: number, windowMs: number): boolean {
  const isPublic = key.startsWith('supporters') || key.startsWith('avatar:') || key.startsWith('stats:') || key.startsWith('version:') || key.startsWith('share:');
  return isPublic
    ? rateLimitedIn(publicAttempts, MAX_PUBLIC_BUCKETS, key, max, windowMs, true)
    : rateLimitedIn(attempts, MAX_RATE_BUCKETS, key, max, windowMs, true);
}

const warnProxyMisconfiguration = createProxyMisconfigurationWarner();

/** Resolve the address using the configured trust boundary. */
export function clientIp(req: FastifyRequest): string {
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
  publicAttempts.clear();
  nextRateSweepAt = 0;
}

const attemptsMessage = 'too many attempts; try again shortly';
const laterMessage = 'too many attempts, try again later';
const requestsMessage = 'too many requests; try again shortly';

function ipLimit(
  bucket: string,
  budget: 'register' | 'login' | number,
  message: string,
  retryAfter?: number,
): onRequestAsyncHookHandler {
  return async (request, reply) => {
    const limits = getConfig().rateLimits;
    const max = typeof budget === 'number' ? budget : limits[budget];
    const windowMs = typeof budget === 'number' ? 60_000 : limits.windowMs;
    if (!rateLimited(`${bucket}:${clientIp(request)}`, max, windowMs)) return;
    if (retryAfter) reply.header('Retry-After', String(retryAfter));
    throw new RequestDenied(429, message);
  };
}

const applications: onRequestAsyncHookHandler = async request => {
  const ip = clientIp(request);
  // A burst rejection must not consume the hourly allowance.
  if (rateLimited(`supporters-burst:${ip}`, 3, 60_000) || rateLimited(`supporters:${ip}`, 10, 3_600_000)) {
    throw new RequestDenied(429, 'too many applications; try again later', { code: 'RATE_LIMITED' });
  }
};

const mcp: onRequestAsyncHookHandler = async (request, reply) => {
  const ip = clientIp(request);
  const auth = request.headers.authorization;
  const hasBearer = typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7).trim().length > 0;
  const bucket = hasBearer ? `mcp-auth:${ip}` : `mcp-anon:${ip}`;
  const max = hasBearer ? 240 : 20;
  const retryAfter = hasBearer ? 10 : 60;
  if (!rateLimited(bucket, max, 60_000)) return;
  reply.header('Retry-After', String(retryAfter));
  throw new RequestDenied(429, requestsMessage);
};

export const ipLimits = {
  register: ipLimit('register', 'register', attemptsMessage),
  login: ipLimit('login', 'login', attemptsMessage),
  logout: ipLimit('logout', 60, requestsMessage, 60),
  // Both providers share one OAuth bucket sized like registration.
  oauthStart: ipLimit('oauth-start', 'register', attemptsMessage),
  oauthCallback: ipLimit('oauth-callback', 30, requestsMessage, 60),
  oauthExchange: ipLimit('oauth-exchange', 'login', attemptsMessage),
  deleteAccount: ipLimit('delete', 'login', attemptsMessage),
  rotate: ipLimit('rotate-ip', 'login', laterMessage),
  share: ipLimit('share', 60, requestsMessage, 60),
  avatar: ipLimit('avatar', 300, requestsMessage, 60),
  stats: ipLimit('stats', 60, requestsMessage),
  version: ipLimit('version', 60, requestsMessage, 60),
  webhook: ipLimit('webhook', 120, requestsMessage, 60),
  pushRegister: ipLimit('push-register', 30, requestsMessage, 60),
  mcp,
  applications,
};

export function checkAccountLimit(operation: 'password' | 'rotate-account', userId: string): void {
  const limits = getConfig().rateLimits;
  const limited = operation === 'password'
    ? rateLimited(`password:${userId}`, 10, 60_000)
    : rateLimited(`rotate-account:${userId}`, limits.login, limits.windowMs);
  if (limited) throw new RequestDenied(429, laterMessage);
}
