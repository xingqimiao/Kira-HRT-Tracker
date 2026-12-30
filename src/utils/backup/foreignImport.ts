/**
 * Recognise another HRT tracker's export and convert it to this app's shape.
 *
 * Kept as a plain module — no React, no DOM — so `scripts/check-foreign-import.mjs`
 * can import and exercise it headlessly, the same way `bodyJournal.ts`'s sanitiser
 * is tested. The import path itself is a hook closure and cannot be reached that way.
 *
 * ── Why recognition is not shape-sniffing alone ──────────────────────────────
 *
 * This app was forked from Oyama's tracker, so an Oyama export and a Kira export
 * carry the same `meta` / `modes` / `events` keys. Shape alone cannot tell them
 * apart, and a wrong guess is silent rather than loud. Where we can, we therefore
 * read an explicit `format` field (see docs/hrt-import-export-protocol.md §3) and
 * fall back to shape only for files written before that field existed. In practice
 * the ambiguity is harmless for these two because both are passed through
 * unconverted — but the report a user sees should still name the right source.
 */

import { isFeatherlineBackup, mapFeatherlineSnapshot } from './featherlineBackup.ts';

/** The other trackers we can read, plus our own. */
export type ForeignSource = 'kira' | 'oyama' | 'transmtf' | 'featherline';

export interface ForeignDetection {
    /** `null` when the input is not a tracker export we recognise. */
    source: ForeignSource | null;
    /** The parsed JSON, when the input was text. Absent for binary (Featherline). */
    parsed?: unknown;
    /** The raw bytes, when the input was a Featherline backup file. */
    bytes?: Uint8Array;
    /** True when the file is a password-protected envelope. */
    encrypted: boolean;
    /**
     * For a JSON envelope, whether it declares its PBKDF2 iteration count.
     * Our own and Oyama's envelopes do; Transmtf's does not, and our `decryptData`
     * defaults a missing count to 100000 — which is exactly what Transmtf uses. So
     * this is informational: both decrypt with the existing helper.
     */
    hasIter: boolean;
    /** Why recognition failed, for a message the user can act on. */
    problem?: 'unreadable' | 'unrecognised';
}

const asBytes = (input: string | ArrayBuffer | Uint8Array): Uint8Array | null => {
    if (typeof input === 'string') return null;
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    return null;
};

/** The same ceiling the decompressor enforces. Beyond it, refuse before JSON.parse. */
const MAX_JSON_CHARS = 128 * 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Identify an export.
 *
 * Accepts the text of a file, or its bytes. A binary input that does not carry the
 * Featherline magic is decoded as UTF-8 and tried as JSON, so a `.json` file read as
 * bytes still works.
 */
