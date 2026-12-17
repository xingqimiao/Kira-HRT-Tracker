import type { FastifyPluginAsync } from 'fastify';
import { raw, uuidParam } from './route.ts';
import { AccountService } from '../accounts.ts';
import { readBody, send, fail } from './response.ts';
import { requireSessionCtx } from './credentials.ts';

export const tokensRoutes: FastifyPluginAsync = async (app) => {
  // --- Agent tokens ----------------------------------------------------
  //
  // Tokens are permanent by default; the user manages the set rather than
  // waiting for an expiry. See `mintApiToken` for why an expiry is the wrong
  // default for a credential pasted into an agent's config.
  app.get('/api/tokens', raw(async (req, res) => {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    return send(res, 200, { tokens: await AccountService.listApiTokens(ctx.userId) });
  }));
  app.post('/api/tokens', raw(async (req, res) => {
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
  }));
  app.delete(`/api/tokens/${uuidParam}`, raw(async (req, res, { id }) => {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const removed = await AccountService.revokeApiToken(ctx.userId, id);
    if (!removed) return fail(res, 404, 'no such token');
    return send(res, 200, { ok: true });
  }));
  // Rename a token. The name is a label with no security meaning, so it is the
  // one thing about an issued credential the user can still change after the
  // plaintext is gone.
  app.patch(`/api/tokens/${uuidParam}`, raw(async (req, res, { id }) => {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as { name?: unknown } | undefined;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name === '' || name.length > 64) return fail(res, 400, 'a name between 1 and 64 characters is required');
    const renamed = await AccountService.renameApiToken(ctx.userId, id, name);
    if (!renamed) return fail(res, 404, 'no such token');
    return send(res, 200, { ok: true, name });
  }));
};
