import { isTimeZone, withUtcTime } from '../../../shared/timezone';
/**
 * Two-way merge between this device's records and the newest cloud backup.
 *
 * Replaces the old "detect a difference and ask the user what to do" flow. The
 * prompt could not actually resolve anything — its only action added records
 * the cloud had and this device lacked, so an edit or a deletion left the two
 * sides diverged and the dialog returned on every launch.
 *
 * The merge here is deterministic and symmetric: run it on either device with
 * the same pair of inputs and you get the same result, which is what lets both
 * sides converge without a server-side resolver.
 *
 * Three rules do the work:
 *
 *   - **Records union by id.** Anything either side has, the merge has.
 *   - **Deletions are recorded, not inferred.** Removing a record leaves a
 *     tombstone (id + when). "Absent here, present there" is otherwise
 *     ambiguous — added over there, or deleted over here? — and a plain union
 *     resolves that ambiguity the wrong way every time, resurrecting records
 *     the user deliberately removed. A tombstone answers it outright.
 *   - **Same id, different contents → newest `updatedAt` wins.** Ties (and
 *     records predating `updatedAt`) fall back to comparing the content
 *     fingerprint, purely so both devices pick the *same* side; without a
 *     deterministic tiebreak each keeps its own and the two flip-flop the cloud
 *     backup between them forever.
 *
 * Scalars that aren't records — body weight, PK overrides — carry their own
 * last-write timestamp and are resolved last-write-wins. The medication plan is the
 * one exception: an empty plan is not an opinion, only a marked clear is, because
 * last-write-wins on an array lets any device with a fresh timestamp delete a plan
 * it never had (see `resolvePlan`).
 */

import { isTestosteroneEster, isTestosteroneLab } from '../../../logic';
import { mergePlanReminderVersions, sanitizeMedPlans, type MedPlan } from '../medPlan/medPlan';
import type { GelProduct } from '../gelProducts';

export type ModeKey = 'transfem' | 'transmasc';
export const MODE_KEYS: readonly ModeKey[] = ['transfem', 'transmasc'];

export type RecordKind = 'events' | 'labResults' | 'doseTemplates' | 'journal' | 'quickDoses';
export const RECORD_KINDS: readonly RecordKind[] = ['events', 'labResults', 'doseTemplates', 'journal', 'quickDoses'];

/** id -> epoch ms the record was deleted. */
export type TombstoneMap = Record<string, number>;
export type Tombstones = Record<RecordKind, TombstoneMap>;

export interface ModeBlock {
    events: any[];
    labResults: any[];
    doseTemplates: any[];
    /**
     * Quick-add buttons. An app convenience rather than a clinical record, but it
     * still has to round-trip: they live per mode on the client, and the Core
     * carries them in `app_state.modes[mode].quickDoses`.
     */
    quickDoses: any[];
    /**
     * Private body-and-mood check-ins. One person's own records, stored like every
     * other collection and merged by the same union-plus-tombstone rules.
     */
    journal: any[];
    deletions: Tombstones;
}

/**
 * The app-only settings a user configures once and expects on every device:
 * theme, key colour, language, HRT mode, vial visibility, and the calibration
 * method and history window.
 *
 * These are not clinical records and nothing here validates them beyond their
 * type — but they are the difference between a new device being ready to use and
 * the user configuring everything again by hand. They travel in the Core's
 * `user_settings.app_state` blob.
 *
 * Settings alone never count as "content" for the first upload (see
 * `hasContent`), matching how the default body weight is treated: they ride along
 * with the first record rather than minting an otherwise-empty backup.
 */
