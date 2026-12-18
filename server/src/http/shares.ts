import type { HttpPlugin } from './route.ts';
import { shareAccessInput, newShareInput, liveShareInput } from './schemas/shares.ts';
import { uuidParam, uuidParams } from './route.ts';
import { ShareService } from '../shares.ts';
import type { ApiCode } from '../types.ts';
import { send, fail } from './response.ts';
import { ipLimits } from './rateLimit.ts';
import { authorized, accountRoute } from './credentials.ts';

export const sharesRoutes: HttpPlugin = async (app) => {
  // --- Shares ----------------------------------------------------------
  //
  // `/api/shares/access` is the one route here that answers without a session: a
  // share link exists precisely so someone without an account can read it. Its
  // authorization is the token in the body, and the response is `publicView` — no
  // id, no owner, no hash.
  //
  // It is rate-limited by IP with headroom for live-polling (60/min), while brute-force
  // password guessing is prevented by link-scoped exponential lockout on the share row.
  app.post('/api/shares/access', { onRequest: ipLimits.share, ...shareAccessInput }, async (req, res) => {
    const body = req.body;
    const result = await ShareService.access(body.token, body.password, body.viewerPass);
    if (!result.ok) {
      if (result.error === 'locked') {
        const retryAfter = 'retryAfterSeconds' in result ? result.retryAfterSeconds : 900;
        res.header('Retry-After', String(retryAfter));
        return fail(res, 429, 'too many wrong passwords; share is temporarily locked', {
          code: 'SHARE_LOCKED',
          retryAfterSeconds: retryAfter,
        });
      }
      // The code, not the status, is what the client switches on — it already has
      // copy for each of these. `SHARE_NOT_FOUND` covers both a token that never
      // existed and one that has expired, which is the pair a prober could otherwise
      // use to discover which links are real.
      const codes: Record<string, [number, ApiCode]> = {
        password_required: [401, 'PASSWORD_REQUIRED'],
        invalid_password: [401, 'INVALID_PASSWORD'],
        expired: [410, 'SHARE_EXPIRED'],
        'not found': [404, 'SHARE_NOT_FOUND'],
      };
      const [status, code] = codes[result.error] ?? [404, 'SHARE_NOT_FOUND'];
      return fail(res, status, result.error, {
        code,
        ...(code === 'PASSWORD_REQUIRED' ? { passwordRequired: true } : {}),
      });
    }
    return send(res, 200, result.value);
  });

  app.get('/api/shares', { onRequest: accountRoute }, async (req, res) => {
    const ctx = authorized(req);
    return send(res, 200, { shares: await ShareService.list(ctx.userId) });
  });

  app.post('/api/shares', { onRequest: accountRoute, ...newShareInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const result = await ShareService.create(ctx.userId, {
      snapshot: body.snapshot,
      sealed: body.sealed,
      mode: body.mode,
      password: body.password,
      expiresAt: body.expiresAt,
      live: body.live,
    });
    if (!result.ok) return fail(res, 400, result.error, { code: 'SHARE_REJECTED' });
    return send(res, 201, result.value);
  });

  app.put('/api/shares/live', { onRequest: accountRoute, ...liveShareInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const result = await ShareService.syncLive(ctx.userId, {
      shareId: body.shareId,
      sealed: body.sealed,
      mode: body.mode,
      snapshot: body.snapshot,
    });
    if (!result.ok) return fail(res, 400, result.error, { code: 'SHARE_REJECTED' });
    return send(res, 200, result.value);
  });

  app.delete(`/api/shares/${uuidParam}`, { onRequest: accountRoute, schema: { params: uuidParams } }, async (req, res) => {
    const ctx = authorized(req);
    const { id } = req.params;
    const removed = await ShareService.revoke(ctx.userId, id);
    if (!removed) return fail(res, 404, 'no such share');
    return send(res, 200, { ok: true });
  });
};
