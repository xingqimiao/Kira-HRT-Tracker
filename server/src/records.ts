import { mergePlanReminderVersions, sanitizeMedPlans } from '../../shared/medPlan.ts';
/**
 * Records: the encrypted business payload.
 *
 * ── What the server is allowed to see ─────────────────────────────────────────
 *
 * Addressing and ordering stay in plaintext columns (`user_id`, `taken_at`,
 * `category`) because the timeline is paged by time and filtered by kind, and doing
 * that in SQL is the difference between one indexed query and pulling a user's whole
 * history into memory to sort it there. Everything a person typed goes into one
 * AES-256-GCM blob.
 *
 * That is a real disclosure and is stated rather than glossed: the server learns
 * *when* someone records a dose and roughly what kind it is. It does not learn the
 * medication, the dose, or any note.
 *
 * ── Not end-to-end ───────────────────────────────────────────────────────────
 *
 * The server decrypts on read, because the server is what answers the API. Every
 * record is now sealed under its own account's DEK, resolved by session.ts /
 * accounts.ts and carried here in the AuthContext. The claim this module supports is
 * "a stolen database dump is useless without an account's data key" — and because the
 * key is per-account, one leaked key opens one history, not every history in the
 * table. It is not "the operator cannot read your records": the deployment holds a
 * server wrapper around every DEK, so it can open any of them. No comment here should
 * say otherwise.
 *
 * ── Why reads decrypt in a loop but fail per row ─────────────────────────────
 *
 * A row that will not decrypt is not a reason to fail the whole page: one corrupt or
 * foreign-keyed row would otherwise hide an entire history. Such a row is reported as
 * unreadable and skipped, and the count is surfaced so the condition is visible rather
 * than silent.
 */
import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';
import { getPool, withTransaction } from './db.ts';
import {
    lockRestoreGeneration,
    RestoreInputError,
    RestoreUnsupportedRecordError,
    RestoreVersionConflict,
} from './restoreGeneration.ts';
import { openPayload, recordPayloadAad, sealPayload } from './payloadCrypto.ts';
import { settingsScalarFor, type SettingsScalar } from './settings.ts';
import { MODES, innerIdOfKey, modeOfKey, specForPrefix, tombstonePrefix, type Mode } from './recordKeys.ts';
import type { AuthContext } from './types.ts';

/**
 * An incoming write with the app-settings blob merged into what is stored.
 *
 * Every other item passes through untouched, and so does an app-settings write whose
 * new blob is not an object (a client sending garbage should get the validator's
 * refusal, not a silent rewrite). Merged at the top level, and `settings` one level
 * deeper, so a partial blob cannot erase a key it never mentioned.
 */
function mergeIncomingAppState(raw: unknown, prior: Record<string, unknown> | null): unknown {
    const item = jsonObject(raw);
    if (!item || item.id !== 'scalar:appSettings') return raw;
    const data = jsonObject(item.data);
    const incoming = jsonObject(data?.value);
    if (!data || !incoming) return raw;
    const value = {
        ...prior,
        ...incoming,
        settings: { ...jsonObject(prior?.settings), ...jsonObject(incoming.settings) },
    };
    return { ...item, data: { ...data, value } };
}

/** A JSON object, or null for anything else — including an array. */
function jsonObject(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

/**
 * Keep an empty medication plan from erasing the account's.
 *
 * `medPlan: []` is ambiguous on the wire: "this device has no plan" and "the user
 * removed every plan" look identical. The app resolves that by sending a clear marker
 * (`clearedAt`) only for the second, so a write carrying neither a plan nor a marker
 * is silence — and silence must not delete. This is not hypothetical: a device with no
 * plan used to send exactly that shape, and once a one-time migration stamped it "now"
 * it won the client's last-write-wins and wiped the plan on every device.
 *
 * Enforced here as well as in the client because the server is the one place every
 * build meets: an older client (or a future regression) cannot poison the account,
 * and the client's merge already prefers the non-empty copy, so accepting this write
 * would only create a divergence for the next device to inherit.
 *
 * The stored copy is kept wholesale — value, stamp and all — because a silent empty
 * write says nothing about when the plan was edited, and letting its timestamp
 * through could make a stale stored plan look newest.
 */
function mergeIncomingMedPlan(raw: unknown, prior: Record<string, unknown> | null): unknown {
    const item = jsonObject(raw);
    if (!item || item.id !== 'scalar:medPlan') return raw;
    const data = jsonObject(item.data);
    if (!data) return raw;
    const clearedAt = typeof data.clearedAt === 'number' && Number.isFinite(data.clearedAt) ? data.clearedAt : 0;
    const incoming = data.value;
    // Not a plan and not a clear: the write says nothing, whatever its stamp. Keep the
    // stored copy entire — including a clear marker, which a later old-client write
    // would otherwise strip and let a stale plan resurrect.
    if (Array.isArray(incoming) && incoming.length > 0 && Array.isArray(prior?.value) && prior.value.length > 0) {
        const a = typeof data.stamp === 'number' ? data.stamp : 0;
        const b = typeof prior.stamp === 'number' ? prior.stamp : 0;
        const primary = a >= b ? data : prior;
        const secondary = a >= b ? prior : data;
        const merged = mergePlanReminderVersions(sanitizeMedPlans(primary.value), sanitizeMedPlans(secondary.value));
        return { ...item, takenAt: Math.max(a, b), data: { ...primary, value: merged } };
    }
    if (!Array.isArray(incoming) || incoming.length > 0 || clearedAt > 0) return raw;
    if (!prior || !Array.isArray(prior.value)) return raw;
    const stamp = typeof prior.stamp === 'number' && Number.isFinite(prior.stamp) ? prior.stamp : 0;
    const priorClearedAt = typeof prior.clearedAt === 'number' && Number.isFinite(prior.clearedAt) ? prior.clearedAt : 0;
    return { ...item, takenAt: stamp, data: { value: prior.value, stamp, clearedAt: priorClearedAt } };
}

/** The plan record this account holds, as the guard above needs it. */
async function readStoredMedPlan(ctx: AuthContext, client?: PoolClient): Promise<Record<string, unknown> | null> {
    const record = await RecordService.get(ctx, 'scalar:medPlan', client).catch(() => null);
    return jsonObject(record?.data);
}

/** Whether two tombstone maps say the same thing, so a sweep can be skipped. */
function sameTombstoneMap(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => a[key] === b[key]);
}

/**
 * The tombstone maps a batch is about to write, keyed by their record id, as they
 * stand *before* the write.
 *
 * The sweep needs the previous value to know whether a map actually changed — the
 * client re-sends every non-empty map on each push, so without this comparison every
 * ordinary edit would re-run the whole purge. Read before the batch is applied,
 * because afterwards the stored value is the one being written.
 */