export interface AppSettings {
    last_known_timezone?: string;
    theme?: string;
    keyColor?: string;
    lang?: string;
    hrtMode?: string;
    /** Whether the overview hides the anti-androgen reading entirely. Default off. */
    hideAA?: boolean;
    /** Whether E2/T readings show a decimal place. Default off (whole numbers). */
    readingDecimals?: boolean;
    /**
     * How the overview chart draws the primary series: 'line' or '1d' (candles).
     *
     * A string rather than the union on purpose, like `ocrModelTier`: a synced
     * payload may name a style this build retired (the hourly '1h' option), and
     * `normalizeChartStyle` settles it.
     */
    chartStyle?: string;
    calMethod?: string;
    calHistoryMode?: string;
    /** Opt-in per-route calibration isolation (injection / oral / transdermal). Default false. */
    calRouteIsolation?: boolean;
    /** How the Home card's anti-androgen column reads — see antiandrogenReading. */
    aaChartMode?: string;
    /**
     * Minutes past midnight at which a dose-day starts, as a string; `0` is off and
     * an absent key is the 04:00 default. See `doseDayKeyIn` in shared/timezone.ts —
     * it moves which section a record is filed under, never the record's own time.
     */
    doseDayCutoff?: string;
    /**
     * `YYYY-MM-DD` the user's HRT began, or absent when they never said. Only the
     * account line "HRT started N days ago" reads it — see hrtStart.ts.
     */
    hrtStartDate?: string;
    /**
     * The re-check intervals, JSON-encoded (see `RecheckIntervals` in logic.ts).
     *
     * A preference, so it syncs — unlike the *dismissal* state, which stays on the
     * device it was closed on. A medical reminder should reappear on a second
     * device rather than be silently suppressed by the first.
     */
    recheckIntervals?: string;
    /**
     * Which OCR model tier the lab scan uses.
     *
     * A string rather than the union on purpose: this is a synced payload, so it can
     * carry a tier this build has retired ('tiny'). `normalizeOcrModelTier` is what
     * settles it — reading the type as the union here would be a claim about the data
     * that a payload from an older client is free to break.
     */
    ocrModelTier?: string;
    /**
     * Legacy engine preference carried in older cloud backups ('builtin' | 'transmtf').
     * Kept in `APP_SETTING_KEYS` solely so legacy accounts that had `'transmtf'`
     * automatically migrate `gelAdvanced = true` when syncing onto this build.
     */
    pkEngine?: string;
    /**
     * Opt-in advanced gel modeling on the built-in PK engine (product formulation,
     * skin coverage area, sunscreen/moisturizer co-application, early wash-off).
     * Default false; auto-migrated to true for accounts with legacy `pkEngine === 'transmtf'`.
     */
    gelAdvanced?: boolean;
    /**
     * The account's own gel products — ids ≥ 1000, the catalogue a gel record's
     * `gelProductId` resolves against in the built-in gel model (`shared/gelModel.ts`).
     *
     * Validation lives with `sanitizeGelProducts`; the bag only has to carry it so
     * all of the account's devices compute the same curve.
     */
    gelProducts?: GelProduct[];
}

/** Every key `sanitizeAppSettings` will carry. An unknown key is dropped. */
export const APP_SETTING_KEYS: readonly (keyof AppSettings)[] = [
    'theme', 'keyColor', 'lang', 'hrtMode', 'calMethod', 'calHistoryMode', 'calRouteIsolation', 'aaChartMode',
    'doseDayCutoff', 'hrtStartDate', 'recheckIntervals', 'ocrModelTier', 'pkEngine', 'gelAdvanced', 'last_known_timezone',
    'chartStyle', 'readingDecimals', 'hideAA', 'gelProducts',
];

export interface SyncState {
    modes: Record<ModeKey, ModeBlock>;
    /** `undefined` = the payload said nothing about weight. */
    weight?: number;
    weightUpdatedAt: number;
    /** `undefined` = unstated; `null` = explicitly "no overrides". */
    pkParams?: any;
    pkParamsUpdatedAt: number;
    /**
     * The medication plan (用药方案) — the user's own schedule.
     *
     * A scalar like the two above rather than a record collection: it is one small
     * array edited as a whole, so last-write-wins on its stamp is the right rule and
     * a per-plan record would be more machinery for the same outcome. It is carried
     * on the record path so a second device *receives* it — the earlier version only
     * pushed `scalar:medPlan` and never read it, so the plan never left its device.
     */
    medPlan?: MedPlan[];
    medPlanUpdatedAt: number;
    /**
     * When the user deliberately removed every plan, or 0.
     *
     * Emptiness alone is not a deletion. `medPlan: []` also describes a device that
     * has simply never held a plan — a new install, a cleared browser, a device whose
     * one-time metadata migration ran before the account's copy arrived — and letting
     * that win by timestamp is what erased the plan on every device at once. A clear
     * is only a clear when this says so, and only when it postdates the plan it would
     * remove (see `resolvePlan`).
     */
    medPlanClearedAt: number;
    /**
     * App-only configuration, carried in `app_state.settings`.
     *
     * Resolved as a *whole bag* on its stamp, like the two scalars above, rather
     * than per key. Per-key "local wins" cannot be used here: it is not
     * symmetric, so two configured devices would each decide the other was wrong
     * and rewrite the account forever — the same flip-flop the scalar rule's
     * deterministic tiebreak exists to stop. A whole-bag rule is sound because
     * every key is written on first boot, so a device that has run the app at all
     * holds a complete bag.
     */
    appSettings?: AppSettings;
    appSettingsUpdatedAt: number;
}

/**
 * The scalars that travel beside the mode blocks, each with its own stamp.
 *
 * Listed once so the compile-time assertion below can refuse a new `SyncState`
 * field that has no home on the record path. The transport used to name these in
 * three places (`toLocalPayload`, `recordsToPayload`, `normalizeSyncState`) and
 * `toLocalPayload` built only `weight`, so PK overrides were dropped before a
 * record was ever written and nothing failed.
 */
export const SYNC_SCALARS = ['weight', 'pkParams', 'appSettings', 'medPlan'] as const;

type SyncScalarField = (typeof SYNC_SCALARS)[number] | `${(typeof SYNC_SCALARS)[number]}UpdatedAt`;
/**
 * Scalar bookkeeping that is not `UpdatedAt`.
 *
 * The clear marker is not an edit stamp — it only exists on a plan that is empty —
 * so it is named here rather than folded into the `UpdatedAt` pattern, which would
 * also let a `weightClearedAt` through.
 */
