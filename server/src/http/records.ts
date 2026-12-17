import { isTimeZone } from '../../../src/utils/timezone.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getConfig } from '../config.ts';
import { AccountService } from '../accounts.ts';
import { RecordService, buildExportPayload, buildSettingsScalars, currentAccountVersion } from '../records.ts';
import { readBody, send, fail } from './response.ts';
import { requireCtx, requireBoundCtx, requireSessionCtx } from './credentials.ts';

export async function recordsRoutes(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<void> {
  // --- Records (encrypted payloads) ------------------------------------
  //
  // The client sends and receives plaintext JSON; sealing and opening happen here.
  // `user_id` and `taken_at` are the only things the database can read.

  if (path === '/api/records' && req.method === 'GET') {
    const ctx = await requireBoundCtx(req, res);
    if (!ctx) return;
    const beforeRaw = url.searchParams.get('before');
    // `before` arrives either as epoch milliseconds or as an ISO instant — the app
    // pages with the `taken_at` **string** this route itself returns, while a
    // hand-written client tends to send a number. `Number('2026-09-27T…')` is NaN,
    // which used to make the cursor silently vanish (an unparsed `before` left the
    // page unfiltered, so paging returned the same first page forever). Parse as a
    // date when it is not numeric, and drop it only when it is neither.
    const before = beforeRaw === null ? undefined
      : (Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : Date.parse(beforeRaw));

    // The change cursor: `since` is the watermark the client last acknowledged,
    // `after_version`/`after_id` resume a delta that took more than one page.
    // Capture the version *before* reading — see `currentSyncVersion` — so the
    // watermark this response hands back cannot outrun the rows it contains.
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw !== null && Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : undefined;
    const afterRaw = url.searchParams.get('after_version');
    const afterVersion = afterRaw !== null && Number.isFinite(Number(afterRaw)) ? Number(afterRaw) : undefined;
    const afterId = url.searchParams.get('after_id') || undefined;
    const { syncVersion, restoreGeneration } = await currentAccountVersion(ctx);

    if (since !== undefined) {
      const { records, unreadable } = await RecordService.list(ctx, {
        limit: Number(url.searchParams.get('limit') ?? 1000),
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
      limit: Number(url.searchParams.get('limit') ?? 200),
      category: url.searchParams.get('category') ?? undefined,
      before: Number.isFinite(before as number) ? (before as number) : undefined,
      // The tiebreaker, so the app's own paging resumes inside a group of records
      // that share one instant instead of skipping past them — see `ListOptions`.
      beforeId: url.searchParams.get('before_id') || undefined,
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
  }

  if (path === '/api/records' && req.method === 'POST') {
    const ctx = await requireBoundCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as Record<string, unknown> | undefined;
    const result = await RecordService.put(ctx, body ?? {});
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 201, { id: result.id });
  }

  // The batch form of the same write. It exists so a sync costs one round trip
  // rather than one per record. The body is a whole history, so the route's own
  // cap is well above the default; the per-record size check still applies inside
  // `putMany`. By default the account's state comes back with the result, so a
  // caller does not have to fetch what it just stored — unless it says
  // `echoState: false`, which the incremental sync does because it merged against
  // its own read and reassembly decrypts every row the account owns.
  if (path === '/api/records/batch' && req.method === 'POST') {
    const ctx = await requireBoundCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req, 8_000_000)) as
      { records?: unknown; echoState?: unknown } | undefined;
    const result = await RecordService.putMany(ctx, body?.records);
    if (!result.ok) return fail(res, 400, result.error);
    if (body?.echoState === false) {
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
  }

  // --- Restore ---------------------------------------------------------
  //
  // Replace the account with one complete snapshot, instead of merging into it. This
  // is the write behind "overwrite the cloud" on import, and it is deliberately the
  // narrowest possible route: it needs the `syncVersion` of the caller's own full
  // read, so a device cannot replace a state it never saw, and the account row is
  // locked for the whole replacement so no write can slip in between the check and
  // the commit. Both counters advance together; every other write path refuses a
  // device still holding the old generation (see `lockRestoreGeneration`).
  if (path === '/api/restore' && req.method === 'POST') {
    const ctx = await requireBoundCtx(req, res);
    if (!ctx) return;
    // Off unless the deployment opts in: replacing an account changes what every
    // other client may write until it re-reads. The generation gate is a separate
    // mechanism and stays on, so disabling this route is the rollback that keeps a
    // restored account protected.
    if (getConfig().restoreEnabled !== true) {
      return fail(res, 403, 'restore is disabled on this deployment');
    }
    const body = (await readBody(req, 8_000_000)) as
      { expectedVersion?: unknown; records?: unknown } | undefined;
    const expected = typeof body?.expectedVersion === 'number'
      ? String(body.expectedVersion)
      : body?.expectedVersion;
    if (typeof expected !== 'string') {
      return fail(res, 400, 'expectedVersion: must be the syncVersion of a full read');
    }
    const result = await RecordService.replaceForRestore(ctx, expected, body?.records);
    return send(res, 200, result);
  }

  const recordMatch = path.match(/^\/api\/records\/([^/]+)$/);
  if (recordMatch) {
    const ctx = await requireBoundCtx(req, res);
    if (!ctx) return;
    const id = decodeURIComponent(recordMatch[1]);
    if (req.method === 'DELETE') {
      const removed = await RecordService.remove(ctx, id);
      // `removed` stays in the body on both answers: it is the route's own
      // statement about what happened, not part of the error envelope.
      return removed
        ? send(res, 200, { removed })
        : fail(res, 404, 'no such record', { removed });
    }
  }

  // --- Settings --------------------------------------------------------
  if (path === '/api/settings/device-timezone' && req.method === 'POST') {
    const ctx = await requireSessionCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as { zone?: unknown } | undefined;
    if (!isTimeZone(body?.zone)) return fail(res, 400, 'zone: expected an IANA time zone');
    if (!await AccountService.observeDeviceTimezone(ctx, body.zone)) return fail(res, 400, 'could not save device time zone');
    return send(res, 200, { ok: true });
  }
  if (path === '/api/settings' && req.method === 'GET') {
    const ctx = await requireCtx(req, res);
    if (!ctx) return;
    return send(res, 200, await AccountService.getSettings(ctx));
  }
  if (path === '/api/settings' && req.method === 'PATCH') {
    const ctx = await requireCtx(req, res);
    if (!ctx) return;
    const body = (await readBody(req)) as Record<string, unknown> | undefined;
    const result = await AccountService.updateSettings(ctx, body ?? {});
    if (!result.ok) return fail(res, 400, result.error);
    return send(res, 200, { ok: true });
  }

  // --- Export ----------------------------------------------------------
  //
  // The account's records in the app's own payload shape. One route, because the
  // app already knows how to merge that shape and a second reader of records would
  // be a second implementation of the same rules.
  if (path === '/api/export' && req.method === 'GET') {
    const ctx = await requireBoundCtx(req, res);
    if (!ctx) return;
    return send(res, 200, await buildExportPayload(ctx));
  }
  fail(res, 404, 'not found');
}