async function readTombstoneMaps(
    ctx: AuthContext,
    items: unknown[],
    client?: PoolClient,
): Promise<Map<string, Record<string, unknown>>> {
    const prior = new Map<string, Record<string, unknown>>();
    for (const raw of items) {
        const item = jsonObject(raw);
        const parts = typeof item?.id === 'string' ? item.id.split(':') : [];
        if (parts[0] !== 'del' || !tombstonePrefix(parts[2] ?? '')) continue;
        const stored = await RecordService.get(ctx, String(item?.id), client).catch(() => null);
        const value = jsonObject(stored?.data);
        if (value) prior.set(String(item?.id), value);
    }
    return prior;
}

/**
 * Remove the rows a batch's tombstones cover, now that it has recorded the deletes.
 *
 * A delete is recorded as a tombstone (`del:<mode>:<kind>`, a map of app id to when it
 * was removed) rather than as the removal of the row, and the tombstone is what stops a
 * second device that still holds the record from pushing it back. That much is
 * necessary. What was missing is the other half: nothing ever removed the row, so a
 * dose the user deleted stayed in `records` for good — counted by the public aggregate
 * and written into every export, invisible in the app only because the read path
 * filters it.
 *
 * So the sweep runs here, on the same write that records the tombstone. Two rules keep
 * it from undoing a restore:
 *
 *   - It only deletes a row it can see is older than the tombstone covering it. A
 *     restored record is restamped to the import time (see `reconcileReplacement`), so
 *     it postdates the delete and is left alone. A row with no usable stamp is deleted:
 *     an unverifiable claim of newness is not enough to undo a deletion, which is the
 *     same rule the client's `tombstoneSuppresses` applies.
 *   - It runs only when a map actually changed. The client re-sends every non-empty map
 *     on each push, so sweeping unconditionally would repeat the whole set on every
 *     edit — and the maps are re-sent whole rather than as deltas, so there is no
 *     cheaper "what is new" to read.
 *
 * A row whose tombstone predates this code is cleaned the next time that kind's map
 * changes, which is the next delete of that kind on that account. Nothing else
 * distinguishes it from a restored record, so a sweep at deploy time could not tell
 * them apart either.
 */
async function purgeTombstoned(
    ctx: AuthContext,
    items: unknown[],
    prior: Map<string, Record<string, unknown>>,
): Promise<number> {
    // Collect first, delete after: the stamps that decide whether a row is a delete or
    // a restore live *inside* the encrypted payload, so SQL cannot make that comparison
    // and the rows have to be read to be judged. Reading them one query per entry made
    // clearing a history (which tombstones every id at once, up to the client's 5000
    // per kind) thousands of sequential round trips on the request path; this is two
    // statements whatever the size.
    const cutoff = new Map<string, number>();
    for (const raw of items) {
        const item = jsonObject(raw);
        const parts = typeof item?.id === 'string' ? item.id.split(':') : [];
        if (parts[0] !== 'del') continue;
        const mode = parts[1];
        const prefix = tombstonePrefix(parts[2] ?? '');
        if (!prefix || !MODES.includes(mode as Mode)) continue;

        // The map is the record's `data` itself, not a scalar's `{ value }` wrapper —
        // see how the reassembly loop files `del:` records.
        const incoming = jsonObject(item?.data);
        if (!incoming) continue;

        const before = prior.get(String(item?.id));
        if (before && sameTombstoneMap(before, incoming)) continue;

        for (const [appId, at] of Object.entries(incoming)) {
            if (!appId || typeof at !== 'number' || !Number.isFinite(at)) continue;
            cutoff.set(`${prefix}:${mode}:${appId}`, at);
        }
    }
    const doomed = [...cutoff.keys()];
    if (doomed.length === 0) return 0;

    const removable: { id: string; encrypted: string }[] = [];
    for (let start = 0; start < doomed.length; start += INSERT_CHUNK) {
        const chunk = doomed.slice(start, start + INSERT_CHUNK);
        const { rows } = await getPool().query<{ id: string; taken_at: Date; category: string; payload_encrypted: string }>(
            `SELECT id, taken_at, category, payload_encrypted FROM records WHERE user_id = $1 AND id = ANY($2::text[])`,
            [ctx.userId, chunk],
        );
        for (const row of rows) {
            let data: unknown;
            try {
                data = open(row.payload_encrypted, ctx, {
                    id: row.id,
                    category: row.category,
                    takenAt: row.taken_at.getTime(),
                });
            } catch { continue; }
            const stamp = (data as { updatedAt?: unknown } | null)?.updatedAt;
            const at = cutoff.get(row.id) ?? 0;
            // A record newer than the delete is a restore of it, not a copy to purge.
            if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > at) continue;
            removable.push({ id: row.id, encrypted: row.payload_encrypted });
        }
    }
    if (removable.length === 0) return 0;

    let removed = 0;
    for (let start = 0; start < removable.length; start += INSERT_CHUNK) {
        const chunk = removable.slice(start, start + INSERT_CHUNK);
        const { rowCount } = await getPool().query(
            `DELETE FROM records AS r
              USING unnest($2::text[], $3::text[]) AS observed(id, payload_encrypted)
              WHERE r.user_id = $1 AND r.id = observed.id
                AND r.payload_encrypted = observed.payload_encrypted`,
            [ctx.userId, chunk.map(row => row.id), chunk.map(row => row.encrypted)],
        );
        removed += rowCount ?? 0;
    }
    return removed;
}

/** The kinds of record the store carries. Kept narrow so a typo cannot create one. */
export const RECORD_CATEGORIES = ['dose', 'lab', 'note', 'setting', 'journal'] as const;
export type RecordCategory = (typeof RECORD_CATEGORIES)[number];

export interface StoredRecord {
    id: string;
    /** Epoch milliseconds, reconstructed from the `taken_at` column. */
    takenAt: number;
    category: RecordCategory;
    /** The decrypted business payload. */
    data: unknown;
    updatedAt: number;
    /**
     * The change version this row was stamped with.
     *
     * Only present on a version-ordered page: it is the cursor a delta pages with, and
     * a caller reading newest-first has no use for it.
     */
    syncVersion?: number;
}

