import type { HttpPlugin } from './route.ts';
import { applicationInput, supporterRenameInput } from './schemas/supporters.ts';
import { rejectOtherMethods, uuidParam, uuidParams } from './route.ts';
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
  verifyAfdianOrderOwnership,
} from '../supporters.ts';
import type { ApiCode } from '../types.ts';
import { verifyTurnstile } from '../turnstile.ts';
import { RequestDenied, send, fail } from './response.ts';
import { clientIp } from './rateLimit.ts';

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

export const supportersRoutes: HttpPlugin = async (app) => {
  // --- Supporters -------------------------------------------------------
  //
  // `/api/supporters` and `/api/supporters/apply` are public on purpose: the
  // thank-you list sits on the donation page, before anyone has an account.
  // The webhook is public too, but authenticated by its HMAC rather than by
  // anything a caller can replay.
  app.get('/api/supporters', async (req, res) => {
    const supporters = await listApproved();
    // A minute of caching keeps the donation page from hitting the database on
    // every view without making a new supporter invisible for long.
    res.header('Cache-Control', 'public, max-age=60');
    return send(res, 200, { supporters });
  });

  app.post('/api/supporters/apply', { config: { ipLimit: 'applications' }, ...applicationInput }, async (req, res) => {
    const ip = clientIp(req);
    const body = req.body;

    // Human check before any outbound chain call: Turnstile is configured in
    // production, and a bot should not be able to spend the RPC budget.
    const human = await verifyTurnstile(body.turnstileToken, 'donate', ip);
    if (!human.ok) {
      return fail(res, 403, human.error, { code: 'TURNSTILE' });
    }

    const result = await applySupporter(body.txHash, body.name);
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
  });

  // A browser GET on a webhook URL is a common way to "test" it. Answer with the
  // actual reason instead of the generic 404, which reads like the route is missing.
  for (const provider of ['kofi', 'bmc', 'afdian']) {
    rejectOtherMethods(app, `/api/supporters/${provider}`, 'POST', 'method not allowed; webhooks are POST only');
  }

  app.post<{ Body: Buffer }>('/api/supporters/kofi', { config: { rawWebhook: true, ipLimit: 'webhook' }, bodyLimit: 64_000 }, async (req, res) => {
    const secret = getConfig().kofiVerificationToken ?? null;
    if (!secret) return fail(res, 503, 'webhook not configured');

    const raw = req.body ?? Buffer.alloc(0);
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
  });

  app.post<{ Body: Buffer }>('/api/supporters/bmc', { config: { rawWebhook: true, ipLimit: 'webhook' }, bodyLimit: 64_000 }, async (req, res) => {
    const secret = getConfig().bmcWebhookSecret ?? null;
    // No secret means the deployment has not finished setting the webhook up.
    // Refusing is the only safe answer: accepting unsigned deliveries would let
    // anyone write a name onto the public list.
    if (!secret) return fail(res, 503, 'webhook not configured');

    const raw = req.body ?? Buffer.alloc(0);
    const signature = req.headers['x-signature-sha256'];
    if (typeof signature !== 'string' || !bmcSignatureMatches(raw, signature, secret)) {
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
  });

  // Afdian's webhook. It has no shared secret: every delivery is signed with
  // Afdian's RSA key over the order's four identifying fields. The order object
  // carries no display name, so a verified order is queued as `pending` for the
  // maintainer to name and approve.
  app.post<{ Body: Buffer }>('/api/supporters/afdian', { config: { rawWebhook: true, ipLimit: 'webhook' }, bodyLimit: 64_000 }, async (req, res) => {
    let body: unknown;
    try {
      body = JSON.parse(req.body.toString('utf8'));
    } catch (error) {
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
    const config = getConfig();
    const publicKey = config.afdianPublicKey ?? undefined;
    // Disable the shared-key webhook unless Open API credentials (or a test key) are configured.
    if (!config.afdian && !publicKey) {
      return send(res, 200, { ec: 200, em: '' });
    }
    if (!fields.outTradeNo || !afdianSignatureMatches(fields, String(data.sign ?? ''), publicKey)) {
      return send(res, 200, { ec: 400005, em: 'sign validation failed' });
    }

    // When Open API credentials are configured, confirm via query-order that this
    // order actually belongs to this creator (AFDIAN_PUBLIC_KEY is platform-wide).
    if (config.afdian) {
      const owned = await verifyAfdianOrderOwnership(fields.outTradeNo, fields.userId);
      if (!owned) return send(res, 200, { ec: 400005, em: 'order ownership verification failed' });
    }

    // The order has a user id, not a name. When the Open API is configured this
    // resolves the nickname and publishes immediately; otherwise the row waits
    // for the maintainer.
    const name = await resolveAfdianSponsorName(fields.userId);
    await acceptAfdianOrder(fields.outTradeNo, name);
    return send(res, 200, { ec: 200, em: '' });
  });

  // Maintainer surface. Token-only, no session: it is called from a shell, not
  // from a browser, and a missing token means the feature is off.
  app.register(adminRoutes, { prefix: '/api/supporters/admin' });
};

const adminRoutes: HttpPlugin = async (app) => {
  app.addHook('onRequest', async request => {
    const token = getConfig().supportersAdminToken ?? null;
    if (!token) throw new RequestDenied(404, 'not found');
    if (!adminTokenMatches(request.headers.authorization, token)) {
      throw new RequestDenied(401, 'unauthorized');
    }
  });

  app.get('/pending', async (req, res) => {
    return send(res, 200, { pending: await listPending() });
  });

  app.post(`/${uuidParam}/approve`, { schema: { params: uuidParams } }, async (req, res) => {
    const { id } = req.params;
    const approved = await approveSupporter(id);
    return approved
      ? send(res, 200, { ok: true })
      : fail(res, 404, 'no such pending supporter');
  });

  // Afdian orders arrive without a name and BMC names can be hostile; this is
  // how a row is given the name that will actually be published.
  app.patch(`/${uuidParam}`, { ...supporterRenameInput, schema: { ...supporterRenameInput.schema, params: uuidParams } }, async (req, res) => {
    const { id } = req.params;
    const body = req.body;
    const renamed = await renameSupporter(id, body.name);
    if (!renamed.ok) {
      return fail(res, renamed.error === 'not_found' ? 404 : 400, renamed.message, {
        code: SUPPORTER_CODES[renamed.error] ?? 'INVALID_REQUEST',
      });
    }
    return send(res, 200, { ok: true, name: renamed.name });
  });

  app.delete(`/${uuidParam}`, { schema: { params: uuidParams } }, async (req, res) => {
    const { id } = req.params;
    const removed = await removeSupporter(id);
    return removed
      ? send(res, 200, { ok: true })
      : fail(res, 404, 'no such supporter');
  });
};