type SyncScalarSidecar = 'medPlanClearedAt';
type UnaccountedSyncField = Exclude<keyof SyncState, 'modes' | SyncScalarField | SyncScalarSidecar>;
const _everySyncFieldIsAScalar: [UnaccountedSyncField] extends [never]
  ? true
  : ['SyncState field is not a declared scalar', UnaccountedSyncField] = true;
void _everySyncFieldIsAScalar;

export interface MergeStats {
    /** Records the cloud had that this device did not. */
    added: number;
    /** Records replaced by a newer version from the cloud. */
    updated: number;
    /** Records dropped here because another device deleted them. */
    removed: number;
}

export interface MergeResult {
    merged: SyncState;
    stats: MergeStats;
    /** The merge changed what this device holds — apply it locally. */
    localChanged: boolean;
    /** The merge holds something the cloud backup does not — push it. */
    remoteStale: boolean;
}

/**
 * Tombstones are kept long enough to reach a device that has been offline for a
 * season, and no longer. A device that misses the window resurrects the record
 * — the same failure any tombstone-expiring system has, traded against a
 * deletion log that grows without bound.
 */
export const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * Hard ceiling per kind, so a mass delete can't push the backup past the 2 MiB
 * the endpoint accepts. Past it the oldest tombstones are dropped, and records
 * they covered come back if another device still holds them — clearing a
 * history longer than this in one go is the only way to reach that.
 */
export const TOMBSTONE_MAX_PER_KIND = 5000;

// --- Shapes -----------------------------------------------------------------

export function emptyTombstones(): Tombstones {
    return { events: {}, labResults: {}, doseTemplates: {}, journal: {}, quickDoses: {} };
}

function emptyModeBlock(): ModeBlock {
    return { events: [], labResults: [], doseTemplates: [], quickDoses: [], journal: [], deletions: emptyTombstones() };
}

export function emptySyncState(): SyncState {
    return {
        modes: { transfem: emptyModeBlock(), transmasc: emptyModeBlock() },
        weightUpdatedAt: 0,
        pkParamsUpdatedAt: 0,
        appSettingsUpdatedAt: 0,
        medPlanUpdatedAt: 0,
        medPlanClearedAt: 0,
    };
}

function asArray(value: unknown): any[] {
    return Array.isArray(value) ? value : [];
}

function asTimestamp(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

export function sanitizeTombstoneMap(raw: unknown): TombstoneMap {
    const out: TombstoneMap = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
        if (!id) continue;
        const ts = asTimestamp(at);
        if (ts > 0) out[id] = ts;
    }
    return out;
}

export function sanitizeTombstones(raw: unknown): Tombstones {
    const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
        events: sanitizeTombstoneMap(src.events),
        labResults: sanitizeTombstoneMap(src.labResults),
        doseTemplates: sanitizeTombstoneMap(src.doseTemplates),
        journal: sanitizeTombstoneMap(src.journal),
        quickDoses: sanitizeTombstoneMap(src.quickDoses),
    };
}

/**
 * Keep only known settings keys with a usable value.
 *
 * A payload from a future build (or a hand-edited file) must not be able to put
 * this build into a state its own readers do not understand, so an unrecognised
 * key is dropped rather than stored. The value is carried as-is otherwise: these
 * are the user's choices in their own language, not enumerations this module
 * ought to police.
 */
/**
 * The non-string settings, so the per-key value type is decided by the key rather
 * than by the value. Accepting a string for every key (the obvious
 * `typeof value === 'string'` check) would let a payload put a boolean setting in
 * as a string, where its own reader — which compares against the string 'false' —
 * would read it as *true*.
 */
const BOOLEAN_SETTING_KEYS: ReadonlySet<keyof AppSettings> = new Set(['readingDecimals', 'hideAA', 'calRouteIsolation', 'gelAdvanced']);

export function sanitizeAppSettings(raw: unknown): AppSettings {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const src = raw as Record<string, unknown>;
    // Accumulated as `unknown` and cast once: under the key union the write type
    // is the *intersection* of the member types, so a boolean key and the rest's
    // string collapse to `never` and no per-key assignment type-checks — even
    // though each branch here has just checked the value's type.
    const out: Record<string, unknown> = {};
    for (const key of APP_SETTING_KEYS) {
        if (key === 'last_known_timezone' && !isTimeZone(src[key])) continue;
        const value = src[key];
        if (BOOLEAN_SETTING_KEYS.has(key)) {
            if (typeof value === 'boolean') out[key] = value;
        } else if (key === 'gelProducts') {
            // An array, not a string; the engine's sanitizer is the validator.
            if (Array.isArray(value)) out[key] = value;
        } else if (typeof value === 'string' && value !== '') {
            out[key] = value;
        }
    }
    return out as AppSettings;
}

/** Drop expired entries, then the oldest ones once the per-kind ceiling is hit. */
export function pruneTombstoneMap(map: TombstoneMap, now: number): TombstoneMap {
    const live = Object.entries(map).filter(([, at]) => now - at < TOMBSTONE_TTL_MS);
    if (live.length > TOMBSTONE_MAX_PER_KIND) {
        live.sort((a, b) => b[1] - a[1]);
        live.length = TOMBSTONE_MAX_PER_KIND;
    }
    return Object.fromEntries(live);
}

