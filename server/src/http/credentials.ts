import type { FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { AccountService } from '../accounts.ts';
import type { AuthContext } from '../types.ts';
import { touchSession } from '../session.ts';
import { parseClientInfo } from '../clientInfo.ts';
import { RequestDenied } from './response.ts';
import { clientIp } from './rateLimit.ts';

function requestDevice(req: FastifyRequest) {
  const kiraHeader = typeof req.headers['x-kira-client'] === 'string' ? req.headers['x-kira-client'] : null;
  const uaHeader = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
  const info = parseClientInfo(kiraHeader, uaHeader);
  return {
    userAgent: info.sessionUserAgent,
    ip: clientIp(req),
    clientType: info.clientType,
    clientVersion: info.clientVersion,
    deviceOs: info.deviceOs,
    deviceForm: info.deviceForm,
    deviceModel: info.deviceModel,
  };
}

export function bearer(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice(7).trim();
  return undefined;
}

export function restoreGeneration(req: FastifyRequest): string | undefined {
  const value = req.headers['x-hrt-restore-generation'];
  return typeof value === 'string' ? value : undefined;
}

async function contextFor(req: FastifyRequest): Promise<AuthContext | null> {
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
  if (token.startsWith('ks_')) await touchSession(token, requestDevice(req)).catch(() => undefined);
  return { ...ctx, restoreGeneration: restoreGeneration(req) };
}

export async function requireSessionCtx(req: FastifyRequest): Promise<AuthContext> {
  const token = bearer(req);
  if (!token) throw new RequestDenied(401, 'authentication required');
  if (!token.startsWith('ks_')) {
    throw new RequestDenied(403, 'this operation requires signing in through the web app');
  }
  return requireCtx(req);
}

async function requireCtx(req: FastifyRequest): Promise<AuthContext> {
  const ctx = await contextFor(req);
  if (!ctx) throw new RequestDenied(401, 'missing or invalid credentials, or the account is locked');
  return ctx;
}

async function requireBoundCtx(req: FastifyRequest): Promise<AuthContext> {
  const ctx = await requireCtx(req);
  if (!await AccountService.hasBoundCredentials(ctx.userId)) {
    throw new RequestDenied(403, 'account_incomplete', {
      detail: 'bind an account name and password before using records',
    });
  }
  return ctx;
}

// Keep key material out of enumerable request properties. Both failures and
// missing hooks stop the operation independently of response state.
const contexts = new WeakMap<FastifyRequest, AuthContext>();

function authorize(resolve: (req: FastifyRequest) => Promise<AuthContext>): onRequestAsyncHookHandler {
  return async request => {
    contexts.set(request, await resolve(request));
  };
}

export function authorized(request: FastifyRequest): AuthContext {
  const context = contexts.get(request);
  if (!context) throw new RequestDenied(401, 'authentication required');
  return context;
}

export const accessChecks = {
  session: authorize(requireSessionCtx),
  account: authorize(requireCtx),
  bound: authorize(requireBoundCtx),
  identity: authorize(async request => {
    const ctx = await contextFor(request);
    if (!ctx) throw new RequestDenied(401, 'authentication required');
    return ctx;
  }),
};