export interface ListOptions {
    limit?: number;
    category?: string;
    /**
     * Exclusive upper bound for paging backwards through time.
     *
     * A **tiebreaker**, because `taken_at` alone is not unique: an account that records
     * a CPA tablet and a sublingual EV dose at the same instant has several rows sharing
     * one `taken_at`, and paging on the timestamp alone skipped the rest of that group —
     * `taken_at < cursor` excludes every row at the cursor's own instant, so a page
     * boundary landing inside the group dropped them: neither page returned them.
     * Measured: five same-instant doses, page size 1, walking the cursor reached 1.
     *
     * The cursor is therefore the pair `(before, beforeId)`, compared as a tuple against
     * `(taken_at, id)`, with `id` as the stable second sort key. A plain `before` with no
     * `beforeId` still means "strictly older than this instant", which is what a caller
     * that has only a timestamp can ask for.
     */
    before?: number;
    /** The id of the last row on the previous page; the tiebreaker for `before`. */
    beforeId?: string;
    /**
     * Restrict to ids beginning with this string.
     *
     * Needed because `category` is coarser than the id's own kind: dose templates are
     * filed as `setting` alongside the weight/PK scalars and the tombstone maps, so a
     * category-only page of "settings" would be mostly records that are not templates.
     * Filtering in SQL rather than after the fetch is what keeps `limit` meaning
     * "rows returned" instead of "rows considered".
     */
    idPrefix?: string;
    /** Inclusive lower bound for time-ordered reads, in epoch milliseconds. */
    since?: number;
    /**
     * Incremental sync: rows stamped with a change version greater than this.
     *
     * Set together with `byVersion`. The caller supplies the watermark it last
     * acknowledged; rows are returned in ascending `(sync_version, id)` order so that
     * the watermark advances monotonically and a page boundary can resume inside a
     * group of rows written by one request.
     */
    sinceVersion?: number;
    /**
     * Exclusive upper bound for a version-ordered page.
     *
     * Captured *before* the read. Without it, a write that lands mid-read could be
     * counted in `syncVersion` while its row fell on a page already passed — and the
     * client would then store a watermark past a row it never received.
     */
    upToVersion?: number;
    /** Ascending cursor within the delta: the last row's version. */
    afterVersion?: number;
    /** The last row's id within the delta; the tiebreaker for `afterVersion`. */
    afterId?: string;
    /** Order by the change cursor instead of newest-first by `taken_at`. */
    byVersion?: boolean;
}

/**
 * The account's own data key, as the AES key that seals its records.
 *
 * The DEK travels as base64 of the raw 32 bytes — that is how `session.ts` mints it
 * and how the browser's `importRawAesKey` consumes it — so decoding is the whole
 * conversion. Deriving anything from it here would produce a key no other holder
 * could reproduce, which is how a record becomes unreadable by its owner.
 */
function dekKey(ctx: AuthContext): Buffer {
    const key = Buffer.from(ctx.recordKey, 'base64');
    if (key.length !== 32) {
        // Deliberately fatal, for the same reason the old platform-key check was:
        // falling back to a key the reader cannot reconstruct would silently break
        // the one promise this table makes, and it would do so invisibly.
        throw new Error(`account data key is ${key.length} bytes, expected 32; refusing to write records`);
    }
    return key;
}

/** Seal a payload under its account's DEK, binding row metadata as GCM AAD (v3:). */
function seal(data: unknown, ctx: AuthContext, meta: { id: string; category: string; takenAt: number }): string {
    return sealPayload(data, dekKey(ctx), recordPayloadAad({ userId: ctx.userId, ...meta }));
}

/** Open a payload under its account's DEK, verifying GCM AAD on v3: rows and supporting legacy v2: rows. */
function open(sealed: string, ctx: AuthContext, meta: { id: string; category: string; takenAt: number }): unknown {
    return openPayload(sealed, dekKey(ctx), recordPayloadAad({ userId: ctx.userId, ...meta }));
}

function isCategory(value: unknown): value is RecordCategory {
    return typeof value === 'string' && (RECORD_CATEGORIES as readonly string[]).includes(value);
}

/**
 * Normalise a client-supplied timestamp.
 *
 * Accepts epoch milliseconds or anything `Date` can parse, because the app has both
 * shapes in flight. An unusable value is rejected rather than defaulted to "now": a
 * record filed at the wrong time is worse than a rejected one, since it silently
 * reorders the timeline it was meant to appear on.
 */
function parseTakenAt(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        // Seconds are a plausible mistake from an API client; anything that would land
        // before 1970 or after the year 3000 in ms is almost certainly seconds.
        const ms = raw < 1e11 ? raw * 1000 : raw;
        return ms;
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Date.parse(raw);
        return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
}

const MAX_BODY_BYTES = 256 * 1024;

/** Rows per INSERT statement in a batch. Bounded so one statement stays clear of the parameter cap. */
const INSERT_CHUNK = 500;

/** One validated, sealed record, ready to insert. */
interface PreparedRecord {
    id: string;
    takenAt: number;
    category: RecordCategory;
    sealed: string;
}

/**
 * Validate and seal one write, or say which id was refused and why.
 *
 * Shared by the single and batch writes so the two cannot drift: a record the
 * batch accepts is one the single write accepts, and a refusal reports the same
 * id and the same reason either way.
 */
function prepareRecord(
    ctx: AuthContext,
    body: { id?: unknown; takenAt?: unknown; category?: unknown; data?: unknown } | undefined,
): { ok: true; value: PreparedRecord } | { ok: false; id: string; error: string } {
    // A client may supply the row id; otherwise the server mints one. The id is
    // deliberately a plain string: the client's ids are structured
    // (`dose:transfem:<id>`), which is what makes a retry idempotent and a row
    // traceable back to what it holds.
    const id = typeof body?.id === 'string' && body.id.trim() !== ''
        ? body.id.trim()
        : `srv:${randomUUID()}`;

    const parsedTakenAt = parseTakenAt(body?.takenAt);
    if (parsedTakenAt === null) return { ok: false, id, error: 'takenAt: must be a date or epoch milliseconds' };
    // Integer-millisecond precision keeps SQL `taken_at`, cursor pagination, and v3 AAD identical.
    const takenAt = Math.trunc(parsedTakenAt);

    const category = body?.category === undefined ? 'dose' : body.category;
    if (!isCategory(category)) {
        return { ok: false, id, error: `category: must be one of ${RECORD_CATEGORIES.join(', ')}` };
    }

    if (body?.data === undefined || body.data === null) return { ok: false, id, error: 'data: required' };

    const sealed = seal(body.data, ctx, { id, category, takenAt });
    if (sealed.length > MAX_BODY_BYTES) return { ok: false, id, error: 'data: too large' };

    return { ok: true, value: { id, takenAt, category, sealed } };
}

/**
 * A settings-class scalar a record carries, ready to fold into the settings row.
 *
 * The app travels each of these under a deterministic id (`scalar:weight`,
 * `scalar:pkParams`, `scalar:appSettings`) with `{ value, stamp }`, and the PK
 * model reads the matching `user_settings` column instead. Which ids are scalars,
 * and how each folds in, is named once in `SETTINGS_SCALARS` (settings.ts); this
 * is only the record-shaped view of one of them.
 */
interface SyncedScalar {
    value: unknown;
    stamp: number;
    absorb: SettingsScalar['absorb'];
}