export function pruneTombstones(t: Tombstones, now: number): Tombstones {
    return {
        events: pruneTombstoneMap(t.events, now),
        labResults: pruneTombstoneMap(t.labResults, now),
        doseTemplates: pruneTombstoneMap(t.doseTemplates, now),
        journal: pruneTombstoneMap(t.journal, now),
        quickDoses: pruneTombstoneMap(t.quickDoses, now),
    };
}

function mergeTombstoneMaps(a: TombstoneMap, b: TombstoneMap): TombstoneMap {
    const out: TombstoneMap = Object.assign(Object.create(null), a);
    for (const [id, at] of Object.entries(b)) {
        if (!Object.hasOwn(out, id) || at > out[id]) out[id] = at;
    }
    return { ...out };
}

// --- Payload normalisation --------------------------------------------------

/**
 * Route a flat (pre-`modes`) payload into the two mode blocks.
 *
 * The payload's own `mode` field is deliberately not trusted: v1 exports
 * predate it entirely, and a payload assembled by hand or by an older build can
 * carry both kinds regardless of what it claims. The ester / lab-unit partition
 * is what the import path already uses to keep testosterone records out of the
 * transfem log, and it answers per record rather than per file.
 */
function routeFlatPayload(payload: any, modes: Record<ModeKey, ModeBlock>): void {    for (const ev of asArray(payload.events)) {
        if (!ev || typeof ev !== 'object') continue;
        modes[isTestosteroneEster(ev.ester) ? 'transmasc' : 'transfem'].events.push(ev);
    }
    for (const lab of asArray(payload.labResults)) {
        if (!lab || typeof lab !== 'object') continue;
        // An unknown analyte cannot be classified. The record is kept but remains
        // `unknown`, so calibration and both mode views exclude it until the user
        // confirms the hormone; the bucket here is only a storage location.
        modes[isTestosteroneLab(lab) ? 'transmasc' : 'transfem'].labResults.push(lab);
    }
    for (const tpl of asArray(payload.doseTemplates)) {
        if (!tpl || typeof tpl !== 'object') continue;
        modes[isTestosteroneEster(tpl.ester) ? 'transmasc' : 'transfem'].doseTemplates.push(tpl);
    }
}

/** Read any export/backup payload — bare array, flat v1, or v2 `modes` — into a SyncState. */
export function normalizeSyncState(payload: unknown): SyncState {
    const state = emptySyncState();
    if (!payload) return state;

    // Oldest export format: a naked array of dose events.
    if (Array.isArray(payload)) {
        routeFlatPayload({ events: payload }, state.modes);
        return state;
    }
    if (typeof payload !== 'object') return state;

    const p = payload as Record<string, any>;

    if (p.modes && typeof p.modes === 'object' && !Array.isArray(p.modes)) {
        for (const m of MODE_KEYS) {
            const block = p.modes[m];
            if (!block || typeof block !== 'object') continue;
            state.modes[m] = {
                events: asArray(block.events).map(withUtcTime),
                labResults: asArray(block.labResults).map(withUtcTime),
                doseTemplates: asArray(block.doseTemplates),
                quickDoses: asArray(block.quickDoses),
                journal: asArray(block.journal).map(withUtcTime),
                deletions: sanitizeTombstones(block.deletions),
            };
        }
    } else {
        routeFlatPayload(p, state.modes);
    }

    if (typeof p.weight === 'number' && Number.isFinite(p.weight) && p.weight > 0) {
        state.weight = p.weight;
        // A payload from before per-field stamps still has to lose to a stamped
        // one, but must beat "nothing at all" — hence 1 rather than 0.
        state.weightUpdatedAt = asTimestamp(p.weightUpdatedAt) || 1;
    }
    if (p.pkParams !== undefined) {
        state.pkParams = p.pkParams ?? null;
        state.pkParamsUpdatedAt = asTimestamp(p.pkParamsUpdatedAt) || 1;
    }
    // The plan rides at the top level, next to weight and pkParams. Sanitised on the
    // way in, so a hand-written file or a newer client cannot put an unusable plan
    // into storage.
    if (p.medPlan !== undefined) {
        state.medPlan = sanitizeMedPlans(p.medPlan);
        state.medPlanUpdatedAt = asTimestamp(p.medPlanUpdatedAt) || 1;
    }
    // No floor of 1 here: the clear marker means "the user deleted the plan at this
    // instant", and 0 is exactly the absence of that claim.
    state.medPlanClearedAt = asTimestamp(p.medPlanClearedAt);

    // App-only settings ride in the Core's `app_state.settings`, read here rather
    // than at the call site so every surface that consumes a payload — sync, a
    // file import, a hand-written file — applies them the same way.
    const settings = sanitizeAppSettings((p.appState as any)?.settings);
    if (Object.keys(settings).length > 0) {
        state.appSettings = settings;
        // A payload from a build that predates the stamp still has to lose to a
        // stamped one, and beat "nothing at all" — the same floor of 1 the other
        // scalars use.
        state.appSettingsUpdatedAt = asTimestamp((p.appState as any)?.settingsUpdatedAt) || 1;
    }

    return state;
}

