/**
 * Durable agent API tokens (`hrt_…`): mint, list, rename, revoke, and resolve.
 */
import { randomBytes } from 'node:crypto';
import { getPool } from '../db.ts';
import { hashToken } from './crypto.ts';

export async function mintApiToken(userId: string, name: string, ttlDays: number | null = null): Promise<string> {
  const token = `hrt_${randomBytes(32).toString('base64url')}`;
  const expiresAt = ttlDays === null ? null : new Date(Date.now() + ttlDays * 86_400_000).toISOString();
  await getPool().query(
    `INSERT INTO api_tokens (user_id, name, token_hash, expires_at) VALUES ($1, $2, $3, $4)`,
    [userId, name, hashToken(token), expiresAt],
  );
  return token;
}

export async function listApiTokens(userId: string): Promise<{
  id: string; name: string; createdAt: string; lastUsedAt: string | null; expiresAt: string | null;
}[]> {
  const { rows } = await getPool().query(
    `SELECT id, name, created_at, last_used_at, expires_at
       FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
  }));
}

export async function renameApiToken(userId: string, id: string, name: string): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE api_tokens SET name = $3 WHERE id = $1 AND user_id = $2`,
    [id, userId, name],
  );
  return (rowCount ?? 0) > 0;
}

export async function revokeApiToken(userId: string, id: string): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `DELETE FROM api_tokens WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return (rowCount ?? 0) > 0;
}

export async function resolveApiToken(token: string): Promise<string | null> {
  if (typeof token !== 'string' || !token.startsWith('hrt_')) return null;
  const { rows } = await getPool().query<{ user_id: string }>(
    `SELECT user_id FROM api_tokens
      WHERE token_hash = $1 AND (expires_at IS NULL OR expires_at > now())`,
    [hashToken(token)],
  );
  if (rows.length === 0) return null;
  await getPool().query(`UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1`, [hashToken(token)]);
  return rows[0].user_id;
}
