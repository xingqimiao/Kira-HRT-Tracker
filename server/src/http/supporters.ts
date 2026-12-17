import type { IncomingMessage, ServerResponse } from 'node:http';
import { getConfig } from '../config.ts';
import {
  acceptAfdianOrder,
  acceptBmcDonation,
  acceptBmcSubscription,
  acceptKofiDonation,
  adminTokenMatches,
  afdianSignatureMatches,
  apply as applySupporter,
  approve as approveSupporter,
  bmcSignatureMatches,
  cleanBmcName,
  cleanKofiName,
  kofiTokenMatches,
  listApproved,
  listPending,
  removeBmcRecord,
  remove as removeSupporter,
  rename as renameSupporter,
  resolveAfdianSponsorName,
} from '../supporters.ts';
import type { ApiCode } from '../types.ts';
import { verifyTurnstile } from '../turnstile.ts';
import { RequestBodyTooLarge, readRawBody, readBody, send, fail } from './response.ts';
import { clientIp, rateLimited } from './rateLimit.ts';

/**
 * Supporters already name their failures with a token rather than a sentence
 * (`ApplyError` in supporters.ts, `RenameResult`'s error), so these pass straight
 * through instead of being matched as prose. Mapped explicitly rather than with
 * `toUpperCase()` so a new member of that union cannot silently become a code the
 * vocabulary does not contain.
 */
const SUPPORTER_CODES: Record<string, ApiCode> = {
  duplicate_tx: 'DUPLICATE_TX',
  invalid_name: 'INVALID_NAME',
  invalid_tx_hash: 'INVALID_TX_HASH',
  not_found: 'NOT_FOUND',
  unconfirmed: 'UNCONFIRMED',
  not_received: 'NOT_RECEIVED',
  verify_unavailable: 'VERIFY_UNAVAILABLE',
};

