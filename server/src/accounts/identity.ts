/**
 * Core account lifecycle: registration, password unlock/lockout, key rotation,
 * credential binding, context resolution, and account deletion.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { getPool, withTransaction } from '../db.ts';
import { getConfig } from '../config.ts';
import { settings } from '../settings.ts';
import { RecordService } from '../records.ts';
import { unwrapKey, wrapKey } from '../keyProvider.ts';
import {
  openSession,
  closeSession,
  closeUserSessions,
  lookupSession,
  createKeyMaterial,
  unwrapWithPassword,
  addServerWrapper,
  setPasswordWrapper,
  xorKeys,
  passwordEnvelopeOf,
} from '../session.ts';
import type { Result } from '../domain.ts';
import type { AuthContext, ContextDenial } from '../types.ts';
import {
  DUMMY_PASSWORD_HASH,
  FAILED_UNLOCK_WINDOW_MS,
  MAX_FAILED_UNLOCKS,
  LOCKOUT_MS,
  RotationRefusedError,
  devicePassFor,
  devicePassValid,
  hashPassword,
  verifyPassword,
  validateUsername,
  validatePassword,
  loadUser,
  metadataFor,
  lockCredentialSnapshot,
  revokeCredentials,
  saveMetadata,
  repairBareDek,
  serverDekFor,
  recordKeyFor,
  recordAuthEvent,
  type RegistrationResult,
  type UnlockedAccount,
} from './crypto.ts';
import { resolveApiToken } from './tokens.ts';

export async function register(
  usernameRaw: unknown,
  passwordRaw: unknown,
  opts: { persistent?: boolean } = {},
): Promise<Result<RegistrationResult>> {
  const username = validateUsername(usernameRaw);
  if (!username.ok) return username;
  const password = validatePassword(passwordRaw);
  if (!password.ok) return password;

  const userId = randomUUID();
  const { metadata } = await createKeyMaterial(password.value, userId);
  const passwordHash = await hashPassword(password.value);

  try {
    await withTransaction(async (client) => {
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE username = $1 FOR UPDATE`,
        [username.value],
      );
      if (existing.rows.length > 0) {
        throw Object.assign(new Error('username is already taken'), { taken: true });
      }

      await client.query(
        `INSERT INTO users (id, username, password_hash, password_set_at, wrapped_dek,
                            encryption_metadata, failed_unlocks)
         VALUES ($1, $2, $3, now(), $4, $5, 0)`,
        [
          userId,
          username.value,
          passwordHash,
          JSON.stringify(passwordEnvelopeOf(metadata)),
          JSON.stringify(metadata),
        ],
      );
    });
  } catch (error) {
    if ((error as { taken?: boolean }).taken) {
      return { ok: false, error: 'username is already taken' };
    }
    if ((error as { code?: string }).code === '23505') {
      return { ok: false, error: 'username is already taken' };
    }
    throw error;
  }

  await settings.upsert(userId, { hrtMode: 'transfem' }).catch(() => undefined);
  const token = await openSession(userId, { persistent: opts.persistent });

  return {
    ok: true,
    value: { userId, username: username.value, token, devicePass: devicePassFor(userId, passwordHash) },
  };
}

async function noteFailedUnlock(userId: string | null): Promise<void> {
  // Recheck the window and lock with the row locked so concurrent failures cannot
  // lose increments or extend an already active lock.
  await getPool().query(
    `WITH attempt AS (
       SELECT id, CASE WHEN locked_until IS NULL AND failed_unlock_window_expires_at > now()
                       THEN failed_unlocks + 1 ELSE 1 END AS failure_count
         FROM users
        WHERE id = $1 AND (locked_until IS NULL OR locked_until <= now())
          FOR UPDATE
     )
     UPDATE users AS u
        SET failed_unlocks = attempt.failure_count,
            failed_unlock_window_expires_at = CASE WHEN attempt.failure_count = 1
              THEN now() + $3::integer * interval '1 millisecond' ELSE u.failed_unlock_window_expires_at END,
            locked_until = CASE WHEN attempt.failure_count >= $2
              THEN now() + $4::integer * interval '1 millisecond' ELSE NULL END,
            updated_at = now()
       FROM attempt
      WHERE u.id = attempt.id`,
    [userId, MAX_FAILED_UNLOCKS, FAILED_UNLOCK_WINDOW_MS, LOCKOUT_MS],
  );
}

export async function unlock(
  usernameRaw: unknown,
  passwordRaw: unknown,
  opts: { persistent?: boolean; devicePass?: unknown } = {},
): Promise<Result<UnlockedAccount>> {
  const generic = { ok: false as const, error: 'invalid credentials' };
  const username = validateUsername(usernameRaw);
  if (!username.ok) return generic;
  const password = validatePassword(passwordRaw);
  if (!password.ok) return generic;

  const user = await loadUser({ username: username.value });
  const locked = user?.locked_until && user.locked_until.getTime() > Date.now();
  if (!user?.password_hash || (locked && !devicePassValid(user, opts.devicePass))) {
    // Match the work of a failed password check without testing a locked account's
    // real password or changing any account's failure budget.
    await verifyPassword(password.value, DUMMY_PASSWORD_HASH);
    await noteFailedUnlock(null);
    return generic;
  }

  if (!(await verifyPassword(password.value, user.password_hash))) {
    await noteFailedUnlock(user.id);
    return generic;
  }

  const metadata = metadataFor(user);
  const dek = await unwrapWithPassword(metadata, password.value, user.id);
  if (dek === null) {
    return { ok: false, error: 'account key material is unreadable; set a new password to re-key it' };
  }

  const upgrade = metadata.wrappers.server ? null : await addServerWrapper(metadata, dek, user.id);
  const token = await withTransaction(async (client) => {
    if (!await lockCredentialSnapshot(client, user)) return null;
    await client.query(
      `UPDATE users SET failed_unlocks = 0, failed_unlock_window_expires_at = NULL, locked_until = NULL WHERE id = $1`,
      [user.id],
    );
    if (upgrade) await saveMetadata(user.id, upgrade, client);
    return openSession(user.id, { persistent: opts.persistent }, client);
  });
  if (!token) return generic;
  await recordAuthEvent(user.id, 'unlock');

  return {
    ok: true,
    value: { userId: user.id, username: user.username, token, devicePass: devicePassFor(user.id, user.password_hash) },
  };
}

export async function resolveApiContext(token: string): Promise<AuthContext | ContextDenial | null> {
  if (token.startsWith('ks_')) {
    const session = await lookupSession(token);
    if (!session) return null;
    const sessionUser = await loadUser({ id: session.userId });
    if (!sessionUser) return null;
    const sessionKey = await recordKeyFor(sessionUser);
    if (!sessionKey) return { denied: 'locked' };
    return { userId: session.userId, recordKey: sessionKey, keyGeneration: sessionUser.key_generation };
  }
  const userId = await resolveApiToken(token);
  if (!userId) return null;

  const user = await loadUser({ id: userId });
  if (!user) return null;

  const recordKey = await recordKeyFor(user);
  if (!recordKey) return { denied: 'locked' };
  return { userId, recordKey, keyGeneration: user.key_generation };
}

export async function resolveContextForUser(userId: string): Promise<AuthContext | ContextDenial | null> {
  const user = await loadUser({ id: userId });
  if (!user) return null;
  const recordKey = await recordKeyFor(user);
  if (!recordKey) return { denied: 'locked' };
  return { userId, recordKey, keyGeneration: user.key_generation };
}

export async function lock(token: string): Promise<void> {
  await closeSession(token);
}

export async function changePassword(
  ctx: AuthContext,
  currentPassword: unknown,
  newPasswordRaw: unknown,
): Promise<Result<void>> {
  const newPassword = validatePassword(newPasswordRaw);
  if (!newPassword.ok) return newPassword;

  const user = await loadUser({ id: ctx.userId });
  if (!user) return { ok: false, error: 'account not found' };
  if (user.locked_until && user.locked_until.getTime() > Date.now()) {
    return { ok: false, error: 'account is temporarily locked; try again later' };
  }
  if (!(await verifyPassword(String(currentPassword), user.password_hash))) {
    await noteFailedUnlock(user.id);
    return { ok: false, error: 'current password is incorrect' };
  }

  const opened = await unwrapWithPassword(metadataFor(user), String(currentPassword), ctx.userId);
  if (!opened) return { ok: false, error: 'current password does not open the account key' };
  const bareDek = await repairBareDek(metadataFor(user), opened, ctx.recordKey, ctx.userId);
  const metadata = await setPasswordWrapper(metadataFor(user), bareDek, newPassword.value, ctx.userId);
  const passwordHash = await hashPassword(newPassword.value);
  const changed = await withTransaction(async (client) => {
    if (!await lockCredentialSnapshot(client, user)) return false;
    await client.query(
      `UPDATE users SET password_hash = $1, password_set_at = COALESCE(password_set_at, now())
       WHERE id = $2`, [passwordHash, ctx.userId],
    );
    await saveMetadata(ctx.userId, metadata, client);
    await revokeCredentials(client, ctx.userId);
    return true;
  });
  if (!changed) return { ok: false, error: 'account credentials changed; try again' };
  await recordAuthEvent(ctx.userId, 'password_change');
  return { ok: true, value: undefined };
}

export async function rotateKeys(
  ctx: AuthContext,
  passwordRaw: unknown,
): Promise<Result<{ records: number; unreadable: number }>> {
  const password = validatePassword(passwordRaw);
  if (!password.ok) return password;

  const user = await loadUser({ id: ctx.userId });
  if (!user) return { ok: false, error: 'account not found' };
  if (user.locked_until && user.locked_until.getTime() > Date.now()) {
    return { ok: false, error: 'account is temporarily locked; try again later' };
  }
  if (!user.password_hash) {
    return { ok: false, error: 'bind a password to this account before rotating its key' };
  }
  if (!(await verifyPassword(password.value, user.password_hash))) {
    await noteFailedUnlock(user.id);
    return { ok: false, error: 'password is incorrect' };
  }

  const metadata = metadataFor(user);
  const dekPlain = await unwrapWithPassword(metadata, password.value, ctx.userId);
  if (!dekPlain) {
    return { ok: false, error: 'the password does not open this account’s key' };
  }
  const provider = getConfig();
  if (!provider.kms && !provider.localMasterKey) return { ok: false, error: 'key rotation requires a deployment master key' };

  if (metadata.pad) {
    const h = await unwrapKey(metadata.pad, ctx.userId, 'pad');
    if (!h) return { ok: false, error: 'the deployment key half could not be opened' };
    const oldR = xorKeys(dekPlain, h);
    if (oldR !== ctx.recordKey) {
      return { ok: false, error: 'the password does not open this account’s current key' };
    }
    const newH = randomBytes(32).toString('base64');
    const newR = xorKeys(dekPlain, newH);
    const pad = (await wrapKey(newH, ctx.userId, 'pad'))!;
    const reencrypted = await withTransaction(async (client) => {
      if (!await lockCredentialSnapshot(client, user)) return 'stale' as const;
      const { reencrypted: count, unreadable } = await RecordService.reencryptAll(
        ctx.userId,
        Buffer.from(oldR, 'base64'),
        Buffer.from(newR, 'base64'),
        client,
      );
      if (unreadable > 0) throw new RotationRefusedError();
      await saveMetadata(ctx.userId, { ...metadata, pad }, client);
      await client.query('UPDATE users SET key_generation = key_generation + 1 WHERE id = $1', [ctx.userId]);
      return count;
    }).catch((error) => {
      if (error instanceof RotationRefusedError) return null;
      throw error;
    });
    if (reencrypted === 'stale') return { ok: false, error: 'account credentials changed; retry rotation' };
    if (reencrypted === null) {
      return { ok: false, error: 'rotation found unreadable records; key material unchanged' };
    }
    await recordAuthEvent(ctx.userId, 'key_rotation');
    return { ok: true, value: { records: reencrypted, unreadable: 0 } };
  }

  if (dekPlain !== ctx.recordKey) {
    return { ok: false, error: 'the password does not open this account’s current key' };
  }
  const newDek = randomBytes(32).toString('base64');
  const next = await addServerWrapper(
    await setPasswordWrapper(metadata, newDek, password.value, ctx.userId),
    newDek,
    ctx.userId,
  );
  const reencrypted = await withTransaction(async (client) => {
    if (!await lockCredentialSnapshot(client, user)) return 'stale' as const;
    const { reencrypted: count, unreadable } = await RecordService.reencryptAll(
      ctx.userId,
      Buffer.from(dekPlain, 'base64'),
      Buffer.from(newDek, 'base64'),
      client,
    );
    if (unreadable > 0) throw new RotationRefusedError();
    await saveMetadata(ctx.userId, next, client);
    await client.query('UPDATE users SET key_generation = key_generation + 1 WHERE id = $1', [ctx.userId]);
    return count;
  }).catch((error) => {
    if (error instanceof RotationRefusedError) return null;
    throw error;
  });
  if (reencrypted === 'stale') return { ok: false, error: 'account credentials changed; retry rotation' };
  if (reencrypted === null) {
    return { ok: false, error: 'rotation found unreadable records; key material unchanged' };
  }
  await recordAuthEvent(ctx.userId, 'key_rotation');
  return { ok: true, value: { records: reencrypted, unreadable: 0 } };
}

export async function hasBoundCredentials(userId: string): Promise<boolean> {
  const user = await loadUser({ id: userId });
  return user?.password_set_at !== null && user?.password_set_at !== undefined;
}

export async function deleteAccount(
  ctx: AuthContext,
  passwordRaw: unknown,
  opts: { reason?: unknown } = {},
): Promise<Result<{ deleted: true }>> {
  const user = await loadUser({ id: ctx.userId });
  if (!user) return { ok: false, error: 'account not found' };

  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    return { ok: false, error: 'too many failed attempts; try again later' };
  }

  const generic = { ok: false as const, error: 'invalid credentials' };

  if (!(await verifyPassword(String(passwordRaw ?? ''), user.password_hash))) {
    await noteFailedUnlock(user.id);
    return generic;
  }

  const reason =
    typeof opts.reason === 'string' && opts.reason.length > 0 && opts.reason.length <= 120
      ? opts.reason
      : 'user_requested';

  await withTransaction(async (client) => {
    await client.query(`DELETE FROM auth_events WHERE user_id = $1`, [user.id]);
    await client.query(`INSERT INTO deletion_log (reason, user_created_at) VALUES ($1, $2)`, [
      reason,
      user.created_at,
    ]);
    await client.query(`DELETE FROM users WHERE id = $1`, [user.id]);
  });

  await closeUserSessions(ctx.userId);

  return { ok: true, value: { deleted: true } };
}

export async function bindCredentials(
  ctx: AuthContext,
  usernameRaw: unknown,
  passwordRaw: unknown,
  currentPasswordRaw: unknown = undefined,
): Promise<Result<{ username: string }>> {
  const username = validateUsername(usernameRaw);
  if (!username.ok) return username;
  const password = validatePassword(passwordRaw);
  if (!password.ok) return password;

  const user = await loadUser({ id: ctx.userId });
  if (!user) return { ok: false, error: 'account not found' };

  if (user.password_hash) {
    if (user.locked_until && user.locked_until.getTime() > Date.now()) {
      return { ok: false, error: 'account is temporarily locked; try again later' };
    }
    const okCurrent = await verifyPassword(String(currentPasswordRaw ?? ''), user.password_hash);
    if (!okCurrent) {
      await noteFailedUnlock(user.id);
      return { ok: false as const, error: 'current password is incorrect' };
    }
  }

  if (username.value !== user.username) {
    const taken = await loadUser({ username: username.value });
    if (taken) return { ok: false, error: 'username_taken' };
  }

  const passwordHash = await hashPassword(password.value);

  const bareDek = await serverDekFor(user);
  if (!bareDek) return { ok: false, error: 'account key material is unreadable' };
  const metadata = await setPasswordWrapper(metadataFor(user), bareDek, password.value, ctx.userId);
  const legacy = passwordEnvelopeOf(metadata);

  try {
    const changed = await withTransaction(async (client) => {
      if (!await lockCredentialSnapshot(client, user)) return false;
      await client.query(
        `UPDATE users
            SET username = $2, password_hash = $3,
                password_set_at = COALESCE(password_set_at, now()),
                encryption_metadata = $4, wrapped_dek = $5,
                updated_at = now()
          WHERE id = $1`,
        [
          ctx.userId,
          username.value,
          passwordHash,
          JSON.stringify(metadata),
          legacy ? JSON.stringify(legacy) : null,
        ],
      );
      if (user.password_hash) await revokeCredentials(client, ctx.userId);
      return true;
    });
    if (!changed) return { ok: false, error: 'account credentials changed; try again' };
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      return { ok: false, error: 'username_taken' };
    }
    throw error;
  }

  await recordAuthEvent(ctx.userId, 'credentials_bound');
  return { ok: true, value: { username: username.value } };
}
