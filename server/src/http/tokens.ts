import type { IncomingMessage, ServerResponse } from 'node:http';
import { AccountService } from '../accounts.ts';
import { readBody, send, fail } from './response.ts';
import { requireSessionCtx } from './credentials.ts';

export async function tokensRoutes(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  // --- Agent tokens ----------------------------------------------------
  //
  // Tokens are permanent by default; the user manages the set rather than
  // waiting for an expiry. See `mintApiToken` for why an expiry is the wrong
  // default for a credential pasted into an agent's config.
  if (path === '/api/tokens' && req.method === 'GET') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    return send(res, 200, { tokens: await AccountService.listApiTokens(ctx.userId) });
  }
  if (path === '/api/tokens' && req.method === 'POST') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as { name?: unknown } | undefined;
    const name = typeof body?.name === 'string' && body.name.trim() !== '' && body.name.length <= 64
      ? body.name.trim()
      : 'agent';
    const token = await AccountService.mintApiToken(ctx.userId, name);
    // The plaintext is returned exactly once, here. Nothing can read it back
    // afterwards — only its hash is stored.
    return send(res, 201, { token, name });
  }
  const tokenRevoke = path.match(/^\/api\/tokens\/([0-9a-f-]{36})$/);
  if (tokenRevoke && req.method === 'DELETE') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const removed = await AccountService.revokeApiToken(ctx.userId, tokenRevoke[1]);
    if (!removed) return fail(res, 404, 'no such token');
    return send(res, 200, { ok: true });
  }
  // Rename a token. The name is a label with no security meaning, so it is the
  // one thing about an issued credential the user can still change after the
  // plaintext is gone.
  if (tokenRevoke && req.method === 'PATCH') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as { name?: unknown } | undefined;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name === '' || name.length > 64) return fail(res, 400, 'a name between 1 and 64 characters is required');
    const renamed = await AccountService.renameApiToken(ctx.userId, tokenRevoke[1], name);
    if (!renamed) return fail(res, 404, 'no such token');
    return send(res, 200, { ok: true, name });
  }
  fail(res, 404, 'not found');
}