/** The scalar a record id names, or null when this record is not one. */
function scalarOf(id: string, data: unknown): SyncedScalar | null {
    const scalar = settingsScalarFor(id);
    if (!scalar) return null;
    const body = data as { value?: unknown; stamp?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    return {
        value: body.value,
        stamp: typeof body.stamp === 'number' && Number.isFinite(body.stamp) ? body.stamp : 0,
        absorb: scalar.absorb,
    };
}

/**
 * Reflect the settings-class scalars a sync carried into the account settings,
 * A batch supplies its transaction client so the projection commits or rolls
 * back with its sealed records. The legacy single-record path is best effort.
 */
async function reflectSettings(ctx: AuthContext, synced: SyncedScalar[], client?: PoolClient): Promise<void> {
    for (const scalar of synced) {
        if (client) await scalar.absorb(ctx.userId, scalar.value, scalar.stamp, client);
        else await scalar.absorb(ctx.userId, scalar.value, scalar.stamp).catch(() => undefined);
    }
}

/**
 * The account's current change version.
 *
 * Read before a page rather than after, so a write that lands mid-read cannot be
 * counted here while its row falls on a page already passed: the client would store a
 * watermark past a row it never received. Rows written during the read carry a higher
 * version and arrive on the next delta.
 */
export async function currentSyncVersion(ctx: AuthContext): Promise<number> {
    return (await currentAccountVersion(ctx)).syncVersion;
}

/**
 * Both counters a read hands back, from one row and therefore one instant.
 *
 * They must be read together. `sync_version` says where the change cursor resumes, and
 * `restore_generation` says which epoch the rows belong to; a restore advances both in the
 * same statement, so a read that took them separately could hand back a generation newer
 * than the version it captured — and the client's next delta would then skip every row
 * the restore wrote. Unlike `sync_version`, the generation is a string: it comes back from
 * Postgres as a bigint and is never arithmetic in the app.
 */
export async function currentAccountVersion(
    ctx: AuthContext,
    client?: PoolClient,
): Promise<{ syncVersion: number; restoreGeneration: string }> {
    const { rows } = await (client ?? getPool()).query<{ sync_version: string; restore_generation: string }>(
        'SELECT sync_version, restore_generation FROM users WHERE id = $1',
        [ctx.userId],
    );
    const raw = rows[0]?.sync_version;
    return {
        syncVersion: raw === undefined ? 0 : Number(raw),
        restoreGeneration: rows[0]?.restore_generation ?? '0',
    };
}

async function listByVersion(
    ctx: AuthContext,
    opts: ListOptions,
    limit: number,
    client?: PoolClient,
): Promise<{ records: StoredRecord[]; unreadable: number }> {
    const params: unknown[] = [ctx.userId, limit];
    let where = 'user_id = $1';

    if (typeof opts.sinceVersion === 'number' && Number.isFinite(opts.sinceVersion)) {
        params.push(opts.sinceVersion);
        where += ` AND sync_version > $${params.length}`;
    }
    if (typeof opts.upToVersion === 'number' && Number.isFinite(opts.upToVersion)) {
        params.push(opts.upToVersion);
        where += ` AND sync_version <= $${params.length}`;
    }
    if (typeof opts.afterVersion === 'number' && Number.isFinite(opts.afterVersion)) {
        if (typeof opts.afterId === 'string' && opts.afterId !== '') {
            params.push(opts.afterVersion);
            const versionIdx = params.length;
            params.push(opts.afterId);
            where += ` AND (sync_version, id) > ($${versionIdx}::bigint, $${params.length})`;
        } else {
            params.push(opts.afterVersion);
            where += ` AND sync_version > $${params.length}`;
        }
    }

    const { rows } = await (client ?? getPool()).query<{
        id: string; taken_at: Date; category: string; payload_encrypted: string;
        updated_at: Date; sync_version: string;
    }>(
        `SELECT id, taken_at, category, payload_encrypted, updated_at, sync_version
           FROM records
          WHERE ${where}
          ORDER BY sync_version ASC, id ASC
          LIMIT $2`,
        params,
    );

    const records: StoredRecord[] = [];
    let unreadable = 0;
    for (const row of rows) {
        try {
            const takenAt = row.taken_at.getTime();
            records.push({
                id: row.id,
                takenAt,
                category: isCategory(row.category) ? row.category : 'dose',
                data: open(row.payload_encrypted, ctx, { id: row.id, category: row.category, takenAt }),
                updatedAt: row.updated_at.getTime(),
                syncVersion: Number(row.sync_version),
            });
        } catch {
            unreadable += 1;
        }
    }
    return { records, unreadable };
}

/** Whether this build knows what a stored record id means (and can therefore replace it). */
function recognizedRecordId(id: string): boolean {
    const parts = id.split(':');
    if (parts[0] === 'scalar') {
        return parts.length === 2 && ['weight', 'pkParams', 'appSettings', 'medPlan'].includes(parts[1]);
    }
    if (!MODES.includes(parts[1] as Mode)) return false;
    if (parts[0] === 'del') return parts.length === 3 && Boolean(tombstonePrefix(parts[2]));
    return specForPrefix(parts[0]) !== undefined
        && parts.length >= 3 && Boolean(parts.slice(2).join(':'));
}

/**
 * Why one record of a restore snapshot cannot be accepted, or null when it can.
 *
 * This is stricter than the incremental write path on purpose. A delta is repaired by the
 * next sync if one row is odd, but a restore *replaces* the account: a record that does
 * not match its own id, or whose category disagrees with it, would be written under an
 * identity the app can never read back, and the original copy is gone by then. The check
 * is structural, not clinical — it validates the wire shape the app itself produces.
 */
function restoreRecordProblem(id: string, item: { category?: unknown; data?: unknown }): string | null {
    const parts = id.split(':');
    if (parts[0] === 'scalar') {
        if (parts.length !== 2 || !['weight', 'pkParams', 'appSettings', 'medPlan'].includes(parts[1])) {
            return 'unknown scalar id';
        }
        if (item.category !== 'setting') return 'category must be setting';
        const body = item.data as { stamp?: unknown } | null;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return 'scalar data must be an object';
        if (typeof body.stamp !== 'number' || !Number.isFinite(body.stamp)) return 'scalar stamp must be a number';
        return null;
    }

    const [kind, mode, ...rest] = parts;
    if (!MODES.includes(mode as Mode)) return 'unknown mode';
    if (kind === 'del') {
        if (rest.length !== 1 || !tombstonePrefix(rest[0])) return 'unknown tombstone kind';
        if (item.category !== 'setting') return 'category must be setting';
        const map = item.data;
        if (!map || typeof map !== 'object' || Array.isArray(map)) return 'tombstone data must be an object';
        for (const [appId, at] of Object.entries(map)) {
            if (!appId || typeof at !== 'number' || !Number.isFinite(at)) return 'tombstone stamps must be numbers';
        }
        return null;
    }

    const expectedCategory = specForPrefix(kind)?.category;
    if (!expectedCategory) return 'unknown record kind';
    if (item.category !== expectedCategory) return `category must be ${expectedCategory}`;
    const appId = rest.join(':');
    if (!appId) return 'record id has no local id';
    const data = item.data as { id?: unknown } | null;
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.id !== appId) {
        return 'record payload does not match its id';
    }
    return null;
}

