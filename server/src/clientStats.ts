/**
 * Anonymous aggregate client, version, OS, and device statistics.
 *
 * Counts only — no user ids, no usernames, no IP addresses leave this module.
 * Reads live sessions (with automatic fallback parsing of `sessions.user_agent`
 * for sessions created before the structured client columns were added), so
 * both upgraded and legacy clients are included immediately.
 */
import { getPool } from './db.ts';
import {
  parseClientInfo,
  type ClientType,
  type DeviceForm,
  type DeviceOs,
} from './clientInfo.ts';

export interface PlatformBreakdown {
  app: number;
  pwa: number;
  web: number;
  other: number;
}

export interface VersionStat {
  platform: ClientType;
  version: string;
  users: number;
  sessions: number;
}

export interface OsStat {
  os: DeviceOs;
  users: number;
  sessions: number;
}

export interface FormStat {
  form: DeviceForm;
  users: number;
  sessions: number;
}

export interface DeviceStat {
  device: string;
  os: DeviceOs;
  form: DeviceForm;
  users: number;
  sessions: number;
}

export interface ClientStatsReport {
  window_days: number | null;
  total_users: number;
  active_users: number;
  active_sessions: number;
  by_platform: PlatformBreakdown;
  by_version: VersionStat[];
  by_os: OsStat[];
  by_form: FormStat[];
  by_device: DeviceStat[];
  generated_at: string;
}

interface SessionStatsRow {
  user_id: string;
  user_agent: string | null;
  client_type: string | null;
  client_version: string | null;
  device_os: string | null;
  device_form: string | null;
  device_model: string | null;
}

const VALID_TYPES = new Set<ClientType>(['app', 'pwa', 'web', 'other']);
const VALID_OS = new Set<DeviceOs>(['Android', 'iOS', 'iPadOS', 'Windows', 'macOS', 'Linux', 'Other']);
const VALID_FORM = new Set<DeviceForm>(['phone', 'tablet', 'desktop', 'other']);

function resolveRow(row: SessionStatsRow) {
  const fallback = parseClientInfo(null, row.user_agent);
  const clientType: ClientType =
    row.client_type && VALID_TYPES.has(row.client_type as ClientType)
      ? (row.client_type as ClientType)
      : fallback.clientType;
  const clientVersion = row.client_version ?? fallback.clientVersion;
  const deviceOs: DeviceOs =
    row.device_os && VALID_OS.has(row.device_os as DeviceOs)
      ? (row.device_os as DeviceOs)
      : fallback.deviceOs;
  const deviceForm: DeviceForm =
    row.device_form && VALID_FORM.has(row.device_form as DeviceForm)
      ? (row.device_form as DeviceForm)
      : fallback.deviceForm;
  const deviceModel = row.device_model ?? fallback.deviceModel ?? `${deviceOs}`;
  return { clientType, clientVersion, deviceOs, deviceForm, deviceModel };
}

function addToBucket<T>(
  map: Map<string, { meta: T; users: Set<string>; sessions: number }>,
  key: string,
  meta: T,
  userId: string,
): void {
  let entry = map.get(key);
  if (!entry) {
    entry = { meta, users: new Set<string>(), sessions: 0 };
    map.set(key, entry);
  }
  entry.users.add(userId);
  entry.sessions += 1;
}

