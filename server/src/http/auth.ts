import type { IncomingMessage, ServerResponse } from 'node:http';
import { getConfig } from '../config.ts';
import { AccountService } from '../accounts.ts';
import { avatarEtag, avatarForUser } from '../avatars.ts';
import { RecordService } from '../records.ts';
import { getPool } from '../db.ts';
import { listUserSessions, revokeSessions, revokeOtherSessions } from '../session.ts';
import { verifyTurnstile } from '../turnstile.ts';
import { readBody, send, fail } from './response.ts';
import { clientIp, rateLimited } from './rateLimit.ts';
import { bearer, contextFor, requireSessionCtx } from './credentials.ts';

function oauthReturnUri(raw: string | null): string | undefined {
  return raw === 'kira-hrt://oauth/callback' ? raw : undefined;
}

async function oauthReturnUriForState(state: string | null): Promise<string | undefined> {
  if (!state) return undefined;
  const { rows } = await getPool().query<{ return_uri: string | null }>(
    'SELECT return_uri FROM oauth_states WHERE state = $1 AND expires_at > now()',
    [state],
  );
  return oauthReturnUri(rows[0]?.return_uri ?? null);
}

function oauthAppRedirect(provider: 'x' | 'google', returnUri: string | undefined, params: Record<string, string>): string {
  if (!returnUri) return appUrl(`/auth/${provider}/callback`, params);
  const target = new URL(returnUri);
  target.searchParams.set('provider', provider);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  return target.toString();
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

/** The device a request came from, as the session list describes it. */
/** A URL on the web app, for bouncing the browser back after a browser-side step. */
function appUrl(path: string, params?: Record<string, string>): string {
  const url = new URL(path, getConfig().publicOrigin);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

/**
 * Where an account's stored avatar is served from — an absolute URL on the web app's
 * own origin, because that is the origin the browser's CSP permits for the image.
 *
 * Absolute rather than relative on purpose: a path like `/auth/avatar/<id>` would
 * resolve against the *web app's* host, which is not a host this service is mounted on.
 * A relative URL only works when the API is same-origin with the app, and these two are
 * deliberately on different hosts.
 *
 * The shape of the URL is what keeps the picture from becoming a beacon: it carries no
 * session and no query the browser has to invent, and the response is revalidated with an
 * ETag, so a browser that already holds the bytes asks for a 304 instead of the image.
 */
function avatarPath(userId: string, provider?: string): string {
  const base = `${getConfig().apiBaseUrl}/auth/avatar/${encodeURIComponent(userId)}`;
  // One picture per account by default — that is what the header shows. The
  // settings list asks per provider, because the same person looks different on
  // X and on Google and each row is its own account.
  return provider ? `${base}?p=${encodeURIComponent(provider)}` : base;
}

/**
 * Add the URL each row's own picture is served from, beside the provider's URL.
 *
 * `avatarUrl` on these rows is the provider's own CDN address — kept as the
 * record of where the copy came from, and deliberately not renderable (`avatars.ts`
 * says why). What the app can draw is our copy, and each row has to get *its own*:
 * a person's X picture and Google picture are not the same image, so the account-wide
 * avatar would show one face on two rows.
 */
function withProviderAvatarPaths<T extends { provider: string; hasAvatar: boolean }>(
  userId: string,
  links: T[],
): (T & { proxiedAvatarUrl: string | null })[] {
  return links.map((link) => ({
    ...link,
    proxiedAvatarUrl: link.hasAvatar ? avatarPath(userId, link.provider) : null,
  }));
}

export async function authRoutes(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<void> {
  // --- Auth: registration -----------------------------------------------
  if (path === '/auth/register' && req.method === 'POST') {
    const limits = getConfig().rateLimits;
    if (rateLimited(`register:${clientIp(req)}`, limits.register, limits.windowMs)) {
      return fail(res, 429, 'too many attempts; try again shortly');
    }
    const body = (await readBody(req)) as
      | { username?: unknown; password?: unknown; turnstile_token?: unknown; persistent?: unknown }
      | undefined;
    // Human verification first: it is the cheapest rejection and it must gate
    // account creation, not sit after it.
    const human = await verifyTurnstile(body?.turnstile_token, 'register', clientIp(req));
    if (!human.ok) return fail(res, 403, human.error);
    const result = await AccountService.register(body?.username, body?.password, {
      persistent: body?.persistent === true,
    });
    if (!result.ok) return fail(res, 400, result.error);
    await AccountService.recordAuthEvent(result.value.userId, 'register', clientIp(req));
    // A session straight away, because there is nothing left to confirm: the
    // caller has just chosen the password, and the DEK was minted with it.
    return send(res, 201, {
      user_id: result.value.userId,
      username: result.value.username,
      token: result.value.token,
      device_pass: result.value.devicePass,
    });
  }

  // --- Auth: sign-in ---------------------------------------------------
  if (path === '/auth/login' && req.method === 'POST') {
    const limits = getConfig().rateLimits;
    if (rateLimited(`login:${clientIp(req)}`, limits.login, limits.windowMs)) {
      return fail(res, 429, 'too many attempts; try again shortly');
    }
    const body = (await readBody(req)) as
      | { username?: unknown; password?: unknown; persistent?: unknown; device_pass?: unknown }
      | undefined;
    const result = await AccountService.unlock(body?.username, body?.password, {
      persistent: body?.persistent === true,
      devicePass: body?.device_pass,
    });
    if (!result.ok) {
      return fail(res, 401, result.error);
    }
    return send(res, 200, {
      user_id: result.value.userId,
      username: result.value.username,
      token: result.value.token,
      device_pass: result.value.devicePass,
    });
  }

  if (path === '/auth/logout' && req.method === 'POST') {
    const token = bearer(req);
    if (token) await AccountService.lock(token);
    return send(res, 200, { ok: true });
  }

  // --- Auth: password ---------------------------------------------------
  if (path === '/auth/password' && req.method === 'POST') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    // A session is not a licence to guess the password. This route bcrypt-checks
    // `current_password`, so without a bucket a stolen token is a password oracle at
    // whatever rate the socket allows. Keyed by account rather than address: the
    // attacker can change address, and everyone behind one carrier NAT would share
    // the address's budget.
    if (rateLimited(`password:${ctx.userId}`, 10, 60_000)) {
      return fail(res, 429, 'too many attempts, try again later');
    }
    const body = (await readBody(req)) as { current_password?: unknown; new_password?: unknown } | undefined;
    const result = await AccountService.changePassword(ctx, body?.current_password, body?.new_password);
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, { ok: true });
  }

  // --- Auth: data-key rotation -------------------------------------------
  //
  // Re-encrypts the account's records under a fresh DEK, invalidating any copy of
  // the old key that a compromised server might have leaked from memory. It
  // verifies a password, which puts it on the credential-guessing surface — so it
  // rides the login rate bucket, not an unbounded one.
  if (path === '/auth/keys/rotate' && req.method === 'POST') {
    const limits = getConfig().rateLimits;
    if (rateLimited(`rotate-ip:${clientIp(req)}`, limits.login, limits.windowMs)) {
      return fail(res, 429, 'too many attempts, try again later');
    }
    const ctx = await contextFor(req);
    if (!ctx) return fail(res, 401, 'authentication required');
    const body = (await readBody(req)) as { password?: unknown } | undefined;
    if (rateLimited(`rotate-account:${ctx.userId}`, limits.login, limits.windowMs)) {
      return fail(res, 429, 'too many attempts, try again later');
    }
    const result = await AccountService.rotateKeys(ctx, body?.password);
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, { ok: true, records: result.value.records, unreadable: result.value.unreadable });
  }

  // --- Auth: Google OAuth ----------------------------------------------
  //
  // Same shape as X's pair, and deliberately so: the app decides how to present the
  // URL, and the callback hands back a one-time code rather than a session, so a
  // URL that leaks from a browser history is not a credential.
  if (path === '/auth/google/start' && req.method === 'GET') {
    // Unauthenticated and it writes a row per call, so it takes the register
    // bucket rather than none at all.
    const startLimits = getConfig().rateLimits;
    if (rateLimited(`oauth-start:${clientIp(req)}`, startLimits.register, startLimits.windowMs)) {
      return fail(res, 429, 'too many attempts; try again shortly');
    }
    const wantsLink = url.searchParams.get('purpose') === 'link';
    let userId: string | undefined;
    if (wantsLink) {
      const ctx = await requireSessionCtx(req, res);
      if (!ctx) return;
      userId = ctx.userId;
    } else if (url.searchParams.get('intent') === 'register') {
      // Human verification, asked for only when the caller says it is signing up.
      //
      // Not on every login start, deliberately: a provider sign-in is the *only*
      // way into an account created through a provider, and those accounts have
      // no password. Gating that would mean a blocked or adblocked Turnstile
      // locks the account's owner out of their own records. So the challenge is
      // tied to the path that creates an account, where bulk abuse actually is —
      // and `intent` is a claim the client makes, so a script that omits it skips
      // this check. That is the honest bound of this gate: it stops form-driven
      // abuse and scripted signup from the app, not a determined client.
      const human = await verifyTurnstile(
        url.searchParams.get('turnstile_token'),
        ['oauth', 'register'],
        clientIp(req),
      );
      if (!human.ok) return fail(res, 403, human.error);
    }
    const result = await AccountService.startGoogleAuthorization({
      purpose: wantsLink ? 'link' : 'login',
      sessionToken: wantsLink ? bearer(req) : undefined,
      userId,
      returnUri: oauthReturnUri(url.searchParams.get('return_uri')),
    });
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, { authorize_url: result.value.authorizeUrl });
  }

  if (path === '/auth/google/callback' && req.method === 'GET') {
    const returnUri = await oauthReturnUriForState(url.searchParams.get('state'));
    const result = await AccountService.completeGoogleCallback({
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      error: url.searchParams.get('error') ?? undefined,
    });
    if (!result.ok) {
      return redirect(res, oauthAppRedirect('google', returnUri, { error: result.error }));
    }
    if (result.value.outcome === 'link') {
      return redirect(res, oauthAppRedirect('google', returnUri, { linked: '1' }));
    }
    // No setup leg, unlike X: a Google account is usable immediately. The anti-ban
    // prompt is driven by `/auth/login-methods` reporting `recovery_risk`.
    return redirect(res, oauthAppRedirect('google', returnUri, { code: result.value.oneTimeCode ?? '' }));
  }

  if (path === '/auth/google/exchange' && req.method === 'POST') {
    const body = (await readBody(req)) as { code?: unknown } | undefined;
    const result = await AccountService.completeProviderSignIn('google', body?.code, {
      persistent: (body as { persistent?: unknown } | undefined)?.persistent === true,
    });
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, {
      user_id: result.value.userId,
      username: result.value.username,
      token: result.value.token,
    });
  }

  // --- Auth: X OAuth ---------------------------------------------------
  if (path === '/auth/x/start' && req.method === 'GET') {
    // Same reasoning as the Google route above: unauthenticated and it writes a
    // row, so it rides the register bucket.
    const xStartLimits = getConfig().rateLimits;
    if (rateLimited(`oauth-start:${clientIp(req)}`, xStartLimits.register, xStartLimits.windowMs)) {
      return fail(res, 429, 'too many attempts; try again shortly');
    }
    const wantsLink = url.searchParams.get('purpose') === 'link';
    let userId: string | undefined;
    if (wantsLink) {
      const ctx = await requireSessionCtx(req, res);
      if (!ctx) return;
      userId = ctx.userId;
    } else if (url.searchParams.get('intent') === 'register') {
      // See the Google route above: same gate, same reason, and the same
      // deliberate exemption for a plain sign-in.
      const human = await verifyTurnstile(
        url.searchParams.get('turnstile_token'),
        ['oauth', 'register'],
        clientIp(req),
      );
      if (!human.ok) return fail(res, 403, human.error);
    }
    const result = await AccountService.startXAuthorization({
      purpose: wantsLink ? 'link' : 'login',
      sessionToken: wantsLink ? bearer(req) : undefined,
      userId,
      returnUri: oauthReturnUri(url.searchParams.get('return_uri')),
    });
    if (!result.ok) return fail(res, 400, result.error);
    // JSON rather than a 302: the app decides how to present it, and a redirect
    // from an API host is awkward to recover from.
    return send(res, 200, { authorize_url: result.value.authorizeUrl });
  }

  if (path === '/auth/x/callback' && req.method === 'GET') {
    const returnUri = await oauthReturnUriForState(url.searchParams.get('state'));
    const result = await AccountService.completeXCallback({
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      error: url.searchParams.get('error') ?? undefined,
    });
    if (!result.ok) {
      return redirect(res, oauthAppRedirect('x', returnUri, { error: result.error }));
    }
    const outcome = result.value;
    if (outcome.outcome === 'link') {
      return redirect(res, oauthAppRedirect('x', returnUri, { linked: '1', handle: outcome.handle ?? '' }));
    }
    // An X account is usable the moment it exists; the prompt to bind a fallback
    // gates records, not the account.
    return redirect(res, oauthAppRedirect('x', returnUri, { code: outcome.oneTimeCode }));
  }

  if (path === '/auth/x/exchange' && req.method === 'POST') {
    const body = (await readBody(req)) as { code?: unknown } | undefined;
    const result = await AccountService.completeProviderSignIn('x', body?.code, {
      persistent: (body as { persistent?: unknown } | undefined)?.persistent === true,
    });
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, {
      user_id: result.value.userId,
      username: result.value.username,
      token: result.value.token,
    });
  }

  // --- Auth: live sessions ----------------------------------------------
  //
  // Listing and revocation, both scoped to the caller by `contextFor`. Nothing here
  // returns a token or a key: the list names devices so a person can *end* access,
  // not so anyone can resume it.
  if (path === '/auth/sessions' && req.method === 'GET') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    return send(res, 200, { sessions: await listUserSessions(ctx.userId, bearer(req) ?? null) });
  }

  if (path === '/auth/sessions/revoke' && req.method === 'POST') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const token = bearer(req) ?? null;
    const body = (await readBody(req)) as { ids?: unknown; all_others?: unknown } | undefined;

    if (body?.all_others === true) {
      return send(res, 200, { revoked: await revokeOtherSessions(ctx.userId, token) });
    }

    // A row in the UI stands for a device, which can hold more than one unlock, so
    // the request carries every id behind that row.
    const ids = Array.isArray(body?.ids)
      ? body.ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    if (ids.length === 0) return fail(res, 400, 'ids: required');
    // Revoking the caller's own session is allowed rather than refused: a client that
    // asked for it is a client that is about to drop its token anyway.
    return send(res, 200, { revoked: await revokeSessions(ctx.userId, ids) });
  }

  if (path === '/auth/account/delete' && req.method === 'POST') {
    // Rate limited like sign-in: guessing a password here is the same attack, and
    // the per-account lockout in `deleteAccount` is the other half of the pair.
    if (rateLimited(`delete:${clientIp(req)}`, getConfig().rateLimits.login, getConfig().rateLimits.windowMs)) {
      return fail(res, 429, 'too many attempts; try again shortly');
    }
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as
      | { password?: unknown; reason?: unknown }
      | undefined;
    const result = await AccountService.deleteAccount(ctx, body?.password, {
      reason: body?.reason,
    });
    if (!result.ok) {
      return fail(res, 400, result.error);
    }
    return send(res, 200, { deleted: true });
  }

  if (path === '/auth/account' && req.method === 'GET') {
    // What the account currently holds, so a client can show it before deleting
    // and so a user can reconcile counts against their own export. Deliberately
    // counts rather than contents: the contents are already available through the
    // export and record endpoints, and this endpoint's job is to answer "is this
    // the account I think it is".
    const ctx = await contextFor(req);
    if (!ctx) return fail(res, 401, 'authentication required');
    const counts = await RecordService.countByCategory(ctx);
    // The row type is an alias rather than an inline `query<{ ... }>` literal, which
    // Node's type-stripper mis-reads across lines as a TSX element and then fails on
    // at the first semicolon. The bundle build would not catch it; `npm test` does.
    type Counts = { x_links: string; created_at: Date; has_avatar: boolean };
    const { rows } = await getPool().query<Counts>(`
      SELECT
         (SELECT count(*) FROM oauth_accounts       WHERE user_id = $1)                      AS x_links,
         (SELECT created_at FROM users WHERE id = $1)                                     AS created_at,
         -- Whether *any* provider left a picture for the header — not X's only.
         -- The avatar_url column is the provider's own URL, which the browser is not
         -- allowed to load (see avatars.ts), so what is reported here is the image.
         (SELECT count(*) FROM oauth_accounts
           WHERE user_id = $1 AND avatar_image IS NOT NULL) > 0                          AS has_avatar`,
      [ctx.userId],
    );
    const row = rows[0];
    return send(res, 200, {
      created_at: row?.created_at?.toISOString() ?? null,
      dose_count: counts.dose ?? 0,
      lab_count: counts.lab ?? 0,
      x_links: Number(row?.x_links ?? 0),
      x_login_available: AccountService.xLoginAvailable(),
      // A path on our own origin, never the provider's URL: `img-src 'self'` is
      // what the web app is served with, so an external avatar URL would be blocked
      // by the browser even though it was stored correctly.
      //
      // This field used to be `x_avatar_url`, and it was X's URL. The name changed
      // because the value did: anyone reading it has to be able to see that it is a
      // per-account URL rather than a constant, or they will cache it and serve one
      // person's picture to another.
      avatar_url: row?.has_avatar ? avatarPath(ctx.userId) : null,
    });
  }

  // --- Auth: stored avatar ---------------------------------------------
  //
  // The image is served from the **web app's** origin rather than this one. That is
  // not a preference: the app is served with `img-src 'self' data: blob:`, so a URL
  // on the API host would be blocked by the browser, and the account header would
  // show a placeholder exactly as it does today. The bytes live in this database
  // (`avatars.ts` says why they are not on disk in the web root), so this route has
  // to exist somewhere and this is the only service that holds them. The Caddy block
  // that puts it on `PUBLIC_ORIGIN` is in DEPLOY.md §3.
  //
  // Deliberately unauthenticated, and deliberately a plain URL: an `<img src>` cannot
  // send an Authorization header. What makes that safe is that the id is an opaque
  // uuid — the picture is public in the same weak sense an avatar always is, and
  // nothing about the account is readable from it. The trade is stated in DEPLOY.md
  // because it is a real one: anyone who learns a user's id can fetch that user's
  // picture. Adding a signed per-image token would close it, at the cost of a URL
  // that changes on a schedule and therefore of a request per expiry.
  const avatarMatch = path.match(/^\/auth\/avatar\/([0-9a-f-]{36})$/);
  if (avatarMatch && req.method === 'GET') {
    // Unauthenticated by design (see above), which means it is the one account-data
    // route with no natural brake: a caller can mint ids as fast as it likes. 300
    // per minute is far more than a page of avatars costs — a browser revalidates
    // one per image and the 304 is the common case — while still bounding a host
    // that is walking the space or using us as a bandwidth amplifier.
    if (rateLimited(`avatar:${clientIp(req)}`, 300, 60_000)) {
      res.setHeader('Retry-After', '60');
      return fail(res, 429, 'too many requests; try again shortly');
    }
    // `?p=` picks one provider's picture. An unknown value is a 404 rather
    // than a silent fall back to the account's newest image, which would
    // answer a question nobody asked.
    const requested = url.searchParams.get('p');
    if (requested !== null && requested !== 'x' && requested !== 'google') {
      return fail(res, 404, 'no avatar');
    }
    const avatar = await avatarForUser(avatarMatch[1], requested ?? undefined);
    if (!avatar) return fail(res, 404, 'no avatar');

    // The id is the image's identity, so the URL can be cached; the revalidation is
    // what keeps a new picture from being shadowed by an old one, and a 304 is the
    // whole point of the scheme — it is the request that never happens. `private`
    // because this is one account's picture, and `nosniff` is already applied to
    // every response by `applyCommonHeaders`.
    const etag = avatarEtag(avatar);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304).end();
      return;
    }

    // The content type is one of png/jpeg/webp by construction — `fetchAvatarImage`
    // refuses anything else — so nothing here can be served as HTML or SVG.
    res.writeHead(200, { 'Content-Type': avatar.contentType });
    res.end(avatar.bytes);
    return;
  }

  if (path === '/auth/x/links' && req.method === 'GET') {
    const ctx = await contextFor(req);
    if (!ctx) return fail(res, 401, 'authentication required');
    const links = await AccountService.listXLinks(ctx.userId);
    return send(res, 200, { links: withProviderAvatarPaths(ctx.userId, links) });
  }

  if (path === '/auth/x/unlink' && req.method === 'POST') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const result = await AccountService.unlinkX(ctx);
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, { ok: true });
  }

  // --- Auth: fallback credentials (the anti-ban path) -------------------
  //
  // Signing up through X or Google leaves an account whose only way in is that
  // provider, so a ban or a revoked API credential makes the account — and the
  // records in it — unreachable. These two routes are how a user avoids that:
  // bind an account name and password while the social login still works, and
  // unlink later without ever being stranded.

  if (path === '/auth/credentials/bind' && req.method === 'POST') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as {
      username?: unknown;
      password?: unknown;
      current_password?: unknown;
    } | undefined;
    const result = await AccountService.bindCredentials(ctx, body?.username, body?.password, body?.current_password);
    if (!result.ok) {
      // A name another account holds is a conflict, not a bad request; the form
      // renders the two differently.
      const status = result.error === 'username_taken' ? 409 : 400;
      return fail(res, status, result.error);
    }
    return send(res, 200, { ok: true, username: result.value.username });
  }

  if (path === '/auth/login-methods' && req.method === 'GET') {
    const ctx = await contextFor(req);
    if (!ctx) return fail(res, 401, 'authentication required');
    const overview = await AccountService.loginOverview(ctx.userId);
    return send(res, 200, {
      username: overview.username,
      has_password: overview.hasPassword,
      providers: overview.providers,
      // True when losing the linked provider would lose the account.
      recovery_risk: overview.recoveryRisk,
      accounts: withProviderAvatarPaths(ctx.userId, await AccountService.listOAuthLinks(ctx.userId)),
    });
  }

  if (path.startsWith('/auth/oauth/') && path.endsWith('/unlink') && req.method === 'POST') {
    const provider = path.slice('/auth/oauth/'.length, -'/unlink'.length);
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const result = await AccountService.unlinkProvider(ctx, provider);
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, { ok: true });
  }
  fail(res, 404, 'not found');
}