export const RecordService = {
    /**
     * Replace the account's records and settings with one complete snapshot.
     *
     * The caller owns two obligations this function cannot check:
     *
     *   1. `items` is the *whole* state, not a delta. Everything absent from it is
     *      deleted here, which is what "restore" means.
     *   2. `expectedVersion` is the `syncVersion` of a full read this device made.
     *
     * The version is checked inside the transaction, under the account row's lock, so a
     * write that landed after that read makes the restore fail rather than silently
     * discard it. The generation and the version both advance in the same statement:
     * devices holding the old picture will see the generation change on their next read,
     * and any write they attempt before that read is refused.
     */
    async replaceForRestore(ctx: AuthContext, expectedVersion: string, items: unknown): Promise<{ syncVersion: string; restoreGeneration: string }> {
        if (!/^(0|[1-9][0-9]*)$/.test(expectedVersion)) throw new RestoreInputError('expectedVersion: must be the syncVersion of a full read');
        if (!Array.isArray(items)) throw new RestoreInputError('records: must be an array');
        if (items.length > 100_000) throw new RestoreInputError('records: too many for one restore');

        const records: PreparedRecord[] = [];
        const scalars: SyncedScalar[] = [];
        const ids = new Set<string>();
        for (const raw of items) {
            const item = raw as { id?: unknown; takenAt?: unknown; category?: unknown; data?: unknown } | null;
            if (!item || typeof item.id !== 'string' || item.id === '') throw new RestoreInputError('every record needs a string id');
            if (ids.has(item.id)) throw new RestoreInputError(`duplicate record id: ${item.id}`);
            const problem = restoreRecordProblem(item.id, item);
            if (problem) throw new RestoreInputError(`${item.id}: ${problem}`);
            const prepared = prepareRecord(ctx, item);
            if (!prepared.ok) throw new RestoreInputError(`${item.id}: ${prepared.error}`);
            ids.add(item.id);
            records.push(prepared.value);
            const scalar = scalarOf(item.id, item.data);
            if (scalar) scalars.push(scalar);
        }

        return withTransaction(async client => {
            await lockRestoreGeneration(client, ctx);
            const version = await client.query<{ sync_version: string }>('SELECT sync_version FROM users WHERE id = $1', [ctx.userId]);
            if (!version.rows.length) throw new Error('account missing');
            if (version.rows[0].sync_version !== expectedVersion) throw new RestoreVersionConflict();
            // Read every existing row before deleting anything: a row this build cannot
            // place would be dropped by a restore without the user ever seeing it, so the
            // restore is refused instead. (The sweep is one statement, so the check and
            // the delete cannot be interleaved.)
            const existing = await client.query<{ id: string }>('SELECT id FROM records WHERE user_id = $1', [ctx.userId]);
            for (const row of existing.rows) {
                if (!recognizedRecordId(row.id)) throw new RestoreUnsupportedRecordError();
            }
            const priorSettings = await RecordService.get(ctx, 'scalar:appSettings', client);
            const priorZoneSettings = jsonObject(jsonObject(jsonObject(priorSettings?.data)?.value)?.settings) ?? {};
            const deviceSettings = Object.fromEntries(Object.entries(priorZoneSettings).filter(([key]) =>
                key === 'last_known_timezone' || key.startsWith('push_timezone_')));
            if (Object.keys(deviceSettings).length > 0) {
                const setting = items.find(item => item.id === 'scalar:appSettings');
                const stamp = setting?.data?.stamp ?? Date.now();
                const value = { ...setting?.data?.value, settings: { ...setting?.data?.value?.settings, ...deviceSettings },
                    settingsUpdatedAt: setting?.data?.value?.settingsUpdatedAt ?? stamp };
                const item = { id: 'scalar:appSettings', category: 'setting', takenAt: stamp, data: { value, stamp } };
                const prepared = prepareRecord(ctx, item);
                if (!prepared.ok) throw new RestoreInputError(prepared.error);
                const existing = records.findIndex(record => record.id === item.id);
                if (existing < 0) records.push(prepared.value); else records[existing] = prepared.value;
                const syntheticScalar = scalarOf(item.id, item.data);
                if (syntheticScalar) scalars.push(syntheticScalar);
            }
            const advanced = await client.query<{ sync_version: string; restore_generation: string }>(
                'UPDATE users SET sync_version = sync_version + 1, restore_generation = restore_generation + 1 WHERE id = $1 RETURNING sync_version, restore_generation', [ctx.userId],
            );
            const next = advanced.rows[0];
            await client.query('DELETE FROM records WHERE user_id = $1', [ctx.userId]);
            await client.query('DELETE FROM user_settings WHERE user_id = $1', [ctx.userId]);
            for (let start = 0; start < records.length; start += INSERT_CHUNK) {
                const values: unknown[] = [ctx.userId, next.sync_version];
                const tuples = records.slice(start, start + INSERT_CHUNK).map(record => {
                    const at = values.length + 1;
                    values.push(record.takenAt, record.category, record.sealed, record.id);
                    return `($1, to_timestamp($${at} / 1000.0), $${at + 1}, $${at + 2}, $${at + 3}, $2::bigint)`;
                });
                await client.query(`INSERT INTO records (user_id, taken_at, category, payload_encrypted, id, sync_version) VALUES ${tuples.join(', ')}`, values);
            }
            await reflectSettings(ctx, scalars, client);
            return { syncVersion: next.sync_version, restoreGeneration: next.restore_generation };
        });
    },
    /**
     * Re-seal every record under a fresh DEK, in one transaction.
     *
     * This is the response half of the compromise story: a DEK captured from process
     * memory by malware stays valid for as long as the records are sealed under it, so
     * invalidating a theft means re-encrypting the history. Rows that no longer open
     * under the old key (already unreadable, or a pre-per-account-format row) are
     * counted and left alone rather than dropped — rotation must not be the thing that
     * finally destroys a damaged row. The transaction spans the reads and writes: a
     * crash mid-rotation leaves every row on the old key rather than a half-migrated
     * account.
     *
     * Called by `AccountService.rotateKeys`, which re-issues both wrappers afterwards.
     */
    async reencryptAll(
        userId: string,
        oldDek: Buffer,
        newDek: Buffer,
        client?: PoolClient,
    ): Promise<{ reencrypted: number; unreadable: number }> {
        if (oldDek.length !== 32 || newDek.length !== 32) {
            throw new Error('key rotation needs two 32-byte keys');
        }
        const run = async (db: PoolClient) => {
            const { rows } = await db.query<{ id: string; taken_at: Date; category: string; payload_encrypted: string }>(
                `SELECT id, taken_at, category, payload_encrypted FROM records WHERE user_id = $1 ORDER BY id FOR UPDATE`,
                [userId],
            );
            let reencrypted = 0;
            let unreadable = 0;
            for (const row of rows) {
                const aad = recordPayloadAad({
                    userId,
                    id: row.id,
                    category: row.category,
                    takenAt: row.taken_at.getTime(),
                });
                let plain: unknown;
                try {
                    plain = openPayload(row.payload_encrypted, oldDek, aad);
                } catch {
                    unreadable++;
                    continue;
                }
                await db.query(
                    `UPDATE records SET payload_encrypted = $1 WHERE user_id = $3 AND id = $2`,
                    [sealPayload(plain, newDek, aad), row.id, userId],
                );
                reencrypted++;
            }
            return { reencrypted, unreadable };
        };
        // A caller that folds the re-encryption into a larger transaction (rotateKeys
        // commits the metadata swap with it) passes its client in; opening a second
        // connection for a nested transaction would deadlock against this one's row
        // locks.
        return client ? await run(client) : await withTransaction(run);
    },

    /**
     * Store one record, encrypting the payload on the way in.
     *
     * Upsert on the record id, so a retried write after a flaky connection updates the
     * record instead of duplicating it. The id is the client's own identity for the
     * record — structured, and stable across devices — which is why there is no second
     * client-id column to disagree with it.
     */
    async put(
        ctx: AuthContext,
        body: { id?: unknown; takenAt?: unknown; category?: unknown; data?: unknown },
    ): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
        const result = await withTransaction(async client => {
            await lockRestoreGeneration(client, ctx);
            let guarded: unknown = body;
            if (body?.id === 'scalar:appSettings') {
                const storedAppSettings = await RecordService.get(ctx, 'scalar:appSettings', client).catch(() => null);
                const priorAppSettings = jsonObject((storedAppSettings?.data as { value?: unknown } | null)?.value);
                guarded = mergeIncomingAppState(guarded, priorAppSettings);
            }
            if (body?.id === 'scalar:medPlan') {
                guarded = mergeIncomingMedPlan(guarded, await readStoredMedPlan(ctx, client));
            }
            const prepared = prepareRecord(ctx, guarded as { id?: unknown; takenAt?: unknown; category?: unknown; data?: unknown });
            if (!prepared.ok) return { ok: false as const, error: prepared.error };
            const { id, takenAt, category, sealed } = prepared.value;

            const { rows } = await client.query<{ id: string }>(
            `WITH bumped AS (
                 UPDATE users SET sync_version = sync_version + 1
                  WHERE id = $1
              RETURNING sync_version
             )
             INSERT INTO records (user_id, taken_at, category, payload_encrypted, id, sync_version)
             SELECT $1, to_timestamp($2 / 1000.0), $3, $4, $5, bumped.sync_version
               FROM bumped
             ON CONFLICT (user_id, id) DO UPDATE
                SET taken_at = EXCLUDED.taken_at,
                    category = EXCLUDED.category,
                    payload_encrypted = EXCLUDED.payload_encrypted,
                    updated_at = now(),
                    sync_version = EXCLUDED.sync_version
             RETURNING id`,
                [ctx.userId, takenAt, category, sealed, id],
            );
            const scalar = scalarOf(id, (guarded as { data?: unknown })?.data);
            await reflectSettings(ctx, scalar ? [scalar] : [], client);
            if (rows.length === 0) return { ok: false as const, error: 'id_unavailable' };
            return { ok: true as const, id: rows[0].id };
        });

        return result;
    },

    /**
     * Store many records in one request.
     *
     * One multi-row upsert per chunk, not a loop of single writes: the point is a
     * constant number of *client* round trips, and a statement per record would
     * move the same N writes behind a single connection. Every record is validated
     * and sealed by the same `prepareRecord` the single write uses, so a refusal
     * reports the same id and reason it always did.
     *
     * A repeated id is applied last-wins. One INSERT cannot touch the same row
     * twice, so duplicates are collapsed to their last copy before the statement —
     * which is what the sequential loop this replaces did by writing them in order.
     *
     * There is no positional ordering guarantee between records, and none is
     * needed: the writes are independent and keyed by id, so each outcome is
     * reported by id rather than by position. The whole batch is one transaction,
     * which replaces the old "wrote the first k, then failed" partial-write window
     * with all-or-nothing — reported per id either way.
     */
    async putMany(
        ctx: AuthContext,
        itemsOrFactory: unknown,
        factory?: (client: PoolClient) => Promise<unknown[]>,
    ): Promise<
        | { ok: true; written: string[]; rejected: { id: string; reason: string }[] }
        | { ok: false; error: string }
    > {
        if (!factory && !Array.isArray(itemsOrFactory)) return { ok: false, error: 'records: must be an array' };
        const written: string[] = [];
        const result = await withTransaction(async client => {
            await lockRestoreGeneration(client, ctx);
            const items = factory ? await factory(client) : itemsOrFactory;
            if (!Array.isArray(items)) return { ok: false as const, error: 'records: must be an array' };

            const rejected: { id: string; reason: string }[] = [];
            const pending = new Map<string, PreparedRecord>();
            // A sync carries the settings-class scalars — body weight, PK overrides, the
            // app's own settings blob — as records, but the model and the export read
            // the settings table instead. Keep the copy that landed to reflect below;
            // a repeated id is applied last-wins, matching the upsert above it, so the
            // map is keyed by id. Which ids are scalars is named in `SETTINGS_SCALARS`.
            const synced = new Map<string, SyncedScalar>();
            // The app's settings blob is merged, not replaced, before it is sealed.
            //
            // `scalar:appSettings` is the copy the app reads its own preferences from
            // (see `appStateForRead`), and a record write is last-wins — so a blob that
            // mentions only `settings` would drop the `modes` collections, and one that
            // mentions only `modes` would drop the settings. Both are shapes the app
            // produces: `toAppState` omits a half it has nothing to say about. A partial
            // blob must not erase what it never mentioned, which is the rule the settings
            // row already followed. Read before the loop, because the loop seals each item.
            const storedAppSettings = await RecordService.get(ctx, 'scalar:appSettings', client).catch(() => null);
            const priorAppSettings = jsonObject(
                (storedAppSettings?.data as { value?: unknown } | null)?.value,
            );
            // The plan's stored copy, for the same reason: a batch may carry an empty plan
            // that says nothing, and it must not replace a real one. Read before the loop,
            // because the loop seals each item.
            const priorMedPlan = await readStoredMedPlan(ctx, client);
            // The tombstone maps as they stand *before* this batch writes its own. Read here
            // because the sweep below runs after the write, when reading them back would
            // return the copy this batch just stored and the change would look like none.
            const priorTombstones = await readTombstoneMaps(ctx, items, client);
            for (const raw of items) {
                let item: unknown = mergeIncomingMedPlan(
                    mergeIncomingAppState(raw, priorAppSettings),
                    priorMedPlan,
                );
                // Union-merge incoming tombstone maps (`del:<mode>:<kind>`) against prior
                // stored tombstones so concurrent deletes from another device/MCP are never clobbered.
                const rawRec = item as { id?: unknown; data?: unknown } | null;
                if (typeof rawRec?.id === 'string' && rawRec.id.startsWith('del:') && priorTombstones.has(rawRec.id)) {
                    const incomingMap = jsonObject(rawRec.data);
                    const priorMap = priorTombstones.get(rawRec.id)!;
                    if (incomingMap) {
                        const mergedMap: Record<string, number> = {};
                        for (const [k, v] of Object.entries(priorMap)) {
                            if (typeof v === 'number' && Number.isFinite(v)) mergedMap[k] = v;
                        }
                        for (const [k, v] of Object.entries(incomingMap)) {
                            if (typeof v === 'number' && Number.isFinite(v) && (!(k in mergedMap) || v > mergedMap[k])) {
                                mergedMap[k] = v;
                            }
                        }
                        item = { ...rawRec, data: mergedMap };
                    }
                }
                const prepared = prepareRecord(ctx, item as { id?: unknown; takenAt?: unknown; category?: unknown; data?: unknown });
                if (prepared.ok) {
                    pending.set(prepared.value.id, prepared.value);
                    const scalar = scalarOf(prepared.value.id, (item as { data?: unknown })?.data);
                    if (scalar) synced.set(prepared.value.id, scalar);
                } else {
                    rejected.push({ id: prepared.id, reason: prepared.error });
                }
            }

            const records = [...pending.values()];
            if (records.length === 0) return { ok: true as const, rejected, priorTombstones, items };

            // One version for the whole request, taken inside the transaction so it is
            // the value every row of this batch carries. A concurrent batch bumps it
            // again after this commits, which is what keeps the cursors ordered.
            const { rows: bumped } = await client.query<{ sync_version: string }>(
                'UPDATE users SET sync_version = sync_version + 1 WHERE id = $1 RETURNING sync_version',
                [ctx.userId],
            );
            const syncVersion = bumped[0]?.sync_version ?? '0';
            for (let start = 0; start < records.length; start += INSERT_CHUNK) {
                const chunk = records.slice(start, start + INSERT_CHUNK);
                const values: unknown[] = [ctx.userId, syncVersion];
                const tuples = chunk.map((record) => {
                    const at = values.length + 1;
                    values.push(record.takenAt, record.category, record.sealed, record.id);
                    return `($1, to_timestamp($${at} / 1000.0), $${at + 1}, $${at + 2}, $${at + 3}, $2::bigint)`;
                });

                const { rows } = await client.query<{ id: string }>(
                    `INSERT INTO records (user_id, taken_at, category, payload_encrypted, id, sync_version)
                     VALUES ${tuples.join(', ')}
                     ON CONFLICT (user_id, id) DO UPDATE
                        SET taken_at = EXCLUDED.taken_at,
                            category = EXCLUDED.category,
                            payload_encrypted = EXCLUDED.payload_encrypted,
                            updated_at = now(),
                            sync_version = EXCLUDED.sync_version
                     RETURNING id`,
                    values,
                );

                // Every row of the chunk lands: the key is `(user_id, id)`, so a
                // conflict can only be this account's own earlier copy. Nothing is
                // silently skipped any more, and the counts are the chunk's own.
                for (const record of chunk) written.push(record.id);
            }
            await reflectSettings(ctx, [...synced.values()], client);
            return { ok: true as const, rejected, priorTombstones, items };
        });

        if (!result.ok) return result;
        const { rejected, priorTombstones } = result;

        // After the write has committed, so a failure here cannot lose the tombstone
        // that makes the delete stick. The next push carries the same map again and
        // the sweep is idempotent, so a purge that fails is retried by the next sync.
        await purgeTombstoned(ctx, result.items, priorTombstones).catch(() => undefined);
        return { ok: true, written, rejected };
    },

    /**
     * One page of records, newest first, decrypted.
     *
     * `unreadable` counts rows that would not decrypt. It is returned rather than
     * logged so the caller can decide whether to tell the user; a client that ignores
     * it is at least not being lied to about a complete history.
     */
    async list(
        ctx: AuthContext,
        opts: ListOptions = {},
        client?: PoolClient,
    ): Promise<{
        records: StoredRecord[];
        unreadable: number;
        nextPage?: { before: number; beforeId: string };
    }> {
        const limit = Math.min(Math.max(Number(opts.limit ?? 200) || 200, 1), 1000);
        if (opts.byVersion) return listByVersion(ctx, opts, limit, client);

        const params: unknown[] = [ctx.userId, limit];
        let where = 'user_id = $1';

        if (opts.category !== undefined) {
            if (!isCategory(opts.category)) return { records: [], unreadable: 0 };
            params.push(opts.category);
            where += ` AND category = $${params.length}`;
        }
        if (typeof opts.before === 'number' && Number.isFinite(opts.before)) {
            const at = new Date(opts.before).toISOString();
            if (typeof opts.beforeId === 'string' && opts.beforeId !== '') {
                // Composite cursor: strictly before (taken_at, id) as a tuple, so a page
                // boundary inside a group of same-instant rows resumes *within* the group
                // instead of past all of it. `id` is the same key the ORDER BY uses, so
                // the tuple comparison and the sort cannot disagree.
                params.push(at);
                const atIdx = params.length;
                params.push(opts.beforeId);
                where += ` AND (taken_at, id) < ($${atIdx}::timestamptz, $${params.length})`;
            } else {
                // Timestamp-only cursor: everything strictly older than that instant.
                params.push(at);
                where += ` AND taken_at < $${params.length}::timestamptz`;
            }
        }
        if (opts.since !== undefined) {
            params.push(new Date(opts.since).toISOString());
            where += ` AND taken_at >= $${params.length}`;
        }
        if (typeof opts.idPrefix === 'string' && opts.idPrefix !== '') {
            // The prefixes are literal (\`tpl:\`, \`dose:\`), so there is no wildcard to
            // escape; a caller that passed one would be filtering on it deliberately.
            params.push(`${opts.idPrefix}%`);
            where += ` AND id LIKE $${params.length}`;
        }

        const { rows } = await (client ?? getPool()).query<{
            id: string; taken_at: Date; category: string; payload_encrypted: string;
            updated_at: Date;
        }>(
            `SELECT id, taken_at, category, payload_encrypted, updated_at
               FROM records
              WHERE ${where}
              ORDER BY taken_at DESC, id DESC
              LIMIT $2`,
            params,
        );

        const records: StoredRecord[] = [];
        let unreadable = 0;

        for (const row of rows) {
            try {
                const takenAt = row.taken_at.getTime();
                records.push({
                    id: row.id,
                    takenAt,
                    category: isCategory(row.category) ? row.category : 'dose',
                    data: open(row.payload_encrypted, ctx, { id: row.id, category: row.category, takenAt }),
                    updatedAt: row.updated_at.getTime(),
                });
            } catch {
                // One bad row must not hide the rest of someone's history.
                unreadable += 1;
            }
        }

        // A full page can end with unreadable rows. Advance past the last SQL
        // row even when none of the records on the page could be opened.
        const last = rows.at(-1);
        if (last && rows.length === limit) {
            return { records, unreadable, nextPage: { before: last.taken_at.getTime(), beforeId: last.id } };
        }
        return { records, unreadable };
    },

    /** True when a row was removed. Records a tombstone if it is a deletable item so sync does not resurrect it. */
    async remove(ctx: AuthContext, id: string, legacy?: { mode: Mode; kind: string; appId: string }): Promise<boolean> {
        if (id.startsWith('del:')) {
            // A tombstone map is the only record of what was deleted; removing it would
            // let a lagging device resurrect those records on the next sync.
            return false;
        }
        return withTransaction(async client => {
            await lockRestoreGeneration(client, ctx);
            const { rowCount } = await client.query(
                `DELETE FROM records WHERE user_id = $1 AND id = $2`, [ctx.userId, id],
            );
            const removed = (rowCount ?? 0) > 0;
            if (!removed) return false;
            const { rows: versions } = await client.query<{ sync_version: string }>(
                'UPDATE users SET sync_version = sync_version + 1 WHERE id = $1 RETURNING sync_version', [ctx.userId],
            );
            const prefix = id.split(':', 1)[0];
            const deletionKind = specForPrefix(prefix)?.deletionKind;
            const structuredMode = deletionKind && id.split(':', 3).length === 3 ? modeOfKey(id) : null;
            const mode = structuredMode ?? legacy?.mode;
            const appId = structuredMode ? innerIdOfKey(id) : legacy?.appId;
            const kind = structuredMode ? deletionKind : legacy?.kind;
            if (appId && kind && mode && MODES.includes(mode)) {
                const mapKey = `del:${mode}:${kind}`;
                const existing = await client.query<{ taken_at: Date; category: string; payload_encrypted: string }>(
                    'SELECT taken_at, category, payload_encrypted FROM records WHERE user_id = $1 AND id = $2', [ctx.userId, mapKey],
                );
                const prior = existing.rows.length
                    ? open(existing.rows[0].payload_encrypted, ctx, {
                        id: mapKey,
                        category: existing.rows[0].category,
                        takenAt: existing.rows[0].taken_at.getTime(),
                    })
                    : {};
                if (!prior || typeof prior !== 'object' || Array.isArray(prior)) throw new Error('invalid tombstone');
                const nowMs = Date.now();
                const map = { ...(prior as Record<string, number>), [appId]: nowMs };
                await client.query(
                    `INSERT INTO records (user_id, id, taken_at, category, payload_encrypted, sync_version)
                     VALUES ($1, $2, to_timestamp($3 / 1000.0), 'setting', $4, $5::bigint)
                     ON CONFLICT (user_id, id) DO UPDATE SET taken_at = EXCLUDED.taken_at,
                       category = EXCLUDED.category, payload_encrypted = EXCLUDED.payload_encrypted,
                       updated_at = now(), sync_version = EXCLUDED.sync_version`,
                    [ctx.userId, mapKey, nowMs, seal(map, ctx, { id: mapKey, category: 'setting', takenAt: nowMs }), versions[0].sync_version],
                );
            }
            return true;
        });
    },

    /**
     * One record by its exact id, or null.
     *
     * Exact-id rather than a filter, because the id is the client's own address for
     * the row and callers that hold one are resolving it directly. A row belonging to
     * another account reads as absent rather than as a refusal — the same answer an id
     * that never existed gets, so a prober learns nothing from the difference.
     */
    async get(ctx: AuthContext, id: string, client?: PoolClient): Promise<StoredRecord | null> {
        const { rows } = await (client ?? getPool()).query<{
            id: string; taken_at: Date; category: string; payload_encrypted: string; updated_at: Date;
        }>(
            `SELECT id, taken_at, category, payload_encrypted, updated_at
               FROM records WHERE user_id = $1 AND id = $2`,
            [ctx.userId, id],
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        try {
            const takenAt = row.taken_at.getTime();
            return {
                id: row.id,
                takenAt,
                category: isCategory(row.category) ? row.category : 'dose',
                data: open(row.payload_encrypted, ctx, { id: row.id, category: row.category, takenAt }),
                updatedAt: row.updated_at.getTime(),
            };
        } catch {
            // Indistinguishable from "no such record" on purpose: a caller cannot act
            // on the difference, and one unreadable row must not become an error page.
            return null;
        }
    },

    /**
     * Every record in one category, decrypted.
     *
     * A PostgreSQL cursor reads one snapshot, including rows sharing a timestamp.
     * Abort the export if any payload cannot be opened.
     */
    async all(ctx: AuthContext, category?: string): Promise<{ records: StoredRecord[]; unreadable: number }> {
        if (category !== undefined && !isCategory(category)) return { records: [], unreadable: 0 };
        return withTransaction(async client => {
            await client.query(
                `DECLARE export_records NO SCROLL CURSOR FOR
                 SELECT id, taken_at, category, payload_encrypted, updated_at FROM records
                 WHERE user_id = $1 AND ($2::text IS NULL OR category = $2)
                 ORDER BY taken_at DESC, id DESC`,
                [ctx.userId, category ?? null],
            );
            const records: StoredRecord[] = [];
            while (true) {
                const { rows } = await client.query('FETCH FORWARD 1000 FROM export_records');
                for (const row of rows) {
                    const takenAt = row.taken_at.getTime();
                    records.push({
                        id: row.id, takenAt, category: row.category,
                        data: open(row.payload_encrypted, ctx, { id: row.id, category: row.category, takenAt }), updatedAt: row.updated_at.getTime(),
                    });
                }
                if (rows.length < 1000) return { records, unreadable: 0 };
            }
        });
    },

    /** How many records the account holds, without decrypting anything. */
    async count(ctx: AuthContext): Promise<number> {
        const { rows } = await getPool().query<{ n: string }>(
            `SELECT count(*) AS n FROM records WHERE user_id = $1`,
            [ctx.userId],
        );
        return Number(rows[0].n);
    },

    /** The same count split by `category`, for the endpoints that report a breakdown. */
    async countByCategory(ctx: AuthContext): Promise<Record<string, number>> {
        const { rows } = await getPool().query<{ category: string; n: string }>(
            `SELECT category, count(*) AS n FROM records WHERE user_id = $1 GROUP BY category`,
            [ctx.userId],
        );
        const counts: Record<string, number> = {};
        for (const row of rows) counts[row.category] = Number(row.n);
        return counts;
    },
};