export function detectForeignFormat(input: string | ArrayBuffer | Uint8Array): ForeignDetection {
    const bytes = asBytes(input);

    if (bytes && isFeatherlineBackup(bytes)) {
        // Featherline binary backup (v2/v3 HRTBKP1 or v4 FLNBKUP) is always encrypted.
        return { source: 'featherline', bytes, encrypted: true, hasIter: false };
    }

    // Refuse an oversized input before decoding or parsing it. A real backup is far
    // below this; anything above is either a mistake or a deliberate memory spike.
    if (bytes && bytes.byteLength > MAX_JSON_CHARS) {
        return { source: null, encrypted: false, hasIter: false, problem: 'unreadable' };
    }

    const text = bytes ? new TextDecoder().decode(bytes) : input as string;
    if (text.length > MAX_JSON_CHARS) {
        return { source: null, encrypted: false, hasIter: false, problem: 'unreadable' };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { source: null, encrypted: false, hasIter: false, problem: 'unreadable' };
    }

    // 1. Our own file, told apart by the identifier we now write. This is the only
    //    unambiguous path; everything below is a fallback for files that predate it.
    if (isObject(parsed) && parsed.format === 'kira-hrt') {
        return { source: 'kira', parsed, encrypted: false, hasIter: false };
    }

    // 1a. Oyama's explicit CompleteBackupBundle format (used by Settings export
    //     and the closed hosted-site "download all data" page).
    if (isObject(parsed) && parsed.format === 'oyama-hrt-complete-backup') {
        return { source: 'oyama', parsed, encrypted: false, hasIter: false };
    }

    // 1b. Featherline's unencrypted "Export as JSON" (`PlainExport.kt`), or a
    //     decrypted Featherline snapshot passed into preview: carries
    //     `medicationLogs`/`bloodTestPanels` and either `app.packageName === "com.mkx.hrttracker"`
    //     or a numeric `snapshotVersion` with no foreign `app.packageName`.
    if (
        isObject(parsed)
        && (Array.isArray(parsed.medicationLogs) || Array.isArray(parsed.bloodTestPanels))
        && (
            (isObject(parsed.app) && parsed.app.packageName === 'com.mkx.hrttracker')
            || (typeof parsed.snapshotVersion === 'number' && !(isObject(parsed.app) && typeof parsed.app.packageName === 'string'))
        )
    ) {
        return { source: 'featherline', parsed, encrypted: false, hasIter: false };
    }

    // 2. Transmtf always writes `gelProducts` (even as []), and nothing else does.
    //    Checking it before `encrypted` means a *plaintext* Transmtf file is caught
    //    here; an encrypted one is caught by the envelope branch just below and
    //    identified by its missing `iter`.
    if (isObject(parsed) && 'gelProducts' in parsed && parsed.encrypted !== true) {
        return { source: 'transmtf', parsed, encrypted: false, hasIter: false };
    }

    // 3. A password envelope. The plaintext source is unknowable until it is opened,
    //    so record only what the envelope itself tells us; the caller re-detects the
    //    decrypted text. `iter` present means our/Oyama's envelope; absent means
    //    Transmtf's (whose `decryptData` still reads, at its 100000 default).
    if (isObject(parsed) && parsed.encrypted === true && typeof parsed.data === 'string') {
        const hasIter = typeof parsed.iter === 'number' && Number.isFinite(parsed.iter);
        return { source: null, parsed, encrypted: true, hasIter };
    }

    // 4. Oyama's multi-mode shape. `mode`/`modes`/`doseTemplates` are its markers.
    //    Our own pre-`format` exports land here too, which is fine — both pass through.
    if (isObject(parsed) && ('modes' in parsed || 'mode' in parsed || 'doseTemplates' in parsed)) {
        return { source: 'oyama', parsed, encrypted: false, hasIter: false };
    }

    // 5. A bare array is our v1 "events only" export.
    if (Array.isArray(parsed)) {
        return { source: 'kira', parsed, encrypted: false, hasIter: false };
    }

    // 6. A flat object carrying at least one collection. A plaintext Transmtf file
    //    without `gelProducts` would land here — and its flat shape is a subset of
    //    ours, so passing it through is correct anyway.
    if (isObject(parsed) && ('events' in parsed || 'labResults' in parsed || 'weight' in parsed)) {
        return { source: 'kira', parsed, encrypted: false, hasIter: false };
    }

    // 7. Anything else that parsed as an object is handed back untouched, with no
    //    `problem`: the caller's own paths still need to see it. Our compression
    //    envelope (`{ c: "..." }`) arrives here, and the pre-existing import flow is
    //    what decompresses it — flagging it as unrecognised would break that. An
    //    object nobody recognises ends in the same `import_error` it does today.
    if (isObject(parsed)) {
        return { source: null, parsed, encrypted: false, hasIter: false };
    }

    // A JSON scalar (a bare string/number/null) is not a tracker export at all.
    return { source: null, parsed, encrypted: false, hasIter: false, problem: 'unrecognised' };
}

/** What a conversion had to drop, so the user can be told rather than surprised. */
export interface Skipped {
    /** Kept for callers of older builds; custom gel products are now imported. */
    gelProducts?: number;
    doses?: number;
    labs?: number;
    reasons?: string[];
}

export interface ConvertResult {
    /** The payload to hand to `processImportedData`. */
    payload: unknown;
    /**
     * The custom gel catalogue from a Transmtf export, to merge into the account's
     * own (`importGelProducts`). Kept out of `payload` so the record merge never
     * has to know about it.
     */
    gelProducts?: unknown[];
    /** True when conversion actually transformed a foreign format or alias. */
    normalized?: boolean;
    skipped: Skipped;
}