// --- Content fingerprints ---------------------------------------------------

/**
 * Fields that decide whether two records with the same id are the same record.
 * `updatedAt` is excluded on purpose: it is bookkeeping, and including it would
 * make two byte-identical records look like a conflict.
 */
const CONTENT_FIELDS: Record<RecordKind, readonly string[]> = {
    // Quick-add buttons. Matched by id like the rest, so a deletion is expressible.
    quickDoses: ['route', 'ester', 'value'],
    events: ['route', 'ester', 'doseMG', 'timeH', 'timestamp_utc_ms', 'recorded_tz', 'medPlanId', 'loggedAtUtcMs', 'extras'],
    // Monitoring bloods are part of the record, so a later edit to prolactin/ALT/K
    // has to show up as a content change; omitting them made the merge treat the two
    // versions as the same record and keep whichever copy it already held.
    // `analyte` belongs here for the same reason: the upgrade migration writes it
    // onto legacy rows, and without it that write is invisible to the transport
    // (never uploaded) and a pull can hand the untyped copy straight back.
    labResults: ['analyte', 'unit', 'concValue', 'timeH', 'timestamp_utc_ms', 'recorded_tz', 'monitoringOnly', 'prolactin', 'prolactinUln', 'alt', 'altUln', 'ast', 'potassium', 'lh', 'lhUln', 'fsh', 'fshUln'],
    doseTemplates: ['name', 'route', 'ester', 'doseMG', 'extras'],
    // Everything a check-in holds. The scales may be absent ("not answered"),
    // which stableString renders as an empty slot, so one answered scale is
    // enough to make an edit visible.
    journal: ['timeH', 'timestamp_utc_ms', 'recorded_tz', 'urinaryTolerance', 'skinOil', 'hairLoss', 'bodyHair', 'moodTolerance', 'symptoms', 'note'],
};

export function stableString(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (Array.isArray(value)) return `[${value.map(stableString).join(',')}]`;
    if (typeof value === 'object') {
        const o = value as Record<string, unknown>;
        return `{${Object.keys(o).sort().map(k => `${k}:${stableString(o[k])}`).join(',')}}`;
    }
    // Normalise numerics so 4, 4.0 and a hand-edited "4" don't read as an edit.
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    const n = Number(value);
    return Number.isFinite(n) && String(value).trim() !== '' ? String(n) : String(value);
}

/**
 * The identity of one record's *content*, for a given kind.
 *
 * Exported because the sync transport decides what to upload by it: a record the
 * server already holds is one whose identity matches, and "already holds" has to mean
 * exactly what the merge means by it. Comparing whole records instead would treat the
 * bookkeeping fields `updatedAt`/`createdAt` as content — the quick-dose `createdAt`
 * drift documented in `fingerprintState` — and the two devices would re-upload to each
 * other forever.
 */
export function contentFingerprint(kind: RecordKind, record: any): string {
    return CONTENT_FIELDS[kind].map(f => stableString(record?.[f])).join('|');
}

function recordId(record: any): string | null {
    return record && typeof record.id === 'string' && record.id ? record.id : null;
}

function recordStamp(record: any): number {
    return asTimestamp(record?.updatedAt);
}

// --- Merge ------------------------------------------------------------------

/**
 * Whether a tombstone should still suppress a record.
 *
 * The old rule was "any tombstone for this id wins", which made a delete permanent:
 * restoring a record from a backup cleared the local tombstone but not the one the
 * cloud had already stored, so the next sync brought it back and dropped the restored
 * record again. The symptom was "the import worked, then the records vanished a few
 * seconds later".
 *
 * A tombstone records *when* the delete happened, and a record carries `updatedAt`, so
 * the two are comparable — and that comparison is what makes a restore able to say
 * "this copy is newer than the delete". A deleted-then-restored record therefore
 * survives, while a record that merely predates its own deletion does not.
 *
 * When a record has no usable stamp (`updatedAt` absent — a hand-written import, or a
 * quick dose, which has only `createdAt`), the tombstone wins as before: an
 * unverifiable claim of newness is not enough to undo a deletion.
 */
function tombstoneSuppresses(tombstoneAt: number, record: unknown): boolean {
    const recordAt = recordStamp(record);
    if (!Number.isFinite(recordAt) || recordAt <= 0) return true;
    return recordAt <= tombstoneAt;
}

