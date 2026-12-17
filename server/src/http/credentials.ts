import type { IncomingMessage, ServerResponse } from 'node:http';
import { AccountService } from '../accounts.ts';
import type { AuthContext } from '../types.ts';
import { touchSession } from '../session.ts';
import { guarded } from './route.ts';
import { fail } from './response.ts';
import { clientIp } from './rateLimit.ts';

function requestDevice(req: IncomingMessage): { userAgent: string | null; ip: string | null } {
  // The app identifies itself with `X-Kira-Client` (e.g. `KiraHRT/1.0.2`) because
  // its raw UA is a webview's and cannot be told from a Chrome browser — it used to
  // be recorded as "Android · Chrome" in the user's own device list. Only our app
  // sends the header, so it is used verbatim as the stored device string; inferring
  // from the UA is unsound (WeChat and other webviews share the `wv` token).
  const client = req.headers['x-kira-client'];
  const ua = Array.isArray(client) ? client[0] : client;
  if (typeof ua === 'string' && ua.trim()) {
    return { userAgent: ua.trim().slice(0, 200), ip: clientIp(req) };
  }
  const raw = req.headers['user-agent'];
  return {
    // Truncated, because this text is attacker-controlled and ends up rendered in a
    // settings list: there is no reason to keep more than enough to name a browser.
    userAgent: typeof raw === 'string' ? raw.slice(0, 200) : null,
    ip: clientIp(req),
  };
}

export function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice(7).trim();
  return undefined;
}

export async function contextFor(req: IncomingMessage): Promise<AuthContext | null> {
  const token = bearer(req);
  if (!token) return null;
  // One resolver for the HTTP and MCP paths, so "what can this credential reach" is
  // written once and cannot be enforced on one route while being forgotten on
  // another.
  //
  // A denial is flattened to null here: every REST route treats "no usable key" the
  // same way (401), while `mcp.ts` turns it into the instruction the user actually
  // needs. `http.ts`'s MCP mount passes the resolver straight through, not through
  // this helper.
  const ctx = await AccountService.resolveApiContext(token);
  if (!ctx || 'denied' in ctx) return null;
  // Where a live unlock is last seen. The session store cannot see requests, and this is
  // the single point every authenticated REST call passes through; a durable `hrt_` agent
  // token is not a session, and `touchSession` ignores it for exactly that reason.
  if (token.startsWith('ks_')) await touchSession(token, requestDevice(req));
  const generation = req.headers['x-hrt-restore-generation'];
  return { ...ctx, restoreGeneration: typeof generation === 'string' ? generation : undefined };
}

// Identity and destructive operations
// are documented web-only (server/MCP.md) — a durable agent token must not reach
// them, or it could mint successors, replace the password, or lock its owner out.
export async function requireSessionCtx(req: IncomingMessage, res: ServerResponse): Promise<AuthContext | null> {
  const token = bearer(req);
  if (!token) {
    fail(res, 401, 'authentication required');
    return null;
  }
  if (!token.startsWith('ks_')) {
    fail(res, 403, 'this operation requires signing in through the web app');
    return null;
  }
  return requireCtx(req, res);
}

/** Resolve the caller, or answer 401 and return null. */
export async function requireCtx(req: IncomingMessage, res: ServerResponse): Promise<AuthContext | null> {
  const resolved = await contextFor(req);
  if (!resolved) {
    fail(res, 401, 'missing or invalid credentials, or the account is locked');
    return null;
  }
  return resolved;
}

/**
 * Resolve the caller, and require that they have bound a fallback credential.
 *
 * Answering **403 with a machine-readable code** rather than 401 is deliberate: the
 * session is perfectly valid, so signing the user out would be wrong and would lose
 * the very session they need in order to bind. The app reads `account_incomplete`
 * and routes to the binding screen instead of to sign-in.
 */
export async function requireBoundCtx(req: IncomingMessage, res: ServerResponse): Promise<AuthContext | null> {
  const resolved = await requireCtx(req, res);
  if (!resolved) return null;
  if (!(await AccountService.hasBoundCredentials(resolved.userId))) {
    // The message stays the machine token it has always been, because the
    // installed client compares `error` to it. New clients read the code.
    fail(res, 403, 'account_incomplete', {
      detail: 'bind an account name and password before using records',
    });
    return null;
  }
  return resolved;
}

// Identity endpoints historically use a shorter 401 message than REST data routes.
export async function requireIdentity(req: IncomingMessage, res: ServerResponse): Promise<AuthContext | null> {
  const ctx = await contextFor(req);
  if (!ctx) fail(res, 401, 'authentication required');
  return ctx;
}

export const sessionRoute = guarded(requireSessionCtx);
export const accountRoute = guarded(requireCtx);
export const boundRoute = guarded(requireBoundCtx);
export const identityRoute = guarded(requireIdentity);
