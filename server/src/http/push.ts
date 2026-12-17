import { isTimeZone } from '../../../src/utils/timezone.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AccountService } from '../accounts.ts';
import { PushStore, pushTimezoneKey } from '../push.ts';
import { readBody, send, fail } from './response.ts';
import { requireCtx } from './credentials.ts';

export async function pushRoutes(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  // --- Push (FCM supplementary) ----------------------------------------
  //
  // A device binds its FCM token here after the user enables notifications; the
  // server then has somewhere to send a catch-up nudge. The token is the address
  // FCM delivers to, so it is scoped to the account and removed on sign-out (or
  // when FCM reports it dead during a scan). `requireCtx` — not `requireBoundCtx`
  // — because a device that can sign in should be able to register for push even
  // before it has bound fallback credentials.
  if (path === '/api/push/register' && req.method === 'POST') {
    const ctx = await requireCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as { token?: unknown; platform?: unknown; zone?: unknown } | undefined;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (token === '' || token.length > 4096) return fail(res, 400, 'a device token is required');
    const platform = typeof body?.platform === 'string' && body.platform.trim() !== ''
      ? body.platform.trim().slice(0, 32)
      : 'android';
    const zone = body?.zone;
    if (zone !== undefined && !isTimeZone(zone)) return fail(res, 400, 'zone: expected an IANA time zone');
    if (isTimeZone(zone) && !await AccountService.observeDeviceTimezone(ctx, zone, pushTimezoneKey(token))) {
      return fail(res, 400, 'could not save device time zone');
    }
    await PushStore.register(ctx.userId, token, platform);
    return send(res, 200, { ok: true });
  }
  if (path === '/api/push/unregister' && req.method === 'POST') {
    const ctx = await requireCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as { token?: unknown } | undefined;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (token === '') return fail(res, 400, 'a device token is required');
    await PushStore.unregister(ctx.userId, token);
    return send(res, 200, { ok: true });
  }
  fail(res, 404, 'not found');
}
