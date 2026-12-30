import { createHash } from 'node:crypto';
import { isTimeZone } from '../../shared/timezone.ts';
/**
 * FCM supplementary push (HTTP v1).
 *
 * Local notifications are the on-time ring; this is the *catch-up* channel. Long
 * after a dose was due, only the server knows the app never logged it, so a scan
 * finds the missed instances that are past the grace window and nudges them. See
 * `docs/fcm-push-design.md` for the split and why the payload is data-only.
 *
 * Two things make this safe to run on a timer:
 *
 *   - **Dedup is the top priority.** A dose instance is `(planId, dueAt)`. The claim
 *     is an `INSERT ... ON CONFLICT DO NOTHING` on `push_log`, so even two scanners
 *     racing cannot both send — the loser's insert affects no row and it stops.
 *   - **data-only, never a `notification` field.** A `notification` payload is shown
 *     by the OS while the app is backgrounded, which would bypass the device's own
 *     re-check and the dedup it keeps. The app's `FirebaseMessagingService` parses,
 *     re-checks and decides.
 *
 * No `google-auth-library`: the OAuth2 access token is minted by signing a JWT with
 * the service account's private key using `node:crypto` (RS256) and exchanging it at
 * the token endpoint. One fewer dependency for a flow that is a dozen lines.
 */
import { sign } from 'node:crypto';

import { getConfig, type FcmConfig } from './config.ts';
import { getPool } from './db.ts';
import { AccountService } from './accounts.ts';
import { MedPlanService } from './core.ts';
import type { AuthContext } from './types.ts';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
/** Refresh the access token this long before it actually expires. */
const TOKEN_SKEW_MS = 60_000;
const SEND_TIMEOUT_MS = 10_000;

type FetchLike = typeof fetch;

let fetchImpl: FetchLike = fetch;

/**
 * Cached OAuth2 access token, so a scan of N accounts signs once rather than N
 * times. Test seam: `__setFcmFetchForTest` also clears it.
 */
let cachedToken: { value: string; expiresAt: number } | null = null;

/** Test seam: swap the fetch used for the token exchange and the send call. */
export function __setFcmFetchForTest(replacement: FetchLike | null): void {
  fetchImpl = replacement ?? fetch;
  cachedToken = null;
}

// ---------------------------------------------------------------------------
// OAuth2 access token from the service account
// ---------------------------------------------------------------------------

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Sign the JWT-bearer assertion. Exported so a test can decode and check the claims
 * without a network call.
 */
export function signServiceAccountJwt(fcm: FcmConfig, nowMs: number = Date.now()): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: fcm.clientEmail,
      scope: FCM_SCOPE,
      aud: fcm.tokenUri,
      iat: Math.floor(nowMs / 1000),
      exp: Math.floor(nowMs / 1000) + 3600,
    }),
  );
  const signingInput = `${header}.${claims}`;
  const signature = sign('RSA-SHA256', Buffer.from(signingInput), fcm.privateKey);
  return `${signingInput}.${base64url(signature)}`;
}

/**
 * Mint (or reuse) an OAuth2 access token.
 *
 * A failure throws rather than returning a sentinel: the caller is a background
 * scan whose only sensible response to "no token" is to skip this round, and the
 * error message is what a deploy log needs.
 */
export async function getAccessToken(fcm: FcmConfig, nowMs: number = Date.now()): Promise<string> {
  if (cachedToken && cachedToken.expiresAt - TOKEN_SKEW_MS > nowMs) return cachedToken.value;

  const assertion = signServiceAccountJwt(fcm, nowMs);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  let parsed: { access_token?: string; expires_in?: number };
  try {
    const response = await fetchImpl(fcm.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    parsed = (await response.json()) as { access_token?: string; expires_in?: number };
  } finally {
    clearTimeout(timer);
  }
  if (!parsed.access_token) throw new Error('FCM token endpoint returned no access_token');
  const ttl = Number(parsed.expires_in ?? 3600);
  cachedToken = { value: parsed.access_token, expiresAt: nowMs + ttl * 1000 };
  return cachedToken.value;
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

export interface SendResult {
  ok: boolean;
  /** The token is dead (app uninstalled / token rotated) and should be dropped. */
  unregistered: boolean;
}

/**
 * Send one data-only message to one device token.
 *
 * `android.priority: high` is what lets a data-only message be delivered while an
 * Android app is backgrounded — without it FCM may hold it until the app is next
 * opened, which for a catch-up nudge is the same as not sending it. It is Android
 * only: the platform-specific block carries `android` options, so a web token gets a
 * message without it (a web push reaches the service worker's background handler
 * either way). `webpush` sets a delivery TTL so an undelivered nudge expires rather
 * than arriving stale days later.
 */
export async function sendMessage(
  fcm: FcmConfig,
  token: string,
  data: Record<string, string>,
  platform = 'android',
): Promise<SendResult> {
  const accessToken = await getAccessToken(fcm);
  const url = `https://fcm.googleapis.com/v1/projects/${fcm.projectId}/messages:send`;
  const message: Record<string, unknown> = { token, data };
  if (platform === 'android') {
    message.android = { priority: 'high' };
  } else {
    // 4 hours: long enough to survive a phone that was off, short enough that a
    // missed nudge does not surface the next day as if it were current.
    message.webpush = { headers: { TTL: '14400' } };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message }),
      signal: controller.signal,
    });
    if (response.ok) return { ok: true, unregistered: false };

    // A dead token comes back as 404 (or a 400 whose details name UNREGISTERED).
    // Either means "stop sending here", which is distinct from a transient failure.
    let unregistered = response.status === 404;
    if (!unregistered) {
      const text = await response.text().catch(() => '');
      unregistered = text.includes('UNREGISTERED') || text.includes('NOT_FOUND');
    }
    return { ok: false, unregistered };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Store: device tokens + the dedup log