export async function clientStats(opts: {
  /** Active lookback window in days; null means all live sessions. Default 30. */
  days?: number | null;
  /** Minimum distinct users before a specific device label is shown individually (default 1 for operator CLI). */
  minDeviceUsers?: number;
  now?: Date;
} = {}): Promise<ClientStatsReport> {
  const now = opts.now ?? new Date();
  const windowDays = opts.days === undefined ? 30 : opts.days;
  const minDeviceUsers = Math.max(1, opts.minDeviceUsers ?? 1);
  const cutoff = windowDays !== null ? new Date(now.getTime() - windowDays * 86_400_000) : null;

  const pool = getPool();
  const [{ rows: userCountRows }, { rows: sessionRows }] = await Promise.all([
    pool.query<{ n: string }>('SELECT count(*) AS n FROM users'),
    cutoff
      ? pool.query<SessionStatsRow>(
          `SELECT user_id, user_agent, client_type, client_version, device_os, device_form, device_model
             FROM sessions
            WHERE (expires_at IS NULL OR expires_at > $1)
              AND last_seen_at >= $2`,
          [now, cutoff],
        )
      : pool.query<SessionStatsRow>(
          `SELECT user_id, user_agent, client_type, client_version, device_os, device_form, device_model
             FROM sessions
            WHERE expires_at IS NULL OR expires_at > $1`,
          [now],
        ),
  ]);

  const activeUsers = new Set<string>();
  const platformUsers: Record<ClientType, Set<string>> = {
    app: new Set(),
    pwa: new Set(),
    web: new Set(),
    other: new Set(),
  };
  const versionMap = new Map<string, { meta: { platform: ClientType; version: string }; users: Set<string>; sessions: number }>();
  const osMap = new Map<string, { meta: DeviceOs; users: Set<string>; sessions: number }>();
  const formMap = new Map<string, { meta: DeviceForm; users: Set<string>; sessions: number }>();
  const deviceMap = new Map<string, { meta: { device: string; os: DeviceOs; form: DeviceForm }; users: Set<string>; sessions: number }>();

  for (const row of sessionRows) {
    activeUsers.add(row.user_id);
    const info = resolveRow(row);
    platformUsers[info.clientType].add(row.user_id);

    const versionLabel = info.clientVersion ?? 'unknown';
    addToBucket(
      versionMap,
      `${info.clientType}|${versionLabel}`,
      { platform: info.clientType, version: versionLabel },
      row.user_id,
    );
    addToBucket(osMap, info.deviceOs, info.deviceOs, row.user_id);
    addToBucket(formMap, info.deviceForm, info.deviceForm, row.user_id);
    addToBucket(
      deviceMap,
      `${info.deviceOs}|${info.deviceForm}|${info.deviceModel}`,
      { device: info.deviceModel, os: info.deviceOs, form: info.deviceForm },
      row.user_id,
    );
  }

  const by_version: VersionStat[] = [...versionMap.values()]
    .map((v) => ({
      platform: v.meta.platform,
      version: v.meta.version,
      users: v.users.size,
      sessions: v.sessions,
    }))
    .sort((a, b) => b.users - a.users || b.sessions - a.sessions || a.platform.localeCompare(b.platform) || b.version.localeCompare(a.version));

  const by_os: OsStat[] = [...osMap.values()]
    .map((v) => ({ os: v.meta, users: v.users.size, sessions: v.sessions }))
    .sort((a, b) => b.users - a.users || b.sessions - a.sessions || a.os.localeCompare(b.os));

  const by_form: FormStat[] = [...formMap.values()]
    .map((v) => ({ form: v.meta, users: v.users.size, sessions: v.sessions }))
    .sort((a, b) => b.users - a.users || b.sessions - a.sessions || a.form.localeCompare(b.form));

  // Optional k-anonymity folding for rare device labels.
  const foldedDevices = new Map<string, { meta: { device: string; os: DeviceOs; form: DeviceForm }; users: Set<string>; sessions: number }>();
  for (const entry of deviceMap.values()) {
    const keep = entry.users.size >= minDeviceUsers;
    const deviceLabel = keep ? entry.meta.device : `${entry.meta.os} (other ${entry.meta.form})`;
    const key = `${entry.meta.os}|${entry.meta.form}|${deviceLabel}`;
    let target = foldedDevices.get(key);
    if (!target) {
      target = {
        meta: { device: deviceLabel, os: entry.meta.os, form: entry.meta.form },
        users: new Set<string>(),
        sessions: 0,
      };
      foldedDevices.set(key, target);
    }
    for (const u of entry.users) target.users.add(u);
    target.sessions += entry.sessions;
  }

  const by_device: DeviceStat[] = [...foldedDevices.values()]
    .map((v) => ({
      device: v.meta.device,
      os: v.meta.os,
      form: v.meta.form,
      users: v.users.size,
      sessions: v.sessions,
    }))
    .sort((a, b) => b.users - a.users || b.sessions - a.sessions || a.device.localeCompare(b.device));

  return {
    window_days: windowDays,
    total_users: Number(userCountRows[0]?.n ?? 0),
    active_users: activeUsers.size,
    active_sessions: sessionRows.length,
    by_platform: {
      app: platformUsers.app.size,
      pwa: platformUsers.pwa.size,
      web: platformUsers.web.size,
      other: platformUsers.other.size,
    },
    by_version,
    by_os,
    by_form,
    by_device,
    generated_at: now.toISOString(),
  };
}

/** Human-readable report for operator CLI (`node dist/index.js stats`). */
export function formatClientStatsReport(report: ClientStatsReport): string {
  const lines: string[] = [];
  const scope = report.window_days === null ? 'all live sessions' : `last ${report.window_days} days`;
  lines.push(`Kira HRT Client & Device Statistics (${scope})`);
  lines.push(`Generated: ${report.generated_at}`);
  lines.push(`Total accounts: ${report.total_users} | Active accounts: ${report.active_users} | Active sessions: ${report.active_sessions}`);
  lines.push('');

  lines.push('Platforms (distinct users):');
  lines.push(`  App (Android/Native): ${report.by_platform.app}`);
  lines.push(`  Web (Browser):        ${report.by_platform.web}`);
  lines.push(`  Web (PWA):            ${report.by_platform.pwa}`);
  if (report.by_platform.other > 0) {
    lines.push(`  Other / API:          ${report.by_platform.other}`);
  }
  lines.push('');

  lines.push('Versions (platform / version -> users, sessions):');
  if (report.by_version.length === 0) {
    lines.push('  (none)');
  } else {
    for (const v of report.by_version) {
      lines.push(`  ${v.platform.padEnd(5)} ${v.version.padEnd(14)} ${String(v.users).padStart(5)} users (${v.sessions} sessions)`);
    }
  }
  lines.push('');

  lines.push('Operating Systems:');
  if (report.by_os.length === 0) {
    lines.push('  (none)');
  } else {
    for (const o of report.by_os) {
      lines.push(`  ${o.os.padEnd(10)} ${String(o.users).padStart(5)} users (${o.sessions} sessions)`);
    }
  }
  lines.push('');

  lines.push('Device Form Factors:');
  if (report.by_form.length === 0) {
    lines.push('  (none)');
  } else {
    for (const f of report.by_form) {
      lines.push(`  ${f.form.padEnd(10)} ${String(f.users).padStart(5)} users (${f.sessions} sessions)`);
    }
  }
  lines.push('');

  lines.push('Devices (top 30):');
  if (report.by_device.length === 0) {
    lines.push('  (none)');
  } else {
    for (const d of report.by_device.slice(0, 30)) {
      lines.push(`  ${d.device.padEnd(28)} [${d.os}/${d.form}] ${String(d.users).padStart(5)} users (${d.sessions} sessions)`);
    }
  }
  return `${lines.join('\n')}\n`;
}