function mergeKind(
    kind: RecordKind,
    local: any[],
    remote: any[],
    tombstones: TombstoneMap,
    stats: MergeStats,
): any[] {
    const out = new Map<string, any>();
    const dropped = new Set<string>();

    for (const record of local) {
        const id = recordId(record);
        if (!id) continue;
        const deletedAt = Object.hasOwn(tombstones, id) ? tombstones[id] : undefined;
        if (deletedAt !== undefined && tombstoneSuppresses(deletedAt, record)) {
            // Deleted on another device, and this copy does not postdate the delete.
            if (!dropped.has(id)) {
                dropped.add(id);
                stats.removed++;
            }
            continue;
        }
        out.set(id, record);
    }

    for (const record of remote) {
        const id = recordId(record);
        if (!id) continue;
        const deletedAt = Object.hasOwn(tombstones, id) ? tombstones[id] : undefined;
        if (deletedAt !== undefined && tombstoneSuppresses(deletedAt, record)) continue;

        const mine = out.get(id);
        if (mine === undefined) {
            out.set(id, record);
            stats.added++;
            continue;
        }

        const mineFp = contentFingerprint(kind, mine);
        const theirsFp = contentFingerprint(kind, record);
        if (mineFp === theirsFp) {
            // Same record on both sides. Adopt the later stamp so the two copies
            // stop differing in metadata and the comparison settles.
            const stamp = Math.max(recordStamp(mine), recordStamp(record));
            if (stamp > 0 && recordStamp(mine) !== stamp) out.set(id, { ...mine, updatedAt: stamp });
            continue;
        }

        const mineAt = recordStamp(mine);
        const theirsAt = recordStamp(record);
        const theirsWins = theirsAt !== mineAt
            ? theirsAt > mineAt
            // Neither side is provably newer. Pick by fingerprint so this device
            // and the other one reach the same answer and stop overwriting each
            // other; which of the two it lands on is arbitrary by necessity.
            : theirsFp > mineFp;
        if (theirsWins) {
            out.set(id, record);
            stats.updated++;
        }
    }

    // Prune stale tombstones that were beaten by a newer surviving record so
    // they do not linger in synced state after the revival has converged.
    for (const id of out.keys()) {
        if (Object.hasOwn(tombstones, id)) delete tombstones[id];
    }

    return [...out.values()];
}

/**
 * Later stamp wins; a side that says nothing never beats one that does.
 *
 * The tie needs the same deterministic tiebreak the records get, and for the
 * same reason. Two devices upgrading from a build that never stamped weight
 * both arrive with the floor stamp, so "keep local on a tie" has each of them
 * decide the other is wrong and upload — for as long as both stay open, against
 * an endpoint that keeps ten revisions.
 */
function resolveScalar<T>(
    localValue: T | undefined, localAt: number,
    remoteValue: T | undefined, remoteAt: number,
): { value: T | undefined; at: number } {
    if (localValue === undefined) return { value: remoteValue, at: remoteAt };
    if (remoteValue === undefined) return { value: localValue, at: localAt };
    if (remoteAt !== localAt) {
        return remoteAt > localAt
            ? { value: remoteValue, at: remoteAt }
            : { value: localValue, at: localAt };
    }
    return stableString(remoteValue) > stableString(localValue)
        ? { value: remoteValue, at: remoteAt }
        : { value: localValue, at: localAt };
}

interface PlanSide {
    plans: MedPlan[] | undefined;
    /** The last edit. */
    updatedAt: number;
    /** The user's own "remove every plan", 0 when there was none. */
    clearedAt: number;
}

interface ResolvedPlan {
    plans: MedPlan[] | undefined;
    updatedAt: number;
    clearedAt: number;
}

/**
 * Which copy of the medication plan survives a merge.
 *
 * Deliberately **not** the plain last-write-wins rule the other scalars use. That
 * rule treats an empty array as an opinion, so any device that can fabricate a newer
 * stamp deletes the plan for everyone — and one did: the metadata migration rewrote
 * the plan on first launch, including when it held nothing, and a fresh device's
 * "[] @ now" beat the account's real plan on every device. The failure was reported
 * as the plan silently disappearing everywhere at once.
 *
 * The rule here is that **emptiness alone carries no weight**:
 *
 *   - both sides hold plans → last write wins, as before (the tie is decided by
 *     content so two devices agree, the same reason `resolveScalar` has one);
 *   - one side is empty → it wins only if it carries a clear marker newer than the
 *     other side's plan, i.e. the user deleted the plan after it was written;
 *   - otherwise the non-empty side wins, whatever the stamps say. A device that has
 *     never held a plan is simply silent, not a deletion.
 *
 * The returned `clearedAt` is dropped whenever a plan survives, so a stale marker can
 * never outlive the plan it cleared.
 */