// ---------------------------------------------------------------------------

export function pushTimezoneKey(token: string): string {
  return 'push_timezone_' + createHash('sha256').update(token).digest('hex');
}

export const PushStore = {
  /**
   * Record a device token for an account. Re-registering the same token is a no-op.
   *
   * A token identifies one installation, so it belongs to the account that
   * registered it last, including when two registrations overlap.
   */
  async register(userId: string, token: string, platform = 'android'): Promise<void> {
    await getPool().query(
      `INSERT INTO device_tokens (user_id, token, platform, updated_at)
       VALUES ($1, $2, $3, clock_timestamp())
       ON CONFLICT (token) DO UPDATE
       SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, updated_at = clock_timestamp()`,
      [userId, token, platform],
    );
  },

  /**
   * Remove a token. Scoped to the account, so one user cannot unregister another's
   * device by presenting its token.
   */
  async unregister(userId: string, token: string): Promise<void> {
    await getPool().query('DELETE FROM device_tokens WHERE user_id = $1 AND token = $2', [userId, token]);
  },

  /** Live tokens for an account, with their platform (the send differs by it). */
  async tokensFor(userId: string): Promise<{ token: string; platform: string }[]> {
    const { rows } = await getPool().query<{ token: string; platform: string }>(
      'SELECT token, platform FROM device_tokens WHERE user_id = $1',
      [userId],
    );
    return rows;
  },

  /** Accounts that have at least one device registered. */
  async usersWithTokens(): Promise<string[]> {
    const { rows } = await getPool().query<{ user_id: string }>(
      'SELECT DISTINCT user_id FROM device_tokens',
    );
    return rows.map((r) => r.user_id);
  },

  /**
   * Claim the right to push one dose instance. True only for the caller that
   * actually inserted the row — the race-safe half of dedup.
   */
  async claimPush(userId: string, planId: string, dueAt: number): Promise<boolean> {
    const result = await getPool().query(
      `INSERT INTO push_log (user_id, plan_id, due_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, plan_id, due_at) DO NOTHING`,
      [userId, planId, dueAt],
    );
    return result.rowCount === 1;
  },

  /** Release a claim when nothing was sent, so a later scan retries the instance. */
  async releasePush(userId: string, planId: string, dueAt: number): Promise<void> {
    await getPool().query(
      'DELETE FROM push_log WHERE user_id = $1 AND plan_id = $2 AND due_at = $3',
      [userId, planId, dueAt],
    );
  },
};

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

export interface ScanResult {
  /** Accounts considered this round. */
  accounts: number;
  failedAccounts: number;
  /** Dose instances for which a supplementary push was sent. */
  pushed: number;
}

/** Single-flight guard: a slow round must not overlap the next timer tick. */
let scanning = false;

/**
 * One scan: for every account with a device, find the dose instances that are past
 * the grace window and still unlogged, and nudge each one exactly once.
 *
 * `nowMs` is a parameter so a test can place it relative to a seeded plan.
 */