/** Kira's supported Ester codes (mirrored as plain strings to keep this module decoupled from logic.ts). */
const SUPPORTED_ESTERS = new Set<string>([
    'E2', 'EB', 'EV', 'EC', 'EN', 'EU',
    'CPA', 'SPIRO', 'BICAL',
    'T', 'TC', 'TE', 'TU',
    'P4', 'MPA', 'NET', 'RALOX', 'FIN', 'DUT', 'GNRH',
    'ANA', 'LET', 'EXE',
]);

/** Known Oyama/Transmtf aliases that map cleanly onto Kira's Ester enum. */
const ESTER_ALIASES: Record<string, string> = {
    BICA: 'BICAL',
    bica: 'BICAL',
    RLX: 'RALOX',
    rlx: 'RALOX',
    LEUP: 'GNRH',
    leup: 'GNRH',
    TRIP: 'GNRH',
    trip: 'GNRH',
};

/** Kira's supported Route codes (mirrored as plain strings to keep this module decoupled from logic.ts). */
const SUPPORTED_ROUTES = new Set<string>([
    'sublingual', 'injection', 'patchApply', 'patchRemove', 'gel', 'oral', 'nasal', 'pellet',
]);

/** Known Oyama route aliases that map cleanly onto Kira's Route enum. */
const ROUTE_ALIASES: Record<string, string> = {
    sc: 'injection',
};

function normalizeOyamaRecordList(
    rows: unknown,
    skippedDoses: { count: number; reasons: string[] },
): { rows: unknown; changed: boolean } {
    if (!Array.isArray(rows)) return { rows, changed: false };
    let changed = false;
    const out: unknown[] = [];
    for (const item of rows) {
        if (!isObject(item)) { out.push(item); continue; }
        let route = item.route;
        let ester = item.ester;
        let mutated = false;

        if (typeof route === 'string' && Object.hasOwn(ROUTE_ALIASES, route)) {
            route = ROUTE_ALIASES[route];
            mutated = true;
        }
        // An explicit foreign route that Kira does not model or record (e.g.
        // Oyama's `nasal` or `pellet`) must be skipped with a visible reason
        // rather than silently dropped later by the sanitizer.
        if (typeof route === 'string' && route !== '' && !SUPPORTED_ROUTES.has(route)) {
            changed = true;
            skippedDoses.count++;
            const r = `unsupported route "${route}"`;
            if (!skippedDoses.reasons.includes(r)) skippedDoses.reasons.push(r);
            continue;
        }
        if (typeof ester === 'string' && Object.hasOwn(ESTER_ALIASES, ester)) {
            ester = ESTER_ALIASES[ester];
            mutated = true;
        }
        // An explicit foreign drug code that Kira does not model or record (e.g.
        // Oyama's ANA, LET, EXE, CUSTOM) must be skipped rather than coerced into
        // E2 (which would turn an aromatase inhibitor into oral estradiol) or
        // rejecting the whole backup.
        if (typeof ester === 'string' && ester !== '' && !SUPPORTED_ESTERS.has(ester)) {
            changed = true;
            skippedDoses.count++;
            const r = `unsupported substance "${ester}"`;
            if (!skippedDoses.reasons.includes(r)) skippedDoses.reasons.push(r);
            continue;
        }

        if (mutated) {
            changed = true;
            out.push({ ...item, route, ester });
        } else {
            out.push(item);
        }
    }
    return { rows: changed ? out : rows, changed };
}