function resolvePlan(local: PlanSide, remote: PlanSide): ResolvedPlan {
    const has = (side: PlanSide) => (side.plans?.length ?? 0) > 0;

    if (!has(local) && !has(remote)) {
        // Neither holds a plan. Keep whichever states more, so a clear still reaches
        // the other devices and a plain empty copy never invents one.
        const silent = (side: PlanSide) => side.plans === undefined && side.clearedAt === 0;
        if (silent(local) && silent(remote)) return { plans: undefined, updatedAt: 0, clearedAt: 0 };
        const winner = local.clearedAt !== remote.clearedAt
            ? (local.clearedAt > remote.clearedAt ? local : remote)
            : (local.updatedAt >= remote.updatedAt ? local : remote);
        return { plans: [], updatedAt: winner.updatedAt, clearedAt: Math.max(local.clearedAt, remote.clearedAt) };
    }

    if (!has(remote)) {
        const remoteCleared = remote.clearedAt > 0 && remote.clearedAt > local.updatedAt;
        return remoteCleared
            ? { plans: [], updatedAt: remote.updatedAt, clearedAt: remote.clearedAt }
            : { plans: local.plans, updatedAt: local.updatedAt, clearedAt: 0 };
    }

    if (!has(local)) {
        const localCleared = local.clearedAt > 0 && local.clearedAt > remote.updatedAt;
        return localCleared
            ? { plans: [], updatedAt: local.updatedAt, clearedAt: local.clearedAt }
            : { plans: remote.plans, updatedAt: remote.updatedAt, clearedAt: 0 };
    }

    // Both hold plans: the original last-write-wins, with the same deterministic
    // tiebreak so the two devices cannot keep overwriting each other.
    const localWins = local.updatedAt !== remote.updatedAt
        ? local.updatedAt > remote.updatedAt
        : stableString(local.plans) >= stableString(remote.plans);
    const winner = localWins ? local : remote;
    return { plans: winner.plans, updatedAt: winner.updatedAt, clearedAt: 0 };
}

/**
 * Settings are resolved as one bag on their stamp, by the same rule and for the
 * same reason as the two scalars above (see `resolveScalar`) — hence the direct
 * call at the call site rather than a bespoke rule here.
 */

/**
 * Build the `appState` blob the Core stores, from a merged state.
 *
 * The Core keeps two different things in one column: `modes` (templates and
 * quick doses, which the server surfaces back under `modes`) and `settings`
 * (app-only preferences, which only the app reads). Both directions live here so
 * the shape has one definition rather than one per call site — the previous
 * arrangement had the build side and the read side disagreeing, which is exactly
 * how the blob came to be written by nothing.
 */
export function toAppState(state: SyncState): Record<string, unknown> {
    const modes: Record<string, unknown> = {};
    for (const m of MODE_KEYS) {
        modes[m] = {
            doseTemplates: state.modes[m].doseTemplates,
            quickDoses: state.modes[m].quickDoses,
        };
    }
    return {
        modes,
        ...(state.appSettings && Object.keys(state.appSettings).length > 0
            ? { settings: state.appSettings }
            : {}),
        // Inside the blob: the Core stores `appState` verbatim and returns only
        // that, so a stamp kept outside it would not survive the round trip.
        ...(state.appSettingsUpdatedAt > 0
            ? { settingsUpdatedAt: state.appSettingsUpdatedAt }
            : {}),
    };
}

export function mergeSyncStates(local: SyncState, remote: SyncState | null): MergeResult {
    const stats: MergeStats = { added: 0, updated: 0, removed: 0 };

    if (!remote) {
        return {
            merged: local,
            stats,
            localChanged: false,
            // Nothing in the cloud yet — worth uploading only if there is
            // something to upload.
            remoteStale: hasContent(local),
        };
    }

    const merged = emptySyncState();
    for (const m of MODE_KEYS) {
        const deletions: Tombstones = {
            events: mergeTombstoneMaps(local.modes[m].deletions.events, remote.modes[m].deletions.events),
            labResults: mergeTombstoneMaps(local.modes[m].deletions.labResults, remote.modes[m].deletions.labResults),
            doseTemplates: mergeTombstoneMaps(local.modes[m].deletions.doseTemplates, remote.modes[m].deletions.doseTemplates),
            journal: mergeTombstoneMaps(local.modes[m].deletions.journal, remote.modes[m].deletions.journal),
            quickDoses: mergeTombstoneMaps(local.modes[m].deletions.quickDoses, remote.modes[m].deletions.quickDoses),
        };
        merged.modes[m] = {
            events: mergeKind('events', local.modes[m].events, remote.modes[m].events, deletions.events, stats),
            labResults: mergeKind('labResults', local.modes[m].labResults, remote.modes[m].labResults, deletions.labResults, stats),
            doseTemplates: mergeKind('doseTemplates', local.modes[m].doseTemplates, remote.modes[m].doseTemplates, deletions.doseTemplates, stats),
            quickDoses: mergeKind('quickDoses', local.modes[m].quickDoses, remote.modes[m].quickDoses, deletions.quickDoses, stats),
            journal: mergeKind('journal', local.modes[m].journal, remote.modes[m].journal, deletions.journal, stats),
            deletions,
        };
    }

    const weight = resolveScalar(local.weight, local.weightUpdatedAt, remote.weight, remote.weightUpdatedAt);
    merged.weight = weight.value;
    merged.weightUpdatedAt = weight.at;

    const pk = resolveScalar(local.pkParams, local.pkParamsUpdatedAt, remote.pkParams, remote.pkParamsUpdatedAt);
    merged.pkParams = pk.value;
    merged.pkParamsUpdatedAt = pk.at;

    const appSettings = resolveScalar(
        local.appSettings, local.appSettingsUpdatedAt,
        remote.appSettings, remote.appSettingsUpdatedAt,
    );
    let resolvedSettings = appSettings.value;
    // Only backfill `hrtStartDate` when the winning bag omitted the key entirely
    // (e.g. a legacy/fresh device that never wrote it), never when the winning
    // bag explicitly cleared it to `''`.
    if (resolvedSettings && resolvedSettings.hrtStartDate === undefined) {
        const fallbackDate = local.appSettings?.hrtStartDate || remote.appSettings?.hrtStartDate;
        if (fallbackDate) {
            resolvedSettings = { ...resolvedSettings, hrtStartDate: fallbackDate };
        }
    }
    merged.appSettings = resolvedSettings;
    merged.appSettingsUpdatedAt = appSettings.at;

    const plan = resolvePlan(
        { plans: local.medPlan, updatedAt: local.medPlanUpdatedAt, clearedAt: local.medPlanClearedAt },
        { plans: remote.medPlan, updatedAt: remote.medPlanUpdatedAt, clearedAt: remote.medPlanClearedAt },
    );
    merged.medPlan = plan.plans;
    merged.medPlanUpdatedAt = plan.updatedAt;
    merged.medPlanClearedAt = plan.clearedAt;

    const mergedFp = fingerprintState(merged);
    return {
        merged,
        stats,
        localChanged: mergedFp !== fingerprintState(local),
        remoteStale: mergedFp !== fingerprintState(remote),
    };
}

