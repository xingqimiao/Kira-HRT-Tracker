/**
 * Operator broadcast announcements (targeted by version, platform, language, and window).
 *
 * Served publicly via `GET /announcements` (read-only, zero PII) and managed via
 * the operator CLI (`node dist/index.cjs announce ...`).
 */
import { getPool } from './db.ts';

export type AnnouncementKind = 'general' | 'privacy' | 'maintenance';

export interface AnnouncementItem {
  id: string;
  kind: AnnouncementKind;
  title: string;
  body: string;
  action_label: string | null;
  action_url: string | null;
  min_version: string | null;
  max_version: string | null;
  platforms: string[] | null;
  langs: string[] | null;
  dismissible: boolean;
  priority: number;
  starts_at: string | null;
  expires_at: string | null;
  created_at: string;
}

interface AnnouncementRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  action_label: string | null;
  action_url: string | null;
  min_version: string | null;
  max_version: string | null;
  platforms: string[] | null;
  langs: string[] | null;
  dismissible: boolean;
  priority: number;
  starts_at: Date | null;
  expires_at: Date | null;
  active?: boolean;
  created_at: Date;
}

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function toItem(row: AnnouncementRow): AnnouncementItem {
  const kind: AnnouncementKind =
    row.kind === 'privacy' || row.kind === 'maintenance' ? row.kind : 'general';
  return {
    id: row.id,
    kind,
    title: row.title,
    body: row.body,
    action_label: row.action_label,
    action_url: safeHttpsUrl(row.action_url),
    min_version: row.min_version,
    max_version: row.max_version,
    platforms: row.platforms,
    langs: row.langs,
    dismissible: row.dismissible,
    priority: row.priority,
    starts_at: row.starts_at ? row.starts_at.toISOString() : null,
    expires_at: row.expires_at ? row.expires_at.toISOString() : null,
    created_at: row.created_at.toISOString(),
  };
}

export async function listActiveAnnouncements(now = new Date()): Promise<AnnouncementItem[]> {
  const { rows } = await getPool().query<AnnouncementRow>(
    `SELECT id, kind, title, body, action_label, action_url,
            min_version, max_version, platforms, langs,
            dismissible, priority, starts_at, expires_at, created_at
       FROM announcements
      WHERE active = true
        AND (starts_at IS NULL OR starts_at <= $1)
        AND (expires_at IS NULL OR expires_at > $1)
      ORDER BY priority DESC, created_at DESC
      LIMIT 20`,
    [now],
  );
  return rows.map(toItem);
}

export async function listAllAnnouncements(): Promise<(AnnouncementItem & { active: boolean })[]> {
  const { rows } = await getPool().query<AnnouncementRow>(
    `SELECT id, kind, title, body, action_label, action_url,
            min_version, max_version, platforms, langs,
            dismissible, priority, starts_at, expires_at, active, created_at
       FROM announcements
      ORDER BY active DESC, priority DESC, created_at DESC`,
  );
  return rows.map((row) => ({ ...toItem(row), active: row.active !== false }));
}

export interface UpsertAnnouncementInput {
  id: string;
  kind?: AnnouncementKind;
  title: string;
  body: string;
  actionLabel?: string | null;
  actionUrl?: string | null;
  minVersion?: string | null;
  maxVersion?: string | null;
  platforms?: string[] | null;
  langs?: string[] | null;
  dismissible?: boolean;
  priority?: number;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  active?: boolean;
}

export async function upsertAnnouncement(input: UpsertAnnouncementInput): Promise<AnnouncementItem> {
  const id = input.id.trim();
  if (!id || id.length > 64) throw new Error('announcement id must be 1..64 characters');
  if (!input.title.trim()) throw new Error('announcement title is required');
  if (!input.body.trim()) throw new Error('announcement body is required');
  const rawActionUrl = input.actionUrl?.trim() || null;
  const actionUrl = rawActionUrl ? safeHttpsUrl(rawActionUrl) : null;
  if (rawActionUrl && !actionUrl) {
    throw new Error('announcement action_url must be a valid https:// URL');
  }

  const { rows } = await getPool().query<AnnouncementRow>(
    `INSERT INTO announcements (
        id, kind, title, body, action_label, action_url,
        min_version, max_version, platforms, langs,
        dismissible, priority, starts_at, expires_at, active
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (id) DO UPDATE SET
        kind = EXCLUDED.kind,
        title = EXCLUDED.title,
        body = EXCLUDED.body,
        action_label = EXCLUDED.action_label,
        action_url = EXCLUDED.action_url,
        min_version = EXCLUDED.min_version,
        max_version = EXCLUDED.max_version,
        platforms = EXCLUDED.platforms,
        langs = EXCLUDED.langs,
        dismissible = EXCLUDED.dismissible,
        priority = EXCLUDED.priority,
        starts_at = EXCLUDED.starts_at,
        expires_at = EXCLUDED.expires_at,
        active = EXCLUDED.active
     RETURNING id, kind, title, body, action_label, action_url,
               min_version, max_version, platforms, langs,
               dismissible, priority, starts_at, expires_at, created_at`,
    [
      id,
      input.kind ?? 'general',
      input.title.trim(),
      input.body.trim(),
      input.actionLabel?.trim() || null,
      actionUrl,
      input.minVersion?.trim() || null,
      input.maxVersion?.trim() || null,
      input.platforms && input.platforms.length > 0 ? input.platforms : null,
      input.langs && input.langs.length > 0 ? input.langs : null,
      input.dismissible !== false,
      input.priority ?? 0,
      input.startsAt ?? null,
      input.expiresAt ?? null,
      input.active !== false,
    ],
  );
  return toItem(rows[0]!);
}

export async function setAnnouncementActive(id: string, active: boolean): Promise<boolean> {
  const { rowCount } = await getPool().query(
    'UPDATE announcements SET active = $2 WHERE id = $1',
    [id, active],
  );
  return (rowCount ?? 0) > 0;
}

export async function deleteAnnouncement(id: string): Promise<boolean> {
  const { rowCount } = await getPool().query(
    'DELETE FROM announcements WHERE id = $1',
    [id],
  );
  return (rowCount ?? 0) > 0;
}