export async function supportersRoutes(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  // --- Supporters -------------------------------------------------------
  //
  // `/api/supporters` and `/api/supporters/apply` are public on purpose: the
  // thank-you list sits on the donation page, before anyone has an account.
  // The webhook is public too, but authenticated by its HMAC rather than by
  // anything a caller can replay.
  if (path === '/api/supporters' && req.method === 'GET') {
    const supporters = await listApproved();
    // A minute of caching keeps the donation page from hitting the database on
    // every view without making a new supporter invisible for long.
    res.setHeader('Cache-Control', 'public, max-age=60');
    return send(res, 200, { supporters });
  }

  if (path === '/api/supporters/apply' && req.method === 'POST') {
    const ip = clientIp(req);
    // Two gates: a burst limit, then an hourly one. Each attempt can fan out to
    // four RPC endpoints, so a single script must not be able to spend the shared
    // chain-verification budget.
    if (rateLimited(`supporters-burst:${ip}`, 3, 60_000)
      || rateLimited(`supporters:${ip}`, 10, 3_600_000)) {
      return fail(res, 429, 'too many applications; try again later', { code: 'RATE_LIMITED' });
    }
    const body = (await readBody(req, 8_192)) as
      | { txHash?: unknown; name?: unknown; turnstileToken?: unknown }
      | undefined;

    // Human check before any outbound chain call: Turnstile is configured in
    // production, and a bot should not be able to spend the RPC budget.
    const human = await verifyTurnstile(body?.turnstileToken, 'donate', ip);
    if (!human.ok) {
      return fail(res, 403, human.error, { code: 'TURNSTILE' });
    }

    const result = await applySupporter(body?.txHash, body?.name);
    if (!result.ok) {
      const status = result.code === 'duplicate_tx'
        ? 409
        : result.code === 'verify_unavailable'
          ? 503
          : result.code === 'invalid_name' || result.code === 'invalid_tx_hash'
            ? 400
            : 422;
      return fail(res, status, result.message, {
        code: SUPPORTER_CODES[result.code] ?? 'INVALID_REQUEST',
      });
    }
    return send(res, 201, result);
  }

  // A browser GET on a webhook URL is a common way to "test" it. Answer with the
  // actual reason instead of the generic 404, which reads like the route is missing.
  if ((path === '/api/supporters/kofi' || path === '/api/supporters/bmc' || path === '/api/supporters/afdian') && req.method !== 'POST') {
    return fail(res, 405, 'method not allowed; webhooks are POST only');
  }

  if (path === '/api/supporters/kofi' && req.method === 'POST') {
    const secret = getConfig().kofiVerificationToken ?? null;
    if (!secret) return fail(res, 503, 'webhook not configured');

    const raw = await readRawBody(req, 64_000);
    const params = new URLSearchParams(raw.toString('utf8'));
    const dataRaw = params.get('data');
    if (!dataRaw) return fail(res, 400, 'missing data field');

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(dataRaw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fail(res, 400, 'data is not a JSON object');
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return fail(res, 400, 'data is not valid JSON');
    }

    if (!kofiTokenMatches(payload.verification_token, secret)) {
      return fail(res, 401, 'invalid verification token');
    }

    if (payload.is_public !== true) {
      return send(res, 200, { ok: true, ignored: 'private' });
    }

    const name = cleanKofiName(payload.from_name);
    const transactionId = typeof payload.kofi_transaction_id === 'string'
      ? payload.kofi_transaction_id.trim()
      : '';
    if (!name || !transactionId) {
      return send(res, 200, { ok: true, ignored: 'anonymous' });
    }

    await acceptKofiDonation({ name, transactionId });
    return send(res, 200, { ok: true });
  }

  if (path === '/api/supporters/bmc' && req.method === 'POST') {
    const secret = getConfig().bmcWebhookSecret ?? null;
    // No secret means the deployment has not finished setting the webhook up.
    // Refusing is the only safe answer: accepting unsigned deliveries would let
    // anyone write a name onto the public list.
    if (!secret) return fail(res, 503, 'webhook not configured');

    const raw = await readRawBody(req, 64_000);
    const header = req.headers['x-signature-sha256'];
    const signature = Array.isArray(header) ? header[0] : header;
    if (!bmcSignatureMatches(raw, signature, secret)) {
      return fail(res, 401, 'invalid signature');
    }

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
      return fail(res, 400, 'body is not JSON');
    }

    const type = typeof event.type === 'string' ? event.type : '';
    const data = (event.data ?? {}) as Record<string, unknown>;
    const paymentId = data.id === undefined || data.id === null ? '' : String(data.id);
    // Payment ids and subscription ids are separate integer sequences, so the
    // stored key is prefixed. Without it a payment and a subscription that share
    // a number would overwrite or delete each other.
    const paymentKey = paymentId ? `pay:${paymentId}` : '';
    const subscriptionKey = paymentId ? `sub:${paymentId}` : '';

    // The dashboard labels these "Support created" / "Support refunded", while
    // the documented wire values (OpenAPI `EventType`) are `donation.*`. Both
    // spellings are accepted so a label/wire rename on either side cannot make
    // a real donation silently disappear.
    const created = type === 'donation.created' || type === 'support.created';
    const refunded = type === 'donation.refunded' || type === 'support.refunded';
    const subscriptionStarted = type === 'membership.started' || type === 'recurring_donation.started';
    const subscriptionUpdated = type === 'membership.updated' || type === 'recurring_donation.updated';
    const subscriptionCancelled = type === 'membership.cancelled' || type === 'recurring_donation.cancelled';

    // A dashboard test delivery is acknowledged so the dashboard shows success,
    // but never written: `live_mode: false` means no money moved.
    if (event.live_mode !== true) return send(res, 200, { ok: true, ignored: 'test' });

    if (created) {
      if (data.status !== 'succeeded') return send(res, 200, { ok: true, ignored: 'status' });
      const name = cleanBmcName(data.supporter_name);
      // An anonymous donation has no name to thank. Skipping it is also the
      // privacy-preserving default: the provider can supply a name the donor
      // did not intend to publish.
      if (!name || !paymentKey) return send(res, 200, { ok: true, ignored: 'anonymous' });
      await acceptBmcDonation({ name, paymentKey });
      return send(res, 200, { ok: true });
    }

    if (refunded) {
      if (paymentKey) await removeBmcRecord(paymentKey);
      return send(res, 200, { ok: true });
    }

    // A monthly support is a subscription, not a one-time payment: it arrives as
    // `membership.*` or `recurring_donation.*`. Ignoring these was the difference
    // between a monthly supporter appearing on the list and never appearing.
    if (subscriptionStarted || subscriptionUpdated) {
      const name = cleanBmcName(data.supporter_name);
      if (!name || !subscriptionKey) return send(res, 200, { ok: true, ignored: 'anonymous' });
      await acceptBmcSubscription({ name, subscriptionKey });
      return send(res, 200, { ok: true });
    }

    // Cancelled means the subscription has actually ended. Paused is deliberately
    // not handled: a paused supporter is still a supporter and may resume.
    if (subscriptionCancelled) {
      if (subscriptionKey) await removeBmcRecord(subscriptionKey);
      return send(res, 200, { ok: true });
    }

    // Every other event is acknowledged: a non-2xx makes BMC retry, and retrying
    // an event this service never intended to handle is noise.
    return send(res, 200, { ok: true, ignored: type || 'unknown' });
  }

  // Afdian's webhook. It has no shared secret: every delivery is signed with
  // Afdian's RSA key over the order's four identifying fields. The order object
  // carries no display name, so a verified order is queued as `pending` for the
  // maintainer to name and approve.
  if (path === '/api/supporters/afdian' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await readBody(req, 64_000);
    } catch (error) {
      if (error instanceof RequestBodyTooLarge) throw error;
      return send(res, 200, { ec: 400003, em: 'params was not valid json string' });
    }
    const data = (body as { data?: Record<string, unknown> } | undefined)?.data;
    // Afdian expects this envelope, not a bare object: a response without
    // `ec: 200` is treated as a failed callback and retried.
    if (!data || typeof data !== 'object') return send(res, 200, { ec: 200, em: '' });
    const order = data.order as Record<string, unknown> | undefined;
    if (data.type !== 'order' || !order) return send(res, 200, { ec: 200, em: '' });
    if (Number(order.status) !== 2) return send(res, 200, { ec: 200, em: '' });

    const fields = {
      outTradeNo: String(order.out_trade_no ?? ''),
      userId: String(order.user_id ?? ''),
      planId: String(order.plan_id ?? ''),
      totalAmount: String(order.total_amount ?? ''),
    };
    const publicKey = getConfig().afdianPublicKey ?? undefined;
    if (!fields.outTradeNo || !afdianSignatureMatches(fields, String(data.sign ?? ''), publicKey)) {
      return send(res, 200, { ec: 400005, em: 'sign validation failed' });
    }

    // The order has a user id, not a name. When the Open API is configured this
    // resolves the nickname and publishes immediately; otherwise the row waits
    // for the maintainer.
    const name = await resolveAfdianSponsorName(fields.userId);
    await acceptAfdianOrder(fields.outTradeNo, name);
    return send(res, 200, { ec: 200, em: '' });
  }

  // Maintainer surface. Token-only, no session: it is called from a shell, not
  // from a browser, and a missing token means the feature is off.
  if (path.startsWith('/api/supporters/admin')) {
    const token = getConfig().supportersAdminToken ?? null;
    if (!token) return fail(res, 404, 'not found');
    if (!adminTokenMatches(req.headers.authorization, token)) {
      return fail(res, 401, 'unauthorized');
    }

    if (path === '/api/supporters/admin/pending' && req.method === 'GET') {
      return send(res, 200, { pending: await listPending() });
    }

    const approveMatch = path.match(/^\/api\/supporters\/admin\/([0-9a-f-]{36})\/approve$/);
    if (approveMatch && req.method === 'POST') {
      const approved = await approveSupporter(approveMatch[1]);
      return approved
        ? send(res, 200, { ok: true })
        : fail(res, 404, 'no such pending supporter');
    }

    // Afdian orders arrive without a name and BMC names can be hostile; this is
    // how a row is given the name that will actually be published.
    const renameMatch = path.match(/^\/api\/supporters\/admin\/([0-9a-f-]{36})$/);
    if (renameMatch && req.method === 'PATCH') {
      const body = (await readBody(req, 4_096)) as { name?: unknown } | undefined;
      const renamed = await renameSupporter(renameMatch[1], body?.name);
      if (!renamed.ok) {
        return fail(res, renamed.error === 'not_found' ? 404 : 400, renamed.message, {
          code: SUPPORTER_CODES[renamed.error] ?? 'INVALID_REQUEST',
        });
      }
      return send(res, 200, { ok: true, name: renamed.name });
    }

    const removeMatch = path.match(/^\/api\/supporters\/admin\/([0-9a-f-]{36})$/);
    if (removeMatch && req.method === 'DELETE') {
      const removed = await removeSupporter(removeMatch[1]);
      return removed
        ? send(res, 200, { ok: true })
        : fail(res, 404, 'no such supporter');
    }

    return fail(res, 404, 'not found');
  }
  fail(res, 404, 'not found');
}