function normalizeOyamaPayload(parsed: Record<string, unknown>): ConvertResult {
    const skippedDoses = { count: 0, reasons: [] as string[] };
    let anyChanged = false;

    const normBlock = (block: unknown): unknown => {
        if (!isObject(block)) return block;
        const ev = normalizeOyamaRecordList(block.events, skippedDoses);
        const tpl = normalizeOyamaRecordList(block.doseTemplates, skippedDoses);
        const qd = normalizeOyamaRecordList(block.quickDoses, skippedDoses);
        if (!ev.changed && !tpl.changed && !qd.changed) return block;
        anyChanged = true;
        return {
            ...block,
            ...(ev.changed ? { events: ev.rows } : {}),
            ...(tpl.changed ? { doseTemplates: tpl.rows } : {}),
            ...(qd.changed ? { quickDoses: qd.rows } : {}),
        };
    };

    const modesObj = isObject(parsed.modes) ? parsed.modes : null;
    let nextModes: unknown = parsed.modes;
    if (modesObj) {
        const tf = normBlock(modesObj.transfem);
        const tm = normBlock(modesObj.transmasc);
        if (tf !== modesObj.transfem || tm !== modesObj.transmasc) {
            nextModes = { ...modesObj, transfem: tf, transmasc: tm };
        }
    }
    // Multi-mode backups mirror active-mode arrays at the root; normalize them
    // without double-counting into the user-facing `skippedDoses` tally.
    const rootSkipped = modesObj ? { count: 0, reasons: [] as string[] } : skippedDoses;
    const topEv = normalizeOyamaRecordList(parsed.events, rootSkipped);
    const topTpl = normalizeOyamaRecordList(parsed.doseTemplates, rootSkipped);
    const topQd = normalizeOyamaRecordList(parsed.quickDoses, rootSkipped);
    if (topEv.changed || topTpl.changed || topQd.changed) anyChanged = true;

    if (!anyChanged) return { payload: parsed, normalized: false, skipped: {} };

    return {
        payload: {
            ...parsed,
            ...(nextModes !== parsed.modes ? { modes: nextModes } : {}),
            ...(topEv.changed ? { events: topEv.rows } : {}),
            ...(topTpl.changed ? { doseTemplates: topTpl.rows } : {}),
            ...(topQd.changed ? { quickDoses: topQd.rows } : {}),
        },
        normalized: true,
        skipped: skippedDoses.count > 0
            ? { doses: skippedDoses.count, reasons: skippedDoses.reasons }
            : {},
    };
}

/**
 * Convert a recognised, already-decrypted export into this app's payload shape.
 *
 * - `featherline` (plaintext "Export as JSON"): mapped via `mapFeatherlineSnapshot`.
 * - `transmtf`: splits out its custom `gelProducts[]` catalogue beside the payload.
 * - `oyama`: passes through untouched when already Kira-compatible, and normalizes
 *   Oyama aliases (`BICA` → `BICAL`, `RLX` → `RALOX`, `LEUP`/`TRIP` → `GNRH`,
 *   `sc` → `injection`) while cleanly skipping unsupported adjunct codes.
 */
export function convertForeignPayload(parsed: unknown, source: ForeignSource): ConvertResult {
    if (source === 'featherline' && isObject(parsed)) {
        const mapped = mapFeatherlineSnapshot(parsed);
        return {
            payload: {
                events: mapped.events,
                labResults: mapped.labResults,
                ...(mapped.weight !== undefined ? { weight: mapped.weight } : {}),
            },
            normalized: true,
            skipped: mapped.skipped.doses > 0 || mapped.skipped.labs > 0
                ? { doses: mapped.skipped.doses, labs: mapped.skipped.labs, reasons: mapped.skipped.reasons }
                : {},
        };
    }

    if (source === 'transmtf' && isObject(parsed)) {
        const { gelProducts, ...rest } = parsed;
        const norm = normalizeOyamaPayload(rest);
        // The catalogue is no longer dropped: it is handed back beside the payload,
        // for the caller to merge into the account's own (`importGelProducts`). The
        // records keep their `gelProductId`, so keeping the products is what makes
        // those ids resolve to the right kinetics instead of to Oestrogel.
        return {
            payload: norm.payload,
            normalized: true,
            ...(Array.isArray(gelProducts) && gelProducts.length > 0 ? { gelProducts } : {}),
            skipped: norm.skipped,
        };
    }

    if (source === 'oyama' && isObject(parsed)) {
        return normalizeOyamaPayload(parsed);
    }

    // Flat / Kira payloads: still normalize known foreign aliases (sc/BICA/RLX/LEUP/TRIP)
    // so overwrite-mode cloud restores never write raw unnormalized alias strings.
    if (isObject(parsed)) {
        return normalizeOyamaPayload(parsed);
    }
    if (Array.isArray(parsed)) {
        const skippedDoses = { count: 0, reasons: [] as string[] };
        const res = normalizeOyamaRecordList(parsed, skippedDoses);
        if (!res.changed) return { payload: parsed, normalized: false, skipped: {} };
        return {
            payload: res.rows,
            normalized: true,
            skipped: skippedDoses.count > 0 ? { doses: skippedDoses.count, reasons: skippedDoses.reasons } : {},
        };
    }

    return { payload: parsed, normalized: false, skipped: {} };
}
