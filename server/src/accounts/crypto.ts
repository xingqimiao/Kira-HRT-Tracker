/**
 * Shared account types, password/token hashing, credential locking, and DEK key material helpers.
 */
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { PoolClient } from 'pg';

import { runPasswordWork } from '../capacity.ts';
import { getPool } from '../db.ts';
import { getConfig } from '../config.ts';
import { unwrapKey } from '../keyProvider.ts';
import {
  readMetadata,
  unwrapWithServer,
  xorKeys,
  passwordEnvelopeOf,
  type EncryptionMetadata,
} from '../session.ts';
import type { Result } from '../domain.ts';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, size: number) => Promise<Buffer>;
const PASSWORD_SALT_BYTES = 16;
const PASSWORD_HASH_BYTES = 64;
const PASSWORD_HASH_PREFIX = 'scrypt$16384$8$1';

export const DUMMY_PASSWORD_HASH = [
  PASSWORD_HASH_PREFIX,
  Buffer.alloc(PASSWORD_SALT_BYTES).toString('base64'),
  Buffer.alloc(PASSWORD_HASH_BYTES).toString('base64'),
].join('$');

/** Failed unlocks within one window before the account locks. */
export const MAX_FAILED_UNLOCKS = 5;
export const FAILED_UNLOCK_WINDOW_MS = 15 * 60 * 1000;
export const LOCKOUT_MS = 15 * 60 * 1000;
/** In-flight OAuth authorizations. Long enough to scan a QR / read a consent screen. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export interface AccountRow {
  id: string;
  username: string;
  display_name: string | null;
  password_hash: string | null;
  password_set_at: Date | null;
  wrapped_dek: unknown;
  encryption_metadata: unknown;
  key_generation: string;
  failed_unlocks: number;
  locked_until: Date | null;
  /** Needed for the deletion tombstone: "how long after signing up do people leave". */
  created_at: Date;
}

export interface RegistrationResult {
  userId: string;
  username: string;
  /** Issued by registration itself: there is nothing left to confirm. */
  token: string;
  /** This device's exemption from the sign-in lockout — see `devicePassFor`. */
  devicePass: string | null;
}

export interface UnlockedAccount {
  userId: string;
  username: string;
  token: string;
  /** Null on an account with no password: there is no lock to be exempt from. */
  devicePass: string | null;
}

export function devicePassFor(userId: string, passwordHash: string | null): string | null {
  if (!passwordHash) return null;
  return createHmac('sha256', passwordHash).update(`device:${userId}`).digest('base64url');
}

export function devicePassValid(user: AccountRow, candidate: unknown): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const expected = devicePassFor(user.id, user.password_hash);
  if (!expected) return false;
  const given = Buffer.from(candidate);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const derived = await runPasswordWork(() => scryptAsync(password, salt, PASSWORD_HASH_BYTES));
  return `${PASSWORD_HASH_PREFIX}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  const derived = await runPasswordWork(() => scryptAsync(password, salt, expected.length));
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function validateUsername(raw: unknown): Result<string> {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{3,30}$/.test(raw)) {
    return { ok: false, error: 'username: 3–30 characters, letters/digits/underscore/hyphen only' };
  }
  return { ok: true, value: raw };
}

export function validatePassword(raw: unknown): Result<string> {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 128) {
    return { ok: false, error: 'password: must be 8–128 characters' };
  }
  return { ok: true, value: raw };
}

/** Turn an X handle into a local username that satisfies `validateUsername`. */
export function usernameFromHandle(handle: string | null): string {
  const base = (handle ?? 'x')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 24);
  return base.length >= 3 ? base : `x_${base || 'user'}`.slice(0, 30);
}

export async function loadUser(where: { id?: string; username?: string }): Promise<AccountRow | null> {
  const column = where.id ? 'id' : 'username';
  const value = where.id ?? where.username;
  const { rows } = await getPool().query<AccountRow>(
    `SELECT id, username, display_name, password_hash, password_set_at, wrapped_dek,
            encryption_metadata,
            key_generation, failed_unlocks, locked_until,
            created_at
       FROM users WHERE ${column} = $1`,
    [value],
  );
  return rows[0] ?? null;
}

export function isComplete(user: AccountRow): boolean {
  return user.password_set_at !== null;
}

export function metadataFor(user: AccountRow): EncryptionMetadata {
  const metadata = readMetadata(user.encryption_metadata);
  if (!metadata.wrappers.password && user.wrapped_dek) {
    return { version: metadata.version, dek: metadata.dek, wrappers: { ...metadata.wrappers, password: user.wrapped_dek as never } };
  }
  return metadata;
}

export async function lockCredentialSnapshot(client: PoolClient, user: AccountRow): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT id FROM users WHERE id = $1 AND key_generation = $2
       AND password_hash IS NOT DISTINCT FROM $3 FOR UPDATE`,
    [user.id, user.key_generation, user.password_hash],
  );
  return rowCount === 1;
}

export async function revokeCredentials(client: PoolClient, userId: string): Promise<void> {
  await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  await client.query('DELETE FROM api_tokens WHERE user_id = $1', [userId]);
  await client.query('DELETE FROM device_tokens WHERE user_id = $1', [userId]);
}

export async function saveMetadata(userId: string, metadata: EncryptionMetadata, client?: PoolClient): Promise<void> {
  const legacy = passwordEnvelopeOf(metadata);
  const query = `UPDATE users SET encryption_metadata = $2, wrapped_dek = $3, updated_at = now() WHERE id = $1`;
  const params = [userId, JSON.stringify(metadata), legacy ? JSON.stringify(legacy) : null];
  if (client) {
    await client.query(query, params);
    return;
  }
  await getPool().query(query, params);
}

export class RotationRefusedError extends Error {
  constructor() {
    super('rotation found unreadable records');
  }
}

export async function repairBareDek(
  metadata: EncryptionMetadata,
  opened: string,
  recordKey: string,
  userId: string,
): Promise<string> {
  if (opened !== recordKey || !metadata.pad) return opened;
  const provider = getConfig();
  if (!provider.kms && !provider.localMasterKey) return opened;
  const h = await unwrapKey(metadata.pad, userId, 'pad');
  if (!h) return opened;
  return xorKeys(opened, h);
}

export async function serverDekFor(user: AccountRow): Promise<string | null> {
  return await unwrapWithServer(metadataFor(user), user.id);
}

export async function recordKeyFor(user: AccountRow): Promise<string | null> {
  const dekPlain = await serverDekFor(user);
  if (!dekPlain) return null;
  const metadata = metadataFor(user);
  if (!metadata.pad) return dekPlain;
  const provider = getConfig();
  if (!provider.kms && !provider.localMasterKey) return null;
  const h = await unwrapKey(metadata.pad, user.id, 'pad');
  if (!h) return null;
  return xorKeys(dekPlain, h);
}

export async function recordAuthEvent(userId: string, kind: string, ip?: string): Promise<void> {
  await getPool()
    .query(`INSERT INTO auth_events (user_id, kind, ip) VALUES ($1, $2, $3)`, [userId, kind, ip ?? null])
    .catch(() => undefined); // never fail a login because audit logging hiccuped
}