/**
 * Whether a state holds anything a user put there.
 *
 * Comparing against an empty state does not answer this: every payload this app
 * builds carries a body weight, defaulted to 70 kg, so "differs from empty" is
 * true the moment you sign in and mints a backup holding nothing but that
 * default. A scalar counts only once it has a real stamp — the floor stamp of 1
 * is what an unstamped payload gets, the untouched default included.
 *
 * The plan counts by what it holds, not by its stamp: a device whose plan is empty
 * has nothing to contribute, and one that never edited it still carries a stamped
 * empty copy from an older build. A deliberate clear is content — it is the only
 * thing that may remove a plan elsewhere — so it keeps counting.
 */
export function hasContent(state: SyncState): boolean {
    for (const m of MODE_KEYS) {
        const block = state.modes[m];
        for (const kind of RECORD_KINDS) {
            if ((block[kind] as any[]).length > 0) return true;
            if (Object.keys(block.deletions[kind]).length > 0) return true;
        }
    }
    return state.weightUpdatedAt > 1
        || state.pkParamsUpdatedAt > 1
        || (state.medPlan?.length ?? 0) > 0
        || state.medPlanClearedAt > 0;
}

/**
 * Stable identity of a state's *content*, used to decide whether a write is
 * worth making. Ordering, `updatedAt`, and tombstone timestamps are excluded:
 * two devices legitimately disagree on all three while holding the same data,
 * and counting those as a difference would have them upload to each other in a
 * loop — against a backup endpoint that keeps ten revisions and rate-limits to
 * twenty writes a minute.
 */
export function fingerprintState(state: SyncState): string {
    const parts: string[] = [];
    for (const m of MODE_KEYS) {
        const block = state.modes[m];
        for (const kind of RECORD_KINDS) {
            const rows = (block[kind] as any[])
                .map(r => {
                    const id = recordId(r);
                    return id ? `${id}=${contentFingerprint(kind, r)}` : null;
                })
                .filter((r): r is string => r !== null)
                .sort();
            parts.push(`${m}.${kind}:${rows.join(';')}`);
            parts.push(`${m}.${kind}.del:${Object.keys(block.deletions[kind]).sort().join(';')}`);
        }
        // quickDoses needs no line of its own here: it is in RECORD_KINDS, so the loop
        // above already folded it in through `contentFingerprint`. The duplicate that
        // used to sit here hashed the *whole record* with `stableString`, which
        // includes `createdAt` — and `createdAt` legitimately differs between two
        // devices holding the same button (an import restamps a missing one). So the
        // fingerprints never converged and both devices pushed forever, which is the
        // flip-flop the header warns about, reintroduced by the redundancy itself.
    }
    parts.push(`weight:${state.weight === undefined ? '' : stableString(state.weight)}`);
    parts.push(`pkParams:${state.pkParams === undefined ? '' : stableString(state.pkParams)}`);
    // Settings participate: changing the theme is a change worth pushing, and
    // omitting them here would have the change sit locally until some unrelated
    // record edit happened to make the fingerprint differ.
    parts.push(`appSettings:${state.appSettings === undefined ? '' : stableString(state.appSettings)}`);
    parts.push(`medPlan:${state.medPlan === undefined ? '' : stableString(state.medPlan)}`);
    // The marker is what tells an empty plan ("the user removed them") from an empty
    // plan ("this device has nothing to say"), so it is part of the content: losing
    // it would turn a clear into silence, and gaining one would turn silence into a
    // deletion.
    parts.push(`medPlanClearedAt:${state.medPlanClearedAt > 0 ? state.medPlanClearedAt : ''}`);
    return parts.join('\n');
}
