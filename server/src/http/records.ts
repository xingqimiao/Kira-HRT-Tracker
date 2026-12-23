import { recordQuery } from './schemas/request.ts';
import { recordParams } from './route.ts';
import { RequestDenied } from './response.ts';
import type { HttpPlugin } from './route.ts';
import { recordInput, batchInput, restoreInput, timezoneInput, settingsInput } from './schemas/records.ts';
import { isTimeZone } from '../../../shared/timezone.ts';
import { getConfig } from '../config.ts';
import { AccountService } from '../accounts.ts';
import { RecordService, buildExportPayload, buildSettingsScalars, currentAccountVersion } from '../records.ts';
import { send, fail } from './response.ts';
import { authorized } from './credentials.ts';

async function requireRestoreEnabled() {
  if (getConfig().restoreEnabled !== true) throw new RequestDenied(403, 'restore is disabled on this deployment');
}

export const recordsRoutes: HttpPlugin = async (app) => {
  // --- Records (encrypted payloads) ------------------------------------
  //
  // The client sends and receives plaintext JSON; sealing and opening happen here.
  // `user_id` and `taken_at` are the only things the database can read.

  app.get('/api/records', { config: { access: 'bound' }, schema: { querystring: recordQuery } }, async (req, res) => {
    const ctx = authorized(req);
    const { before: beforeRaw, since, after_version: afterVersion, after_id: afterId, limit, category, before_id: beforeId } = req.query;
    // The app sends an ISO instant, API clients may send epoch milliseconds.
    const before = beforeRaw === undefined || beforeRaw === '' ? undefined
      : Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : Date.parse(beforeRaw);
    if (before !== undefined && !Number.isFinite(before)) return fail(res, 400, 'invalid before cursor');
    const { syncVersion, restoreGeneration } = await currentAccountVersion(ctx);

    if (since !== undefined) {
      const { records, unreadable } = await RecordService.list(ctx, {
        limit: limit ?? 1000,
        byVersion: true,
        sinceVersion: since,
        upToVersion: syncVersion,
        afterVersion,
        afterId,
      });
      // Settings ride with the first delta page of each sync, for the same reason
      // they ride with the first page of a full read: a settings route or an agent
      // writes the settings table, which is not a record and so has no change row.
      if (unreadable > 0) return fail(res, 409, 'record page contains unreadable data');
      const settings = afterVersion === undefined ? await buildSettingsScalars(ctx) : undefined;
      return send(res, 200, {
        records: records.map((r) => ({
          id: r.id,
          taken_at: new Date(r.takenAt).toISOString(),
          category: r.category,
          data: r.data,
          updated_at: new Date(r.updatedAt).toISOString(),
          // The page cursor for a delta longer than one response.
          sync_version: r.syncVersion,
        })),
        unreadable,
        syncVersion,
        restoreGeneration,
        // The app hides "replace the cloud" when this is false, so a deployment
        // that has not opted in does not offer an action that can only 403.
        restoreEnabled: getConfig().restoreEnabled === true,
        ...(settings ? { settings } : {}),
      });
    }

    const { records, unreadable } = await RecordService.list(ctx, {
      limit: limit ?? 200,
      category,
      before,
      // The tiebreaker, so the app's own paging resumes inside a group of records
      // that share one instant instead of skipping past them — see `ListOptions`.
      beforeId,
    });
    // The settings row is where a settings route or an agent writes, and it is
    // not a record — so it rides with the read the app already makes rather
    // than needing a second one. Only on the first page: the reader pages
    // through records, and repeating a scalar on every page would be the only
    // thing that grows with the history.
    const settings = before === undefined ? await buildSettingsScalars(ctx) : undefined;
    return send(res, 200, {
      records: records.map((r) => ({
        id: r.id,
        taken_at: new Date(r.takenAt).toISOString(),
        category: r.category,
        data: r.data,
        updated_at: new Date(r.updatedAt).toISOString(),
      })),
      // Surfaced rather than swallowed: a client that ignores this is at least not
      // being told its history is complete when it is not.
      unreadable,
      syncVersion,
      restoreGeneration,
      restoreEnabled: getConfig().restoreEnabled === true,
      ...(settings ? { settings } : {}),
    });
  });

  app.post('/api/records', { config: { access: 'bound' }, ...recordInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const result = await RecordService.put(ctx, body);
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 201, { id: result.id });
  });

  // The batch form of the same write. It exists so a sync costs one round trip
  // rather than one per record. The body is a whole history, so the route's own
  // cap is well above the default; the per-record size check still applies inside
  // `putMany`. By default the account's state comes back with the result, so a
  // caller does not have to fetch what it just stored — unless it says
  // `echoState: false`, which the incremental sync does because it merged against
  // its own read and reassembly decrypts every row the account owns.
  app.post('/api/records/batch', { config: { access: 'bound' }, ...batchInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const result = await RecordService.putMany(ctx, body.records);
    if (!result.ok) return fail(res, 400, result.error);
    if (body.echoState === false) {
      return send(res, 200, { written: result.written, rejected: result.rejected });
    }
    // Reassembly reads every row again; if it throws after a write that already
    // committed, the write result is still true, so the state is omitted rather
    // than turning a successful write into a failure.
    let state: unknown = null;
    try {
      state = await buildExportPayload(ctx);
    } catch {
      state = null;
    }
    return send(res, 200, { written: result.written, rejected: result.rejected, state });
  });

  // --- Restore ---------------------------------------------------------
  //
  // Replace the account with one complete snapshot, instead of merging into it. This
  // is the write behind "overwrite the cloud" on import, and it is deliberately the
  // narrowest possible route: it needs the `syncVersion` of the caller's own full
  // read, so a device cannot replace a state it never saw, and the account row is
  // locked for the whole replacement so no write can slip in between the check and
  // the commit. Both counters advance together; every other write path refuses a
  // device still holding the old generation (see `lockRestoreGeneration`).
  app.post('/api/restore', { config: { access: 'bound' }, onRequest: requireRestoreEnabled, ...restoreInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const result = await RecordService.replaceForRestore(ctx, String(body.expectedVersion), body.records);
    return send(res, 200, result);
  });

  app.delete('/api/records/:id', { config: { access: 'bound' }, schema: { params: recordParams } }, async (req, res) => {
    const ctx = authorized(req);
    const { id } = req.params;
    const removed = await RecordService.remove(ctx, id);
    // `removed` stays in the body on both answers: it is the route's own
    // statement about what happened, not part of the error envelope.
    return removed
      ? send(res, 200, { removed })
      : fail(res, 404, 'no such record', { removed });
  });

  // --- Settings --------------------------------------------------------
  app.post('/api/settings/device-timezone', { config: { access: 'session' }, ...timezoneInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    if (!isTimeZone(body.zone)) return fail(res, 400, 'zone: expected an IANA time zone');
    if (!await AccountService.observeDeviceTimezone(ctx, body.zone)) return fail(res, 400, 'could not save device time zone');
    return send(res, 200, { ok: true });
  });
  app.get('/api/settings', { config: { access: 'account' } }, async (req, res) => {
    const ctx = authorized(req);
    return send(res, 200, await AccountService.getSettings(ctx));
  });
  app.patch('/api/settings', { config: { access: 'account' }, ...settingsInput }, async (req, res) => {
    const ctx = authorized(req);
    const body = req.body;
    const result = await AccountService.updateSettings(ctx, body);
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, { ok: true });
  });

  // --- Export ----------------------------------------------------------
  //
  // The account's records in the app's own payload shape. One route, because the
  // app already knows how to merge that shape and a second reader of records would
  // be a second implementation of the same rules.
  app.get('/api/export', { config: { access: 'bound' } }, async (req, res) => {
    const ctx = authorized(req);
    return send(res, 200, await buildExportPayload(ctx));
  });
};
