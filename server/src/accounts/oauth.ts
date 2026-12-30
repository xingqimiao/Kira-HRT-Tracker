/**
 * OAuth account flows (X and Google): authorization start/callback, account creation,
 * one-time code exchange, link/unlink management, and login overview.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { getPool, withTransaction } from '../db.ts';
import { getConfig } from '../config.ts';
import { settings } from '../settings.ts';
import {
  openSession,
  hasUserSession,
  issueOneTimeCode,
  redeemOneTimeCode,
  createPasswordlessKeyMaterial,
} from '../session.ts';
import {
  buildAuthorizeUrl,
  buildGoogleAuthorizeUrl,
  codeChallengeS256,
  exchangeCode,
  exchangeGoogleCode,
  fetchProfile,
  generateCodeVerifier,
  generateState,
  isGoogleConfigured,
  isXConfigured,
  XOAuthError,
  type XProfile,
} from '../oauth.ts';
import { withAvatarImage } from '../avatars.ts';
import type { Result } from '../domain.ts';
import type { AuthContext } from '../types.ts';
import {
  OAUTH_STATE_TTL_MS,
  usernameFromHandle,
  loadUser,
  serverDekFor,
  recordAuthEvent,
  type AccountRow,
} from './crypto.ts';

interface PendingOAuthRegistration {
  provider: 'x' | 'google';
  profile: {
    id: string;
    handle: string | null;
    displayName: string | null;
    avatarUrl: string | null;
    avatarImage?: Buffer | null;
    avatarContentType?: string | null;
  };
  clientChallenge: string | null;
  expiresAt: number;
}

const PENDING_REG_TTL_MS = 5 * 60 * 1000;
const pendingOAuthRegistrations = new Map<string, PendingOAuthRegistration>();

function prunePendingOAuthRegistrations(): void {
  const now = Date.now();
  for (const [k, v] of pendingOAuthRegistrations.entries()) {
    if (v.expiresAt <= now) pendingOAuthRegistrations.delete(k);
  }
}

function issuePendingOAuthRegistration(
  provider: 'x' | 'google',
  profile: PendingOAuthRegistration['profile'],
  clientChallenge: string | null,
): string {
  prunePendingOAuthRegistrations();
  const code = randomBytes(24).toString('base64url');
  pendingOAuthRegistrations.set(code, {
    provider,
    profile,
    clientChallenge,
    expiresAt: Date.now() + PENDING_REG_TTL_MS,
  });
  return code;
}

export function hasPendingOAuthRegistration(provider: 'x' | 'google', code: unknown): boolean {
  if (typeof code !== 'string' || !code) return false;
  prunePendingOAuthRegistrations();
  const entry = pendingOAuthRegistrations.get(code);
  return Boolean(entry && entry.provider === provider && entry.expiresAt > Date.now());
}

export async function completePendingOAuthRegistration(
  provider: 'x' | 'google',
  code: unknown,
  opts: { persistent?: boolean; clientVerifier?: string | null } = {},
): Promise<Result<{ userId: string; username: string; token: string }>> {
  if (typeof code !== 'string' || !code) {
    return { ok: false, error: 'code: required' };
  }
  prunePendingOAuthRegistrations();
  const entry = pendingOAuthRegistrations.get(code);
  if (!entry || entry.provider !== provider || entry.expiresAt <= Date.now()) {
    return { ok: false, error: 'this sign-in link expired or was already used' };
  }
  if (entry.clientChallenge) {
    if (typeof opts.clientVerifier !== 'string' || !opts.clientVerifier) {
      return { ok: false, error: 'this sign-in link expired or was already used' };
    }
    const derived = createHash('sha256').update(opts.clientVerifier).digest('base64url');
    const a = Buffer.from(derived, 'utf8');
    const b = Buffer.from(entry.clientChallenge, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, error: 'this sign-in link expired or was already used' };
    }
  }
  pendingOAuthRegistrations.delete(code);

  const created = await createAccountFromOAuth(provider, entry.profile);
  if (!created.ok) return created;
  const user = created.value;
  const token = await openSession(user.id, { persistent: opts.persistent });
  await recordAuthEvent(user.id, `${provider}_login_server_unlock`);
  return { ok: true, value: { userId: user.id, username: user.username, token } };
}

export function xLoginAvailable(): boolean {
  return isXConfigured(getConfig().x);
}

export async function startXAuthorization(opts: {
  purpose: 'login' | 'link';
  userId?: string;
  sessionToken?: string;
  returnUri?: string;
  allowRegister?: boolean;
  clientChallenge?: string;
}): Promise<Result<{ authorizeUrl: string; state: string }>> {
  const config = getConfig().x;
  if (!isXConfigured(config)) {
    return { ok: false, error: 'X login is not configured on this instance' };
  }
  if (opts.purpose === 'link' && (!opts.userId || !opts.sessionToken?.startsWith('ks_'))) {
    return { ok: false, error: 'linking requires a signed-in account' };
  }

  const state = generateState();
  const codeVerifier = generateCodeVerifier();
  await getPool().query(`DELETE FROM oauth_states WHERE expires_at <= now()`);
  await getPool().query(
    `INSERT INTO oauth_states (state, code_verifier, purpose, user_id, expires_at, return_uri, link_session_hash, allow_register, client_challenge)
     VALUES ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval, $6, $7, $8, $9)`,
    [state, codeVerifier, opts.purpose, opts.userId ?? null, String(OAUTH_STATE_TTL_MS), opts.returnUri ?? null,
     opts.sessionToken ? createHash('sha256').update(opts.sessionToken).digest('hex') : null,
     Boolean(opts.allowRegister), opts.clientChallenge ?? null],
  );

  return {
    ok: true,
    value: {
      authorizeUrl: buildAuthorizeUrl(config, { state, codeChallenge: codeChallengeS256(codeVerifier) }),
      state,
    },
  };
}

export async function createAccountFromOAuth(
  provider: 'x' | 'google',
  profile: {
    id: string; handle: string | null; displayName: string | null; avatarUrl: string | null;
    avatarImage?: Buffer | null; avatarContentType?: string | null;
  },
): Promise<Result<AccountRow>> {
  const base = usernameFromHandle(profile.handle);

  for (let attempt = 0; attempt < 12; attempt++) {
    const candidate = attempt === 0 ? base : `${base.slice(0, 26)}_${randomBytes(2).toString('hex')}`;
    const userId = randomUUID();
    const { metadata } = await createPasswordlessKeyMaterial(userId);
    try {
      const user = await withTransaction(async (client) => {
        const { rows } = await client.query<AccountRow>(
          `INSERT INTO users (id, username, display_name, wrapped_dek, encryption_metadata,
                              failed_unlocks)
           VALUES ($1, $2, $3, NULL, $4, 0)
           RETURNING id, username, display_name, password_hash, password_set_at, wrapped_dek,
                     failed_unlocks, locked_until`,
          [userId, candidate, profile.displayName ?? profile.handle, JSON.stringify(metadata)],
        );
        const created = rows[0];
        await client.query(
          `INSERT INTO oauth_accounts
             (user_id, provider, provider_user_id, handle, avatar_url,
              avatar_image, avatar_content_type, avatar_fetched_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7,
                   CASE WHEN $6::bytea IS NULL THEN NULL ELSE now() END)`,
          [
            created.id, provider, profile.id, profile.handle, profile.avatarUrl,
            profile.avatarImage ?? null, profile.avatarContentType ?? null,
          ],
        );
        await settings.upsert(created.id, { hrtMode: 'transfem' }, client).catch(() => undefined);
        return created;
      });
      await recordAuthEvent(user.id, `${provider}_account_created`);
      return { ok: true, value: user };
    } catch (error) {
      const pgErr = error as { code?: string; constraint?: string };
      if (pgErr.code === '23505') {
        if (pgErr.constraint && pgErr.constraint.includes('oauth')) {
          const linked = await getPool().query<{ user_id: string }>(
            `SELECT user_id FROM oauth_accounts WHERE provider = $1 AND provider_user_id = $2`,
            [provider, profile.id],
          );
          if (linked.rows.length > 0) {
            const existing = await loadUser({ id: linked.rows[0].user_id });
            if (existing) return { ok: true, value: existing };
          }
        }
        continue;
      }
      throw error;
    }
  }
  return { ok: false, error: 'could not allocate a username; try signing in with a password instead' };
}

export async function createAccountFromX(profile: XProfile): Promise<Result<AccountRow>> {
  return await createAccountFromOAuth('x', profile);
}

export async function completeXCallback(query: {
  code?: unknown;
  state?: unknown;
  error?: unknown;
  errorDescription?: unknown;
}): Promise<Result<
  | { outcome: 'login'; oneTimeCode: string; returnUri?: string }
  | { outcome: 'needs_verification'; pendingCode: string; returnUri?: string }
  | { outcome: 'link'; handle: string | null }
>> {
  const config = getConfig().x;
  if (!isXConfigured(config)) return { ok: false, error: 'X login is not configured on this instance' };

  if (typeof query.error === 'string' && query.error.length > 0) {
    return { ok: false, error: `X authorization was declined (${query.error})` };
  }
  if (typeof query.code !== 'string' || typeof query.state !== 'string') {
    return { ok: false, error: 'callback is missing code or state' };
  }

  const { rows } = await getPool().query<{
    code_verifier: string;
    purpose: 'login' | 'link';
    user_id: string | null;
    return_uri: string | null; link_session_hash: string | null;
    allow_register: boolean; client_challenge: string | null;
  }>(
    `UPDATE oauth_states SET consumed_at = now()
      WHERE state = $1 AND provider = 'x' AND consumed_at IS NULL AND expires_at > now()
      RETURNING code_verifier, purpose, user_id, return_uri, link_session_hash, allow_register, client_challenge`,
    [query.state],
  );
  if (rows.length === 0) {
    return { ok: false, error: 'this authorization has expired or was already used; start again' };
  }
  const pending = rows[0];

  let profile;
  try {
    const tokens = await exchangeCode(config, { code: query.code, codeVerifier: pending.code_verifier });
    profile = await withAvatarImage(await fetchProfile(tokens.accessToken));
  } catch (error) {
    const detail = error instanceof XOAuthError ? error.detail : undefined;
    void detail;
    return { ok: false, error: error instanceof Error ? error.message : 'X authorization failed' };
  }

  if (pending.purpose === 'link') {
    if (!pending.user_id) return { ok: false, error: 'link authorization had no account' };
    const existing = await getPool().query(
      `SELECT id, user_id FROM oauth_accounts WHERE provider = 'x' AND provider_user_id = $1`,
      [profile.id],
    );
    if (existing.rows.length > 0) {
      if (existing.rows[0].user_id === pending.user_id) {
        return { ok: true, value: { outcome: 'link', handle: profile.handle } };
      }
      return { ok: false, error: 'that X account is already linked to a different account' };
    }
    try {
      const linked = await getPool().query(
        `INSERT INTO oauth_accounts
           (user_id, provider, provider_user_id, handle, avatar_url,
            avatar_image, avatar_content_type, avatar_fetched_at)
         SELECT $1, 'x', $2, $3, $4, $5, $6,
                 CASE WHEN $5::bytea IS NULL THEN NULL ELSE now() END
           FROM (SELECT id FROM sessions WHERE user_id = $1 AND token_hash = $7
                   AND (expires_at IS NULL OR expires_at > now()) FOR SHARE) AS live_session`,
        [
          pending.user_id, profile.id, profile.handle, profile.avatarUrl,
          profile.avatarImage, profile.avatarContentType, pending.link_session_hash,
        ],
      );
      if (!linked.rowCount) return { ok: false, error: 'linking session expired; sign in again' };
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        return { ok: false, error: 'that X account is already linked to a different account' };
      }
      throw error;
    }
    await recordAuthEvent(pending.user_id, 'x_linked');
    return { ok: true, value: { outcome: 'link', handle: profile.handle } };
  }

  const link = await getPool().query<{ user_id: string }>(
    `SELECT user_id FROM oauth_accounts WHERE provider = 'x' AND provider_user_id = $1`,
    [profile.id],
  );

  if (link.rows.length > 0) {
    const userId = link.rows[0].user_id;
    await getPool().query(
      `UPDATE oauth_accounts
          SET handle = $1,
              avatar_url = COALESCE($2, avatar_url),
              avatar_image = COALESCE($3, avatar_image),
              avatar_content_type = COALESCE($4, avatar_content_type),
              avatar_fetched_at = CASE WHEN $3::bytea IS NULL THEN avatar_fetched_at ELSE now() END,
              last_login_at = now()
        WHERE provider = 'x' AND provider_user_id = $5`,
      [profile.handle, profile.avatarUrl, profile.avatarImage, profile.avatarContentType, profile.id],
    );

    const user = await loadUser({ id: userId });
    if (!user) return { ok: false, error: 'linked account no longer exists' };

    return {
      ok: true,
      value: {
        outcome: 'login',
        oneTimeCode: issueOneTimeCode(userId, { provider: 'x', clientChallenge: pending.client_challenge }),
        returnUri: pending.return_uri ?? undefined,
      },
    };
  }

  if (getConfig().turnstile) {
    const pendingCode = issuePendingOAuthRegistration('x', profile, pending.client_challenge);
    return {
      ok: true,
      value: {
        outcome: 'needs_verification',
        pendingCode,
        returnUri: pending.return_uri ?? undefined,
      },
    };
  }

  const created = await createAccountFromX(profile);
  if (!created.ok) return created;
  return {
    ok: true,
    value: {
      outcome: 'login',
      oneTimeCode: issueOneTimeCode(created.value.id, { provider: 'x', clientChallenge: pending.client_challenge }),
      returnUri: pending.return_uri ?? undefined,
    },
  };
}

export async function startGoogleAuthorization(opts: {
  purpose: 'login' | 'link';
  userId?: string;
  sessionToken?: string;
  returnUri?: string;
  allowRegister?: boolean;
  clientChallenge?: string;
}): Promise<Result<{ authorizeUrl: string; state: string }>> {
  const config = getConfig().google;
  if (!isGoogleConfigured(config)) {
    return { ok: false, error: 'Google login is not configured on this instance' };
  }
  if (opts.purpose === 'link' && (!opts.userId || !opts.sessionToken?.startsWith('ks_'))) {
    return { ok: false, error: 'linking requires a signed-in account' };
  }

  const state = generateState();
  const nonce = generateState();
  await getPool().query(`DELETE FROM oauth_states WHERE expires_at <= now()`);
  await getPool().query(
    `INSERT INTO oauth_states (state, code_verifier, purpose, provider, user_id, expires_at, return_uri, link_session_hash, allow_register, client_challenge)
     VALUES ($1, $2, $3, 'google', $4, now() + ($5 || ' milliseconds')::interval, $6, $7, $8, $9)`,
    [state, nonce, opts.purpose, opts.userId ?? null, String(OAUTH_STATE_TTL_MS), opts.returnUri ?? null,
     opts.sessionToken ? createHash('sha256').update(opts.sessionToken).digest('hex') : null,
     Boolean(opts.allowRegister), opts.clientChallenge ?? null],
  );

  return {
    ok: true,
    value: { authorizeUrl: buildGoogleAuthorizeUrl(config, { state, nonce }), state },
  };
}

export async function completeGoogleCallback(query: {
  code?: string;
  state?: string;
  error?: string;
}): Promise<Result<
  | { outcome: 'login'; oneTimeCode: string; returnUri?: string }
  | { outcome: 'needs_verification'; pendingCode: string; returnUri?: string }
  | { outcome: 'link'; handle?: string | null; returnUri?: string }
>> {
  if (query.error) return { ok: false, error: `Google returned: ${query.error}` };
  if (!query.code) return { ok: false, error: 'Google callback had no code' };
  if (!query.state) return { ok: false, error: 'Google callback had no state' };

  const config = getConfig().google;
  if (!isGoogleConfigured(config)) {
    return { ok: false, error: 'Google login is not configured on this instance' };
  }

  const { rows } = await getPool().query<{
    purpose: 'login' | 'link'; user_id: string | null; code_verifier: string | null; provider: string; return_uri: string | null; link_session_hash: string | null;
    allow_register: boolean; client_challenge: string | null;
  }>(
    `UPDATE oauth_states
        SET consumed_at = now()
      WHERE state = $1 AND consumed_at IS NULL AND expires_at > now()
      RETURNING purpose, user_id, code_verifier, provider, return_uri, link_session_hash, allow_register, client_challenge`,
    [query.state],
  );
  const pending = rows[0];
  if (!pending) return { ok: false, error: 'that sign-in link expired; try again' };
  if (pending.provider !== 'google') {
    return { ok: false, error: 'that sign-in link was started for a different provider' };
  }
  const nonce = pending.code_verifier ?? '';

  let profile;
  try {
    profile = await withAvatarImage(await exchangeGoogleCode(config, { code: query.code, nonce }));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Google authorization failed' };
  }

  if (pending.purpose === 'link') {
    if (!pending.user_id) return { ok: false, error: 'link authorization had no account' };
    const existing = await getPool().query<{ user_id: string }>(
      `SELECT user_id FROM oauth_accounts WHERE provider = 'google' AND provider_user_id = $1`,
      [profile.id],
    );
    if (existing.rows.length > 0) {
      if (existing.rows[0].user_id === pending.user_id) {
        return { ok: true, value: { outcome: 'link', handle: profile.handle } };
      }
      return { ok: false, error: 'that Google account is already linked to a different account' };
    }
    try {
      const linked = await getPool().query(
        `INSERT INTO oauth_accounts
           (user_id, provider, provider_user_id, handle, avatar_url,
            avatar_image, avatar_content_type, avatar_fetched_at)
         SELECT $1, 'google', $2, $3, $4, $5, $6,
                 CASE WHEN $5::bytea IS NULL THEN NULL ELSE now() END
           FROM (SELECT id FROM sessions WHERE user_id = $1 AND token_hash = $7
                   AND (expires_at IS NULL OR expires_at > now()) FOR SHARE) AS live_session`,
        [
          pending.user_id, profile.id, profile.handle, profile.avatarUrl,
          profile.avatarImage, profile.avatarContentType, pending.link_session_hash,
        ],
      );
      if (!linked.rowCount) return { ok: false, error: 'linking session expired; sign in again' };
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        return { ok: false, error: 'that Google account is already linked to a different account' };
      }
      throw error;
    }
    await recordAuthEvent(pending.user_id, 'google_linked');
    return { ok: true, value: { outcome: 'link', handle: profile.handle } };
  }

  const link = await getPool().query<{ user_id: string }>(
    `SELECT user_id FROM oauth_accounts WHERE provider = 'google' AND provider_user_id = $1`,
    [profile.id],
  );

  if (link.rows.length > 0) {
    const userId = link.rows[0].user_id;
    await getPool().query(
      `UPDATE oauth_accounts
          SET avatar_url = COALESCE($2, avatar_url),
              avatar_image = COALESCE($3, avatar_image),
              avatar_content_type = COALESCE($4, avatar_content_type),
              avatar_fetched_at = CASE WHEN $3::bytea IS NULL THEN avatar_fetched_at ELSE now() END,
              last_login_at = now()
        WHERE provider = 'google' AND provider_user_id = $1`,
      [profile.id, profile.avatarUrl, profile.avatarImage, profile.avatarContentType],
    );
    const user = await loadUser({ id: userId });
    if (!user) return { ok: false, error: 'linked account no longer exists' };
    return {
      ok: true,
      value: {
        outcome: 'login',
        oneTimeCode: issueOneTimeCode(userId, { provider: 'google', clientChallenge: pending.client_challenge }),
        returnUri: pending.return_uri ?? undefined,
      },
    };
  }

  if (getConfig().turnstile) {
    const pendingCode = issuePendingOAuthRegistration('google', profile, pending.client_challenge);
    return {
      ok: true,
      value: {
        outcome: 'needs_verification',
        pendingCode,
        returnUri: pending.return_uri ?? undefined,
      },
    };
  }

  const created = await createAccountFromOAuth('google', profile);
  if (!created.ok) return created;
  return {
    ok: true,
    value: {
      outcome: 'login',
      oneTimeCode: issueOneTimeCode(created.value.id, { provider: 'google', clientChallenge: pending.client_challenge }),
      returnUri: pending.return_uri ?? undefined,
    },
  };
}

export async function completeProviderSignIn(
  provider: 'x' | 'google',
  oneTimeCode: unknown,
  opts: { persistent?: boolean; clientVerifier?: string | null } = {},
): Promise<Result<{ userId: string; username: string; token: string }>> {
  if (typeof oneTimeCode !== 'string' || oneTimeCode.length === 0) {
    return { ok: false, error: 'code: required' };
  }
  const userId = redeemOneTimeCode(oneTimeCode, { provider, clientVerifier: opts.clientVerifier });
  if (!userId) return { ok: false, error: 'this sign-in link expired or was already used' };

  const user = await loadUser({ id: userId });
  if (!user) return { ok: false, error: 'linked account no longer exists' };

  const serverDek = await serverDekFor(user);
  if (!serverDek) {
    return { ok: false, error: 'account key material is unreadable; set a new password to re-key it' };
  }
  const reused = await hasUserSession(userId);
  const token = await openSession(userId, { persistent: opts.persistent });
  await recordAuthEvent(userId, `${provider}_login_${reused ? 'session_reused' : 'server_unlock'}`);
  return { ok: true, value: { userId, username: user.username, token } };
}

export async function loginMethodsFor(userId: string): Promise<{ hasPassword: boolean; providers: string[] }> {
  const user = await loadUser({ id: userId });
  const { rows } = await getPool().query<{ provider: string }>(
    `SELECT DISTINCT provider FROM oauth_accounts WHERE user_id = $1`,
    [userId],
  );
  return {
    hasPassword: Boolean(user?.password_hash),
    providers: rows.map((r) => r.provider),
  };
}

export async function unlinkProvider(ctx: AuthContext, provider: string): Promise<Result<void>> {
  if (provider !== 'x' && provider !== 'google') {
    return { ok: false, error: 'unsupported provider' };
  }

  let unlinked = false;
  const outcome = await withTransaction(async (client) => {
    const locked = await client.query<{ has_password: boolean }>(
      `SELECT password_hash IS NOT NULL AS has_password FROM users WHERE id = $1 FOR UPDATE`,
      [ctx.userId],
    );
    if (locked.rowCount === 0) return { ok: false as const, error: 'account not found' };
    const { rows } = await client.query<{ provider: string }>(
      `SELECT DISTINCT provider FROM oauth_accounts WHERE user_id = $1`,
      [ctx.userId],
    );
    const others = rows.map((r) => r.provider).filter((p) => p !== provider);
    if (!locked.rows[0].has_password && others.length === 0) {
      return {
        ok: false as const,
        error: 'this is the only way into the account — set an account name and password first',
      };
    }
    const { rowCount } = await client.query(
      `DELETE FROM oauth_accounts WHERE user_id = $1 AND provider = $2`,
      [ctx.userId, provider],
    );
    unlinked = Boolean(rowCount);
    return { ok: true as const, value: undefined };
  });
  if (outcome.ok) {
    await recordAuthEvent(ctx.userId, unlinked ? `${provider}_unlinked` : `${provider}_unlink_noop`);
  }
  return outcome;
}

export async function unlinkX(ctx: AuthContext): Promise<Result<void>> {
  return await unlinkProvider(ctx, 'x');
}

export async function listOAuthLinks(userId: string, provider?: string): Promise<{
  provider: string; handle: string | null; avatarUrl: string | null; hasAvatar: boolean;
  linkedAt: string; lastLoginAt: string | null;
}[]> {
  const { rows } = await getPool().query<{
    provider: string; handle: string | null; avatar_url: string | null;
    has_avatar: boolean; linked_at: Date; last_login_at: Date | null;
  }>(
    `SELECT provider, handle, avatar_url,
            avatar_image IS NOT NULL AS has_avatar,
            linked_at, last_login_at
       FROM oauth_accounts
      WHERE user_id = $1 AND ($2::text IS NULL OR provider = $2)
      ORDER BY linked_at DESC`,
    [userId, provider ?? null],
  );
  return rows.map((r) => ({
    provider: r.provider,
    handle: r.handle,
    avatarUrl: r.avatar_url,
    hasAvatar: r.has_avatar === true,
    linkedAt: r.linked_at.toISOString(),
    lastLoginAt: r.last_login_at ? r.last_login_at.toISOString() : null,
  }));
}

export async function listXLinks(userId: string): Promise<{
  provider: string; handle: string | null; avatarUrl: string | null; hasAvatar: boolean;
  linkedAt: string; lastLoginAt: string | null;
}[]> {
  return await listOAuthLinks(userId, 'x');
}

export async function loginOverview(userId: string): Promise<{
  username: string;
  hasPassword: boolean;
  providers: string[];
  recoveryRisk: boolean;
}> {
  const user = await loadUser({ id: userId });
  const { hasPassword, providers } = await loginMethodsFor(userId);
  return {
    username: user?.username ?? '',
    hasPassword,
    providers,
    recoveryRisk: !hasPassword && providers.length > 0,
  };
}