export async function scanMissedDoses(nowMs: number = Date.now()): Promise<ScanResult> {
  const { fcm } = getConfig();
  if (!fcm) return { accounts: 0, pushed: 0, failedAccounts: 0 };
  if (scanning) return { accounts: 0, pushed: 0, failedAccounts: 0 };
  scanning = true;
  const result: ScanResult = { accounts: 0, pushed: 0, failedAccounts: 0 };
  try {
    const graceMs = fcm.graceMinutes * 60_000;
    for (const userId of await PushStore.usersWithTokens()) {
      try {
        const tokens = await PushStore.tokensFor(userId);
        if (tokens.length === 0) continue;
        const ctx = await AccountService.resolveContextForUser(userId);
        // A locked account (no server copy of its key) cannot be read, so its plan
        // cannot be evaluated. Skipping is the only honest option.
        if (!ctx || 'denied' in ctx) continue;
        result.accounts += 1;
        const account = await AccountService.getSettings(ctx);
        const zones = account.appState?.settings as Record<string, unknown> | undefined;
        const byZone = new Map<string | null, MissedInstance[]>();
        const delivered = new Set<string>();
        for (const { token, platform } of tokens) {
          const saved = zones?.[pushTimezoneKey(token)];
          const zone = isTimeZone(saved) ? saved : null;
          if (!byZone.has(zone)) byZone.set(zone, await missedInstances(ctx, nowMs, graceMs, zone));
          for (const instance of byZone.get(zone)!) {
            const claim = JSON.stringify([instance.planId, pushTimezoneKey(token)]);
            if (!(await PushStore.claimPush(userId, claim, instance.dueAt))) continue;
            const data: Record<string, string> = {
              kind: 'dose_overdue', planId: instance.planId, dueAt: String(instance.dueAt), revision: instance.revision,
              ...(instance.zone ? { zone: instance.zone } : {}),
            };
            const outcome = await sendMessage(fcm, token, data, platform).catch((): SendResult => ({ ok: false, unregistered: false }));
            if (outcome.ok) delivered.add(JSON.stringify([instance.planId, instance.dueAt]));
            else await PushStore.releasePush(userId, claim, instance.dueAt);
            if (outcome.unregistered) {
              await PushStore.unregister(userId, token);
              await AccountService.forgetDeviceTimezone(ctx, pushTimezoneKey(token));
              break;
            }
          }
        }
        result.pushed += delivered.size;
      } catch {
        result.failedAccounts++;
      }
    }
    if (result.failedAccounts) process.stderr.write(`hrt-server: push scan skipped ${result.failedAccounts} failed account(s)\n`);
    // Prune stale push_log dedup rows older than 30 days so the table stays bounded.
    await getPool().query(`DELETE FROM push_log WHERE sent_at < now() - interval '30 days'`).catch(() => undefined);
    return result;
  } finally {
    scanning = false;
  }
}

interface MissedInstance {
  planId: string;
  dueAt: number;
  revision: string;
  zone: string | null;
}

/**
 * The dose instances that are overdue by more than the grace window with no dose
 * logged since. Reuses the app's own `planStatuses` (through `MedPlanService`) so the
 * nudge and the in-app badge can never disagree, and so the day boundary and the
 * plan's own timezone are handled once.
 */
async function missedInstances(ctx: AuthContext, nowMs: number, graceMs: number, zone: string | null): Promise<MissedInstance[]> {
  const statuses = await MedPlanService.status(ctx, nowMs, zone);
  const out: MissedInstance[] = [];
  // One reminder per drug per instant, not per plan. Two plans for the same
  // compound and route that fall due at the same time are one thing to the
  // person holding the phone — the device dedups on the same identity, so the
  // server has to agree or it reintroduces the duplicate it just removed.
  const seen = new Set<string>();
  for (const status of statuses) {
    for (const iso of status.missed) {
      const dueAt = Date.parse(iso);
      if (!Number.isFinite(dueAt)) continue;
      if (nowMs - dueAt < graceMs) continue;
      const drugKey = `${status.plan.ester}|${status.plan.route ?? '*'}|${dueAt}`;
      if (seen.has(drugKey)) continue;
      seen.add(drugKey);
      out.push({
        planId: status.plan.id,
        dueAt,
        revision: status.revision,
        zone: status.plan.mode === 'hours' || status.plan.nextOverrideUtcMs != null ? null : zone,
      });
    }
  }
  return out;
}

/**
 * Start the periodic scan. No-op when FCM is unconfigured — a deployment that
 * opted out of push should not spin a timer that can never send.
 */
export function startPushScanner(intervalMs = 5 * 60_000): NodeJS.Timeout | null {
  if (!getConfig().fcm) return null;
  const timer = setInterval(() => {
    void scanMissedDoses().catch((error: unknown) => {
      process.stderr.write(`hrt-server: push scan failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, intervalMs);
  // Do not hold the event loop open on shutdown.
  timer.unref?.();
  return timer;
}
