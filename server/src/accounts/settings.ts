/**
 * Account-level settings: sealed preference folding, device timezone observation, and PK settings updates.
 */
import { withTransaction } from '../db.ts';
import { lockRestoreGeneration } from '../restoreGeneration.ts';
import { settings, APP_SETTING_BY_COLUMN, type UserSettings } from '../settings.ts';
import { RecordService } from '../records.ts';
import { parseBodyWeight, parsePKParams, type Result } from '../domain.ts';
import type { AuthContext } from '../types.ts';
import { CALIBRATION_METHODS, type PKCustomParams } from '../engine.ts';

async function mergeSealedPreferences(
  ctx: AuthContext,
  row: UserSettings,
): Promise<UserSettings> {
  const sealed = await RecordService.get(ctx, 'scalar:appSettings').catch(() => null);
  const value = (sealed?.data as { value?: { settings?: unknown } } | undefined)?.value;
  const preferences = value?.settings;
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) return row;
  const current = (row.appState ?? {}) as Record<string, unknown>;
  const currentSettings = (current.settings ?? {}) as Record<string, unknown>;
  return {
    ...row,
    appState: {
      ...current,
      settings: { ...currentSettings, ...(preferences as Record<string, unknown>) },
    },
  };
}

export async function observeDeviceTimezone(
  ctx: AuthContext,
  zone: string,
  settingKey = 'last_known_timezone',
): Promise<boolean> {
  const result = await RecordService.putMany({ ...ctx, trustedActor: true }, [], async (client) => {
    const previous = await RecordService.get(ctx, 'scalar:appSettings', client);
    const data = previous?.data as { stamp?: number; value?: { settingsUpdatedAt?: number; settings?: Record<string, unknown> } } | undefined;
    if (data?.value?.settings?.[settingKey] === zone) return [];
    const stamp = data?.stamp ?? Date.now();
    const value = { settings: { [settingKey]: zone }, settingsUpdatedAt: data?.value?.settingsUpdatedAt ?? stamp };
    return [{ id: 'scalar:appSettings', category: 'setting', takenAt: stamp, data: { value, stamp } }];
  });
  return result.ok && result.rejected.length === 0;
}

export async function forgetDeviceTimezone(
  ctx: AuthContext,
  settingKey: string,
): Promise<void> {
  if (!settingKey.startsWith('push_timezone_')) return;
  await RecordService.putMany({ ...ctx, trustedActor: true }, [], async (client) => {
    const previous = await RecordService.get(ctx, 'scalar:appSettings', client);
    const data = previous?.data as { stamp?: number; value?: { settingsUpdatedAt?: number; settings?: Record<string, unknown> } } | undefined;
    const prevSettings = data?.value?.settings;
    if (!prevSettings || !(settingKey in prevSettings)) return [];
    const nextSettings = { ...prevSettings };
    delete nextSettings[settingKey];
    const stamp = Math.max(Date.now(), (data?.stamp ?? 0) + 1);
    const value = { ...(data?.value ?? {}), settings: nextSettings, settingsUpdatedAt: data?.value?.settingsUpdatedAt ?? stamp };
    return [{ id: 'scalar:appSettings', category: 'setting', takenAt: stamp, data: { value, stamp } }];
  }).catch(() => undefined);
}

export async function getSettings(ctx: AuthContext) {
  const found = await settings.get(ctx.userId);
  const base: UserSettings = found ?? {
    bodyWeightKg: null,
    bodyWeightUpdatedAt: null,
    hrtMode: 'transfem' as const,
    calibrationMethod: 'mipd',
    calibrationHistory: 'retrospective',
    pkParams: null,
    pkParamsUpdatedAt: null,
    timezone: null,
    appState: null,
  };
  return mergeSealedPreferences(ctx, base);
}

export async function updateSettings(
  ctx: AuthContext,
  patch: {
    body_weight_kg?: unknown;
    hrt_mode?: unknown;
    calibration_method?: unknown;
    calibration_history?: unknown;
    pk_params?: unknown;
  },
): Promise<Result<unknown>> {
  const update: Partial<UserSettings> = {};

  if (patch.body_weight_kg !== undefined) {
    const weight: Result<number> = parseBodyWeight(patch.body_weight_kg);
    if (!weight.ok) return weight;
    update.bodyWeightKg = weight.value;
  }
  if (patch.hrt_mode !== undefined) {
    if (patch.hrt_mode !== 'transfem' && patch.hrt_mode !== 'transmasc') {
      return { ok: false, error: 'hrt_mode: must be transfem or transmasc' };
    }
    update.hrtMode = patch.hrt_mode;
  }
  if (patch.calibration_method !== undefined) {
    if (!(CALIBRATION_METHODS as readonly string[]).includes(patch.calibration_method as string)) {
      return { ok: false, error: `calibration_method: must be one of ${CALIBRATION_METHODS.join(', ')}` };
    }
    update.calibrationMethod = patch.calibration_method as string;
  }
  if (patch.calibration_history !== undefined) {
    if (patch.calibration_history !== 'forward' && patch.calibration_history !== 'retrospective') {
      return { ok: false, error: 'calibration_history: must be forward or retrospective' };
    }
    update.calibrationHistory = patch.calibration_history;
  }
  if (patch.pk_params !== undefined) {
    const params: Result<PKCustomParams | null> = parsePKParams(patch.pk_params);
    if (!params.ok) return params;
    update.pkParams = params.value as unknown as Record<string, number> | null;
  }

  if (Object.keys(update).length === 0) {
    return { ok: false, error: 'nothing to update' };
  }
  const appSettings: Record<string, unknown> = {};
  for (const column of Object.keys(APP_SETTING_BY_COLUMN) as (keyof typeof APP_SETTING_BY_COLUMN)[]) {
    const value = update[column];
    if (value !== undefined) appSettings[APP_SETTING_BY_COLUMN[column].appKey] = value;
  }
  const stamp = Date.now();
  const value = await withTransaction(async (client) => {
    await lockRestoreGeneration(client, ctx);
    await settings.upsert(ctx.userId, update, client);
    if (Object.keys(appSettings).length > 0) {
      await settings.mergeAppSettings(ctx.userId, appSettings, stamp, client);
    }
    await client.query('UPDATE users SET sync_version = sync_version + 1 WHERE id = $1', [ctx.userId]);
    return settings.get(ctx.userId, client);
  });
  // Mirror app-setting updates into the sealed `scalar:appSettings` record so
  // browser sync and `appStateForRead()` see the update instead of reverting it.
  if (Object.keys(appSettings).length > 0) {
    await RecordService.putMany({ ...ctx, trustedActor: true }, [], async (client) => {
      const previous = await RecordService.get(ctx, 'scalar:appSettings', client).catch(() => null);
      const prevData = previous?.data as { stamp?: number; value?: { settings?: Record<string, unknown>; settingsUpdatedAt?: number } } | undefined;
      const nextStamp = Math.max(stamp, (prevData?.stamp ?? 0) + 1);
      return [{
        id: 'scalar:appSettings',
        category: 'setting',
        takenAt: nextStamp,
        data: {
          value: {
            settings: appSettings,
            settingsUpdatedAt: nextStamp,
          },
          stamp: nextStamp,
        },
      }];
    }).catch(() => undefined);
  }
  return { ok: true, value };
}
