import { randomUUID } from 'node:crypto';
import { getPool } from './db.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_TOKEN_RE = /^[0-9A-Za-z._/+:-]{1,32}$/;
const DEFAULT_TELEMETRY_URL = 'https://api.kiramyao.com/hrt/telemetry/self-host';
const STARTUP_DELAY_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PING_TIMEOUT_MS = 5_000;

export interface SelfHostPingInput {
  instanceId: string;
  version: string;
  arch: string;
}

export interface SelfHostBucket {
  key: string;
  count: number;
}

export interface SelfHostStatsReport {
  total: number;
  active7d: number;
  active30d: number;
  byVersion: SelfHostBucket[];
  byArch: SelfHostBucket[];
}

export function validateSelfHostPing(raw: unknown): SelfHostPingInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const instanceId = typeof obj.instanceId === 'string' ? obj.instanceId.trim().toLowerCase() : '';
  const version = typeof obj.version === 'string' ? obj.version.trim().slice(0, 32) : '';
  const arch = typeof obj.arch === 'string' ? obj.arch.trim().slice(0, 32) : '';
  if (!UUID_RE.test(instanceId)) return null;
  if (!SAFE_TOKEN_RE.test(version) || !SAFE_TOKEN_RE.test(arch)) return null;
  return { instanceId, version, arch };
}

/** Upsert an anonymous self-hosted instance heartbeat. Stores no IP, domain, or user data. */
export async function recordSelfHostPing(input: SelfHostPingInput): Promise<void> {
  await getPool().query(
    `INSERT INTO self_host_instances (instance_id, version, arch, first_seen_at, last_seen_at)
     VALUES ($1::uuid, $2::text, $3::text, now(), now())
     ON CONFLICT (instance_id) DO UPDATE
       SET version = EXCLUDED.version,
           arch = EXCLUDED.arch,
           last_seen_at = now()`,
    [input.instanceId, input.version, input.arch],
  );
}

/** Aggregate counts of self-hosted instances for operator CLI (`node dist/index.cjs stats`). */
export async function getSelfHostStats(): Promise<SelfHostStatsReport> {
  const pool = getPool();
  const [summaryRes, versionRes, archRes] = await Promise.all([
    pool.query<{ total: string; active7d: string; active30d: string }>(
      `SELECT
         count(*)::text AS total,
         count(*) FILTER (WHERE last_seen_at >= now() - interval '7 days')::text AS active7d,
         count(*) FILTER (WHERE last_seen_at >= now() - interval '30 days')::text AS active30d
       FROM self_host_instances`,
    ),
    pool.query<{ key: string; count: string }>(
      `SELECT version AS key, count(*)::text AS count
       FROM self_host_instances
       WHERE last_seen_at >= now() - interval '30 days'
       GROUP BY version
       ORDER BY count(*) DESC, version DESC
       LIMIT 20`,
    ),
    pool.query<{ key: string; count: string }>(
      `SELECT arch AS key, count(*)::text AS count
       FROM self_host_instances
       WHERE last_seen_at >= now() - interval '30 days'
       GROUP BY arch
       ORDER BY count(*) DESC, arch ASC
       LIMIT 20`,
    ),
  ]);
  const row = summaryRes.rows[0];
  return {
    total: Number(row?.total ?? 0),
    active7d: Number(row?.active7d ?? 0),
    active30d: Number(row?.active30d ?? 0),
    byVersion: versionRes.rows.map((r) => ({ key: r.key, count: Number(r.count) })),
    byArch: archRes.rows.map((r) => ({ key: r.key, count: Number(r.count) })),
  };
}

export function formatSelfHostStatsSection(stats: SelfHostStatsReport): string {
  const lines: string[] = [
    '',
    '=== Self-Hosted Instances (anonymous heartbeat) ===',
    `Total seen: ${stats.total}  |  Active 7d: ${stats.active7d}  |  Active 30d: ${stats.active30d}`,
  ];
  if (stats.byVersion.length > 0) {
    lines.push('By version (30d): ' + stats.byVersion.map((b) => `${b.key}=${b.count}`).join(', '));
  }
  if (stats.byArch.length > 0) {
    lines.push('By arch (30d):    ' + stats.byArch.map((b) => `${b.key}=${b.count}`).join(', '));
  }
  return `${lines.join('\n')}\n`;
}

async function getOrCreateLocalInstanceId(): Promise<string> {
  const pool = getPool();
  const existing = await pool.query<{ instance_id: string }>(
    `SELECT instance_id::text AS instance_id FROM self_host_identity WHERE id = 1`,
  );
  if (existing.rows[0]?.instance_id) return existing.rows[0].instance_id;
  const created = randomUUID();
  const inserted = await pool.query<{ instance_id: string }>(
    `INSERT INTO self_host_identity (id, instance_id)
     VALUES (1, $1::uuid)
     ON CONFLICT (id) DO NOTHING
     RETURNING instance_id::text AS instance_id`,
    [created],
  );
  if (inserted.rows[0]?.instance_id) return inserted.rows[0].instance_id;
  const retry = await pool.query<{ instance_id: string }>(
    `SELECT instance_id::text AS instance_id FROM self_host_identity WHERE id = 1`,
  );
  return retry.rows[0]?.instance_id ?? created;
}

async function sendSelfHostHeartbeat(): Promise<void> {
  const endpoint = process.env.SELF_HOST_TELEMETRY_URL?.trim() || DEFAULT_TELEMETRY_URL;
  const version = process.env.APP_VERSION?.trim() || 'unknown';
  const arch = `${process.platform}/${process.arch}`;
  const instanceId = await getOrCreateLocalInstanceId();
  await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId, version, arch }),
    signal: AbortSignal.timeout(PING_TIMEOUT_MS),
  });
}

/**
 * Anonymous self-hosted instance counter.
 * Active only when `SELF_HOST_TELEMETRY=1`; set `SELF_HOST_TELEMETRY=0` to disable.
 * Never blocks startup and silently ignores network errors.
 */
export function startSelfHostTelemetry(): void {
  if (process.env.SELF_HOST_TELEMETRY !== '1') return;
  const run = () => {
    void sendSelfHostHeartbeat().catch(() => undefined);
  };
  const startup = setTimeout(run, STARTUP_DELAY_MS);
  startup.unref();
  const interval = setInterval(run, HEARTBEAT_INTERVAL_MS);
  interval.unref();
}
