import type { HttpPlugin } from './route.ts';
import { pushRegistrationInput, pushRemovalInput } from './schemas/push.ts';
import { isTimeZone } from '../../../shared/timezone.ts';
import { AccountService } from '../accounts.ts';
import { PushStore, pushTimezoneKey } from '../push.ts';
import { send, fail } from './response.ts';
import { authorized } from './credentials.ts';

export const pushRoutes: HttpPlugin = async (app) => {
  // --- Push (FCM supplementary) ----------------------------------------
  //
  // A device binds its FCM token here after the user enables notifications; the
  // server then has somewhere to send a catch-up nudge. The token is the address
  // FCM delivers to, so it is scoped to the account and removed on sign-out (or
  // when FCM reports it dead during a scan). The account gate allows push
  // registration before a signed-in user binds fallback credentials.
  app.post('/api/push/register', { config: { access: 'account', ipLimit: 'pushRegister' }, ...pushRegistrationInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const token = body.token.trim();
    if (token === '' || token.length > 4096) return fail(res, 400, 'a device token is required');
    const platform = body.platform?.trim().slice(0, 32) || 'android';
    const zone = body.zone;
    if (zone !== undefined && !isTimeZone(zone)) return fail(res, 400, 'zone: expected an IANA time zone');
    if (isTimeZone(zone) && !await AccountService.observeDeviceTimezone(ctx, zone, pushTimezoneKey(token))) {
      return fail(res, 400, 'could not save device time zone');
    }
    await PushStore.register(ctx.userId, token, platform);
    return send(res, 200, { ok: true });
  });
  app.post('/api/push/unregister', { config: { access: 'account' }, ...pushRemovalInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const token = body.token.trim();
    if (token === '') return fail(res, 400, 'a device token is required');
    await PushStore.unregister(ctx.userId, token);
    await AccountService.forgetDeviceTimezone(ctx, pushTimezoneKey(token));
    return send(res, 200, { ok: true });
  });
};
