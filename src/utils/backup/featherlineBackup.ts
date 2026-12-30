/**
 * Read a Featherline backup file.
 *
 * Featherline is the one source whose export is not JSON: a 65-byte binary header
 * followed by AES-256-GCM ciphertext over `gzip(json)`, the whole header fed in as
 * additional authenticated data. Its format is documented in the project's own
 * `docs/backup-format.md`, and this module is written against that document plus
 * its `BackupCrypto.kt` / `BackupSnapshot.kt` sources.
 *
 * ── Why Argon2 is loaded lazily ──────────────────────────────────────────────
 *
 * The envelope's key derivation is Argon2id, which WebCrypto does not provide. The
 * only way to read the file is therefore a WASM/JS Argon2. That dependency is
 * pulled in with a dynamic `import()` at the moment a Featherline file is actually
 * opened, so a user who never imports one never downloads it — the same rule the
 * app already follows for the OCR engine and the PK engine (see `src/engine/registry.ts`).
 *
 * ── What this module deliberately does NOT do ────────────────────────────────
 *
 * It does not import `logic.ts`, and it emits plain string `route`/`ester` values
 * rather than those enums. The existing `sanitizeImported*` helpers in `useAppData`
 * validate and coerce every record anyway, so emitting plain data keeps this module
 * free of the app's runtime graph — which is what lets `scripts/check-foreign-import.mjs`
 * exercise it headlessly, with a real encrypt/decrypt round trip.
 */

import { decompressGzipBytes, decompressGzipText } from './boundedDecompression.ts';

/** A record shaped for `sanitizeImportedEvents`, before that helper sees it. */
interface RawDose {
    id: string;
    timeH: number;
    route: string;
    ester: string;
    doseMG: number;
    extras?: Record<string, number>;
}

/** A record shaped for `sanitizeImportedLabResults`. */
interface RawLab {
    id: string;
    timeH: number;
    concValue: number;
    unit: string;
    monitoringOnly?: boolean;
    prolactin?: number;
    prolactinUln?: number;
    alt?: number;
    altUln?: number;
    ast?: number;
    potassium?: number;
    lh?: number;
    fsh?: number;
}

export interface FeatherlineImport {
    events: RawDose[];
    labResults: RawLab[];
    /** kg, when the profile carried one. */
    weight?: number;
    /** Rows dropped, and why — surfaced to the user rather than silently lost. */
    skipped: {
        doses: number;
        labs: number;
        /** One human-readable reason per distinct cause, not one per row. */
        reasons: string[];
    };
}

/** Thrown for a file this module recognises but cannot read. */
export class FeatherlineError extends Error {}

// ── The envelope ─────────────────────────────────────────────────────────────

const MAGIC_V3 = 'HRTBKP1';
const MAGIC_V4 = 'FLNBKUP';
const HEADER_FIXED_V2 = 28;
const HEADER_FIXED_V3 = 37;
const HEADER_FIXED_V4_PREFIX = 53; // 7 magic + 1 ver + 1 kdf + 1 cipher + 1 comp + 8 len + 16 argon2(0) + 1 saltLen(0) + 1 nonceLen(12) + 12 nonce + 4 keyringLen
const KDF_NONE = 0;
const KDF_ARGON2_ID = 2;
const CIPHER_AES_256_GCM = 1;
const COMPRESSION_NONE = 0;
const COMPRESSION_GZIP = 1;
const AES_KEY_LENGTH_BYTES = 32;
/** Bounds mirrored from BackupCrypto.kt, so a hostile header cannot OOM the tab. */
const MAX_TIME_COST = 10;
const MAX_MEMORY_KIB = 256 * 1024;
const MAX_PARALLELISM = 4;
const MAX_KEYRING_BYTES = 64 * 1024;
/** A decompression-bomb ceiling, the same one the writer enforces. */
const MAX_JSON_BYTES = 128 * 1024 * 1024;

const utf8 = new TextDecoder();

function hasMagic(bytes: Uint8Array, magic: string): boolean {
    if (bytes.length < magic.length) return false;
    for (let i = 0; i < magic.length; i++) {
        if (bytes[i] !== magic.charCodeAt(i)) return false;
    }
    return true;
}

/** True when these bytes begin with Featherline's v2/v3 (`HRTBKP1`) or v4 (`FLNBKUP`) magic. */
export function isFeatherlineBackup(bytes: Uint8Array): boolean {
    return hasMagic(bytes, MAGIC_V3) || hasMagic(bytes, MAGIC_V4);
}

type Container =
    | {
        version: 2 | 3;
        /** The full header — also the AES-GCM additional authenticated data. */
        header: Uint8Array;
        salt: Uint8Array;
        nonce: Uint8Array;
        ciphertext: Uint8Array;
        compression: number;
        argon2: { iterations: number; memoryKib: number; parallelism: number; hashLength: number };
    }
    | {
        version: 4;
        /** Full header including keyring bytes — used as AES-GCM AAD. */
        header: Uint8Array;
        nonce: Uint8Array;
        keyringJson: string;
        ciphertext: Uint8Array;
        compression: number;
    };

function readContainer(bytes: Uint8Array): Container {
    if (!isFeatherlineBackup(bytes)) throw new FeatherlineError('not a Featherline backup');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    let at = MAGIC_V3.length; // Both HRTBKP1 and FLNBKUP are 7 ASCII bytes.
    const version = bytes[at++];
    const kdf = bytes[at++];
    const cipher = bytes[at++];

    if (cipher !== CIPHER_AES_256_GCM) throw new FeatherlineError(`unsupported cipher ${cipher}`);

    // v4 keyring container (FLNBKUP / HRTBKP1 with version === 4, kdf === 0)
    if (version === 4) {
        if (kdf !== KDF_NONE) throw new FeatherlineError(`unsupported KDF ${kdf}`);
        const compression = bytes[at++];
        if (bytes.length <= HEADER_FIXED_V4_PREFIX) throw new FeatherlineError('truncated v4 container');
        const hi = view.getUint32(at); at += 4;
        const lo = view.getUint32(at); at += 4;
        const uncompressedLength = hi * 0x1_0000_0000 + lo;
        if (uncompressedLength > MAX_JSON_BYTES) throw new FeatherlineError('declared payload too large');
        at += 16; // 4 zeroed argon2 int32 fields
        const saltLength = bytes[at++];
        const nonceLength = bytes[at++];
        if (saltLength !== 0 || nonceLength < 1) throw new FeatherlineError('invalid v4 salt or nonce length');
        if (bytes.length <= at + nonceLength + 4) throw new FeatherlineError('truncated v4 header');
        const nonce = bytes.subarray(at, at + nonceLength); at += nonceLength;
        const keyringLength = view.getInt32(at); at += 4;
        if (keyringLength <= 0 || keyringLength > MAX_KEYRING_BYTES) {
            throw new FeatherlineError('invalid or missing v4 keyring');
        }
        const headerLength = at + keyringLength;
        if (bytes.length <= headerLength) throw new FeatherlineError('truncated v4 container');
        const keyringJson = utf8.decode(bytes.subarray(at, headerLength));
        return {
            version: 4,
            header: bytes.subarray(0, headerLength),
            nonce,
            keyringJson,
            ciphertext: bytes.subarray(headerLength),
            compression,
        };
    }

    if (kdf !== KDF_ARGON2_ID) throw new FeatherlineError(`unsupported KDF ${kdf}`);

    // v2 predates the compression byte and the uncompressed-length field; its
    // payload is stored uncompressed. Featherline still reads it, so we do too.
    let compression = COMPRESSION_NONE;
    let uncompressedLength: number | null = null;
    if (version === 3) {
        compression = bytes[at++];
    } else if (version !== 2) {
        throw new FeatherlineError(`unsupported container version ${version}`);
    }

    const fixed = version === 3 ? HEADER_FIXED_V3 : HEADER_FIXED_V2;
    if (bytes.length <= fixed) throw new FeatherlineError('truncated container');

    if (version === 3) {
        // int64 big-endian. Read as two 32-bit halves: BigInt-free and safe here
        // because the writer caps the value far below 2^53.
        const hi = view.getUint32(at); at += 4;
        const lo = view.getUint32(at); at += 4;
        uncompressedLength = hi * 0x1_0000_0000 + lo;
        if (uncompressedLength > MAX_JSON_BYTES) throw new FeatherlineError('declared payload too large');
    }

    const iterations = view.getInt32(at); at += 4;
    const memoryKib = view.getInt32(at); at += 4;
    const parallelism = view.getInt32(at); at += 4;
    const hashLength = view.getInt32(at); at += 4;

    // Reject a hostile or corrupt KDF profile before spending memory on it —
    // Argon2 runs before the AES-GCM tag is checked, so an unbounded cost in an
    // unauthenticated header would otherwise hang the tab.
    if (iterations < 1 || iterations > MAX_TIME_COST) throw new FeatherlineError('unsupported Argon2 time cost');
    if (memoryKib < 1 || memoryKib > MAX_MEMORY_KIB) throw new FeatherlineError('unsupported Argon2 memory cost');
    if (parallelism < 1 || parallelism > MAX_PARALLELISM) throw new FeatherlineError('unsupported Argon2 parallelism');
    if (hashLength !== AES_KEY_LENGTH_BYTES) throw new FeatherlineError('unsupported Argon2 hash length');

    const saltLength = bytes[at++];
    const nonceLength = bytes[at++];
    if (saltLength < 1 || nonceLength < 1) throw new FeatherlineError('invalid salt or nonce length');

    const headerLength = fixed + saltLength + nonceLength;
    if (bytes.length <= headerLength) throw new FeatherlineError('truncated container');

    const salt = bytes.subarray(at, at + saltLength); at += saltLength;
    const nonce = bytes.subarray(at, at + nonceLength); at += nonceLength;

    return {
        version: version as 2 | 3,
        header: bytes.subarray(0, headerLength),
        salt,
        nonce,
        ciphertext: bytes.subarray(headerLength),
        compression,
        argon2: { iterations, memoryKib, parallelism, hashLength },
    };
}

function base64ToUint8(b64: string): Uint8Array {
    const bin = atob(b64.trim());
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

async function decryptV2V3Raw(container: Extract<Container, { version: 2 | 3 }>, password: string): Promise<Uint8Array> {
    const { argon2id } = await import('hash-wasm');
    const keyBytes = await argon2id({
        password,
        salt: container.salt,
        parallelism: container.argon2.parallelism,
        iterations: container.argon2.iterations,
        memorySize: container.argon2.memoryKib,
        hashLength: container.argon2.hashLength,
        outputType: 'binary',
    });

    const key = await crypto.subtle.importKey(
        'raw', keyBytes as BufferSource, { name: 'AES-GCM' }, false, ['decrypt'],
    );

    let raw: ArrayBuffer;
    try {
        raw = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: container.nonce as BufferSource, additionalData: container.header as BufferSource },
            key,
            container.ciphertext as BufferSource,
        );
    } catch {
        throw new FeatherlineError('wrong password or damaged file');
    }

    if (container.compression === COMPRESSION_NONE) {
        if (raw.byteLength > MAX_JSON_BYTES) throw new FeatherlineError('payload too large');
        return new Uint8Array(raw);
    }
    if (container.compression !== COMPRESSION_GZIP) throw new FeatherlineError('unsupported compression');
    return decompressGzipBytes(new Uint8Array(raw), MAX_JSON_BYTES);
}

/**
 * Decrypt a Featherline backup (v2/v3 password envelope or v4 keyring envelope
 * via recovery key) to its snapshot JSON.
 *
 * `hash-wasm` is imported here and nowhere else, so its weight is paid only when a
 * Featherline file is actually opened.
 */
export async function decryptFeatherline(bytes: Uint8Array, password: string): Promise<string> {
    const container = readContainer(bytes);

    if (container.version === 4) {
        let keyring: any;
        try {
            keyring = JSON.parse(container.keyringJson);
        } catch {
            throw new FeatherlineError('malformed v4 keyring');
        }
        const slots = Array.isArray(keyring?.slots) ? keyring.slots : [];
        const recoverySlots = slots.filter((s: any) =>
            s && typeof s === 'object' && s.type === 'recovery' && typeof s.wrapped === 'string');
        if (recoverySlots.length === 0) throw new FeatherlineError('v4 backup has no recovery slot');
        if (recoverySlots.length > 8) throw new FeatherlineError('v4 backup has too many recovery slots');
        let mkBytes: Uint8Array | null = null;
        let lastErr: unknown = null;
        for (const slot of recoverySlots) {
            try {
                const wrappedBytes = base64ToUint8(slot.wrapped);
                const wrappedContainer = readContainer(wrappedBytes);
                if (wrappedContainer.version === 4) throw new FeatherlineError('nested v4 recovery slot');
                const unwrapped = await decryptV2V3Raw(wrappedContainer, password);
                if (unwrapped.byteLength !== AES_KEY_LENGTH_BYTES) {
                    throw new FeatherlineError('invalid unwrapped master key length');
                }
                mkBytes = unwrapped;
                break;
            } catch (e) {
                lastErr = e;
            }
        }
        if (!mkBytes) {
            throw lastErr instanceof FeatherlineError
                ? lastErr
                : new FeatherlineError('wrong recovery key or damaged file');
        }
        const key = await crypto.subtle.importKey(
            'raw', mkBytes as BufferSource, { name: 'AES-GCM' }, false, ['decrypt'],
        );
        let compressed: ArrayBuffer;
        try {
            compressed = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: container.nonce as BufferSource, additionalData: container.header as BufferSource },
                key,
                container.ciphertext as BufferSource,
            );
        } catch {
            throw new FeatherlineError('wrong recovery key or damaged file');
        }
        if (container.compression === COMPRESSION_NONE) {
            if (compressed.byteLength > MAX_JSON_BYTES) throw new FeatherlineError('payload too large');
            return utf8.decode(compressed);
        }
        if (container.compression !== COMPRESSION_GZIP) throw new FeatherlineError('unsupported compression');
        return decompressGzipText(new Uint8Array(compressed), MAX_JSON_BYTES);
    }

    const rawBytes = await decryptV2V3Raw(container, password);
    return utf8.decode(rawBytes);
}

// ── Snapshot → this app's records ────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Featherline's 8-digit app identity, so we refuse another app's backup. */
const FEATHERLINE_PACKAGE = 'com.mkx.hrttracker';

/**
 * Featherline's `applicationType` (and the shapes a migration left behind) → our
 * `Route` value, or null when we have no equivalent.
 */
function routeFor(value: unknown): string | null {
    const token = String(value ?? '').toLowerCase().replace(/[^a-z]/g, '');
    switch (token) {
        case 'injection': case 'inject': case 'injected': case 'importedinjection':
        case 'subcutaneous': case 'intramuscular':
            return 'injection';
        case 'oral': case 'pill': case 'importedpill': case 'tablet': case 'capsule':
            return 'oral';
        case 'sublingual': case 'sl':
            return 'sublingual';
        case 'gel': case 'importedgel': case 'topical':
            return 'gel';
        case 'patchon': case 'patchapply': case 'patch': case 'transdermal':
            return 'patchApply';
        case 'patchoff': case 'patchremove':
            return 'patchRemove';
        default:
            return null;
    }
}

/**
 * A substance name — from a catalog key (`ESTRADIOL_VALERATE`), a custom name, or
 * an imported identity key's compound segment — to one of our `Ester` values.
 *
 * One table covers all three because all three arrive as text. The longest names
 * are tested first so `ESTRADIOL` cannot win over `ESTRADIOL_VALERATE`.
 */
const LONG_ESTER_TABLE: ReadonlyArray<[string, string]> = [
    ['estradiolvalerate', 'EV'], ['estradiolbenzoate', 'EB'],
    ['estradiolcypionate', 'EC'], ['estradiolenanthate', 'EN'],
    ['estradiolundecylate', 'EU'], ['estradiolundecanoate', 'EU'],
    ['estradiol', 'E2'],
    ['cyproteroneacetate', 'CPA'], ['cyproterone', 'CPA'], ['cpa', 'CPA'],
    ['spironolactone', 'SPIRO'], ['spiro', 'SPIRO'],
    ['bicalutamide', 'BICAL'], ['bica', 'BICAL'],
    ['testosteronecypionate', 'TC'], ['testosteroneenanthate', 'TE'],
    ['testosteroneundecanoate', 'TU'], ['testosterone', 'T'],
    ['medroxyprogesteroneacetate', 'MPA'], ['medroxyprogesterone', 'MPA'], ['mpa', 'MPA'],
    ['progesterone', 'P4'],
    ['norethisterone', 'NET'], ['norethindrone', 'NET'],
    ['raloxifene', 'RALOX'],
    ['finasteride', 'FIN'], ['dutasteride', 'DUT'],
    ['leuprolide', 'GNRH'], ['leuprorelin', 'GNRH'], ['triptorelin', 'GNRH'], ['goserelin', 'GNRH'], ['gnrh', 'GNRH'],
];

/** Short 2–3 letter ester codes only trusted in structured catalog/identity keys, never free-text names. */
const KEY_ONLY_ESTER_TABLE: ReadonlyArray<[string, string]> = [
    ['ev', 'EV'], ['eb', 'EB'], ['ec', 'EC'], ['en', 'EN'], ['eu', 'EU'],
    ['p4', 'P4'], ['rlx', 'RALOX'],
];

function matchEsterText(raw: string, allowShortCodes: boolean): string | 'reject' | null {
    const lower = raw.toLowerCase();
    const compact = lower.replace(/[^a-z0-9]/g, '');
    // Synthetic ethinyl estradiol is NOT bioidentical E2; reject explicitly so
    // splitting "Ethinyl Estradiol" cannot fall through to the "estradiol" token.
    if (compact.includes('ethinylestradiol') || compact.includes('ethinyl')) return 'reject';
    const tokens = new Set<string>();
    if (compact) tokens.add(compact);
    const words = lower.split(/[^a-z0-9]+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
        tokens.add(words[i]);
        if (i + 1 < words.length) tokens.add(words[i] + words[i + 1]);
    }
    for (const [needle, ester] of LONG_ESTER_TABLE) {
        if (tokens.has(needle)) return ester;
    }
    if (allowShortCodes) {
        for (const [needle, ester] of KEY_ONLY_ESTER_TABLE) {
            if (tokens.has(needle)) return ester;
        }
    }
    return null;
}

/**
 * Resolve substance in strict authority order: structured `medicationKey` and
 * `identityKey` first (where short codes like `EV`/`EN` are safe), then free-text
 * `customMedicationName` (full names only, so "(EU)" or "en" cannot misclassify),
 * and `log.category` last.
 */
function esterFor(
    medicationKey: unknown,
    customMedicationName: unknown,
    identityKey: unknown,
    category: unknown,
): string | null {
    const ordered: ReadonlyArray<[unknown, boolean]> = [
        [medicationKey, true],
        [identityKey, true],
        [customMedicationName, false],
        [category, true],
    ];
    for (const [cand, allowShort] of ordered) {
        if (typeof cand !== 'string' || !cand) continue;
        const hit = matchEsterText(cand, allowShort);
        if (hit === 'reject') return null;
        if (hit !== null) return hit;
    }
    return null;
}

/**
 * Trim the float-reconstruction noise a Featherline dose arrives with.
 *
 * Their dose is *reconstructed* rather than stored — a strength divided by a ratio,
 * or a fraction times a strength — so a 12.5 mg tablet comes through as
 * 12.499934062706513. Passing that on puts a meaningless run of digits in the user's
 * timeline, and it is the kind of "wrong" that makes them doubt the whole import.
 *
 * Three significant figures is what recovers the number they typed. Checked against
 * a real export: 12.499934 -> 12.5, 8.25063 -> 8.25, 6.249967 -> 6.25, 10.000253 ->
 * 10, while a genuinely precise 0.935 survives untouched. (Featherline does the same
 * thing on its side, at six significant figures, for the same reason.)
 */
function roundDose(mg: number): number {
    return Number(mg.toPrecision(3));
}

/**
 * The dose in mg of the substance, from the log's instruction and the medicine's
 * per-shape strength.
 *
 * `equivalentE2Mg` is deliberately NOT used: it is the estradiol equivalent the PK
 * engine consumes, and our `doseMG` means the mass actually taken (a 2 mg valerate
 * tablet is `doseMG: 2`, not `1.53`). See docs/hrt-import-export-protocol.md §7.
 * For a gel the two happen to be equal — the applied estradiol *is* the PK input —
 * which is why a real gel export shows the same number in both fields, and why
 * reading `strengthMgPerVial` here is not the coincidence it looks like.
 */
function gelSiteFor(area: unknown): number | null {
    if (typeof area !== 'string' || !area) return null;
    const token = area.toLowerCase().replace(/[^a-z]/g, '');
    if (!token || token === 'none' || token === 'unspecified' || token === 'other') return null;
    if (token.includes('scrot')) return 2;
    if (token.includes('thigh') || token.includes('leg')) return 1;
    if (token.includes('abdom') || token.includes('belly') || token.includes('stomach')) return 3;
    if (token.includes('arm') || token.includes('shoulder') || token.includes('forearm')) return 0;
    return null;
}

function doseMgFor(log: Record<string, any>, medicine: Record<string, any> | undefined): number | null {
    const count = num(log.count) ?? 1;
    const delta = num(log.doseAmountDelta) ?? 0;
    const n = num(log.tabletFractionNumerator);
    const d = num(log.tabletFractionDenominator);
    const fraction = n !== null && d !== null && d !== 0 ? n / d : 1;

    if (medicine) {
        const prep = String(medicine.preparationType ?? '').toLowerCase();
        // A pill or capsule dose is its per-unit strength times the fraction taken.
        if ((prep.includes('pill') || prep.includes('capsule')) && num(medicine.strengthMgPerTablet) !== null) {
            return roundDose((medicine.strengthMgPerTablet as number) * fraction * count);
        }
        if (prep.includes('patch') && num(medicine.patchTotalMg) !== null) {
            return roundDose((medicine.patchTotalMg as number) * count);
        }
        // Gel container / sachet: concentrationPercent (%) × 10 mg/g × grams.
        // Only treat `log.doseWeightGrams` as an explicit weight when > 0, so a
        // zero-defaulted numeric column on a GEL_SACHET falls through to sachetWeightGrams.
        const concPct = num(medicine.concentrationPercent);
        if (concPct !== null && concPct > 0) {
            const grams = num(log.doseWeightGrams);
            if (grams !== null && grams > 0) {
                const effGrams = grams + delta;
                return effGrams > 0 ? roundDose(concPct * 10 * effGrams * count) : null;
            }
            const sachetGrams = num(medicine.sachetWeightGrams);
            if (sachetGrams !== null && sachetGrams > 0) {
                const effGrams = sachetGrams + delta;
                return effGrams > 0 ? roundDose(concPct * 10 * effGrams * count) : null;
            }
        }
        // Multi-use injection vial: concentrationMgPerMl × (doseVolumeMl + delta).
        const concMl = num(medicine.concentrationMgPerMl);
        const volMl = num(log.doseVolumeMl);
        if (concMl !== null && concMl > 0 && volMl !== null && volMl > 0) {
            const effVol = volMl + delta;
            return effVol > 0 ? roundDose(concMl * effVol * count) : null;
        }
        // Single-use vial, imported injection, or imported gel (applied mg stored in strengthMgPerVial).
        const vialMg = num(medicine.strengthMgPerVial);
        if (vialMg !== null && vialMg > 0) {
            const effMg = vialMg + delta;
            return effMg > 0 ? roundDose(effMg * count) : null;
        }
    }
    // Last resort: an imported gel row without medicine metadata.
    const grams = num(log.doseWeightGrams);
    if (grams !== null && grams > 0) {
        const effGrams = grams + delta;
        return effGrams > 0 ? roundDose(effGrams * count) : null;
    }
    return null;
}

/** Featherline unit tokens (`pg_ml`, `pmol_l`) → ours (`pg/ml`, `pmol/l`). */
function unitFor(value: unknown): string | null {
    const token = String(value ?? '').toLowerCase().replace(/[^a-z]/g, '');
    switch (token) {
        case 'pgml': return 'pg/ml';
        case 'pmoll': return 'pmol/l';
        case 'ngdl': return 'ng/dl';
        case 'nmoll': return 'nmol/l';
        default: return null;
    }
}

/** Which of our lab fields a built-in analyte key fills, if any. */
function analyteFor(key: unknown): 'e2' | 't' | 'prolactin' | 'alt' | 'ast' | 'potassium' | 'lh' | 'fsh' | null {
    const token = String(key ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    switch (token) {
        case 'e2': case 'estradiol': return 'e2';
        case 't': case 'testosterone': return 't';
        case 'prl': case 'prolactin': return 'prolactin';
        case 'alt': return 'alt';
        case 'ast': return 'ast';
        case 'k': case 'potassium': return 'potassium';
        case 'lh': return 'lh';
        case 'fsh': return 'fsh';
        default: return null;
    }
}

/**
 * Map a decrypted or plaintext Featherline snapshot onto this app's records.
 *
 * Accepts either the raw JSON string (from `decryptFeatherline`) or an already-
 * parsed snapshot object (from Featherline's unencrypted "Export as JSON").
 */
export function mapFeatherlineSnapshot(input: string | Record<string, unknown>): FeatherlineImport {
    let snap: Record<string, any>;
    if (typeof input === 'string') {
        try {
            snap = JSON.parse(input);
        } catch {
            throw new FeatherlineError('snapshot is not valid JSON');
        }
    } else {
        snap = input as Record<string, any>;
    }
    if (!isObj(snap)) throw new FeatherlineError('snapshot is not an object');

    const app = isObj(snap.app) ? snap.app : null;
    if (app && typeof app.packageName === 'string' && app.packageName !== FEATHERLINE_PACKAGE) {
        // A different app's backup with the same envelope. Refusing is the only
        // honest answer: the snapshot tree is theirs, not ours.
        throw new FeatherlineError(`backup belongs to another app (${app.packageName})`);
    }

    const skipped = { doses: 0, labs: 0, reasons: [] as string[] };
    const reason = (r: string) => { if (!skipped.reasons.includes(r)) skipped.reasons.push(r); };

    // The medicine identity each log points at, for strength and compound lookup.
    const medicines = new Map<string, Record<string, any>>();
    for (const m of arr(snap.medicines)) {
        if (isObj(m) && typeof m.uuid === 'string') medicines.set(m.uuid, m);
    }

    const events: RawDose[] = [];
    for (const log of arr(snap.medicationLogs)) {
        if (!isObj(log)) { skipped.doses++; reason('malformed dose row'); continue; }
        const appliedAt = num(log.appliedAtEpochMillis);
        if (appliedAt === null) { skipped.doses++; reason('dose row without a time'); continue; }

        const medicine = typeof log.medicineUuid === 'string' ? medicines.get(log.medicineUuid) : undefined;
        const route = routeFor(log.applicationType);
        if (route === null) { skipped.doses++; reason(`unsupported route "${log.applicationType}"`); continue; }

        // A patch removal carries no dose of its own; everything else must.
        if (route === 'patchRemove') {
            events.push({
                id: String(log.uuid ?? `fl-${appliedAt}`),
                timeH: appliedAt / 3_600_000,
                route,
                ester: 'E2',
                doseMG: 0,
            });
            continue;
        }

        const ester = esterFor(
            medicine?.medicationKey, medicine?.customMedicationName,
            medicine?.identityKey, log.category,
        );
        if (ester === null) { skipped.doses++; reason('dose with an unrecognised substance'); continue; }

        const extras: Record<string, number> = {};
        const count = num(log.count) ?? 1;

        if (route === 'gel') {
            const site = gelSiteFor(log.gelApplicationArea);
            if (site !== null) extras.gelSite = site;
        }

        if (route === 'patchApply') {
            const rate = num(medicine?.patchReleaseRateMcgPerDay);
            if (rate !== null && rate > 0) {
                extras.releaseRateUGPerDay = roundDose(rate * count);
            }
            // Actual removal timestamp (v8) supersedes scheduled wear duration.
            const removedAt = num(log.patchRemovedAtEpochMillis);
            const wearH = num(log.patchWearHours);
            if (removedAt !== null && removedAt > appliedAt) {
                extras.patchWearH = Number(((removedAt - appliedAt) / 3_600_000).toPrecision(4));
            } else if (wearH !== null && wearH > 0) {
                extras.patchWearH = wearH;
            }
        }

        const rawDose = doseMgFor(log, medicine);
        // Release-rate patches carry their dose in extras.releaseRateUGPerDay with doseMG = 0.
        const isReleaseRatePatch = route === 'patchApply' && (extras.releaseRateUGPerDay ?? 0) > 0;
        if (!isReleaseRatePatch && (rawDose === null || rawDose <= 0)) {
            skipped.doses++;
            reason('dose whose amount could not be derived');
            continue;
        }

        events.push({
            id: String(log.uuid ?? `fl-${appliedAt}`),
            timeH: appliedAt / 3_600_000,
            route,
            ester,
            doseMG: isReleaseRatePatch ? 0 : (rawDose as number),
            ...(Object.keys(extras).length > 0 ? { extras } : {}),
        });
    }

    // One panel becomes one lab record per hormone reading: our model carries
    // one hormone + monitoring values on a row, so a panel with both E2 and T
    // emits one primary row (carrying the monitoring values) plus a companion
    // row at the exact same timestamp rather than silently dropping T.
    const labResults: RawLab[] = [];
    for (const panel of arr(snap.bloodTestPanels)) {
        if (!isObj(panel)) { skipped.labs++; reason('malformed lab panel'); continue; }
        const collectedAt = num(panel.collectedAtInstantEpochMillis);
        if (collectedAt === null) { skipped.labs++; reason('lab panel without a time'); continue; }

        const hormones: { value: number; unit: string; kind: 'e2' | 't' }[] = [];
        const monitoring: Partial<Record<'prolactin' | 'alt' | 'ast' | 'potassium' | 'lh' | 'fsh', number>> = {};

        for (const result of arr(panel.results)) {
            if (!isObj(result)) continue;
            const kind = analyteFor(result.builtinAnalyteKey);
            const value = num(result.value);
            if (kind === null || value === null) continue;

            if (kind === 'e2' || kind === 't') {
                const unit = unitFor(result.unitSnapshot);
                if (unit === null) continue;
                // Keep at most one reading per hormone kind per panel.
                if (!hormones.some(h => h.kind === kind)) {
                    hormones.push({ value, unit, kind });
                }
            } else {
                monitoring[kind] = value;
            }
        }

        if (hormones.length === 0 && Object.keys(monitoring).length === 0) {
            skipped.labs++;
            reason('lab panel with no reading we carry');
            continue;
        }

        const baseId = String(panel.uuid ?? `fl-lab-${collectedAt}`);
        if (hormones.length === 0) {
            labResults.push({
                id: baseId,
                timeH: collectedAt / 3_600_000,
                concValue: 0,
                unit: 'pg/ml',
                monitoringOnly: true,
                ...monitoring,
            });
        } else {
            hormones.forEach((h, idx) => {
                labResults.push({
                    id: idx === 0 ? baseId : `${baseId}-${h.kind}`,
                    timeH: collectedAt / 3_600_000,
                    concValue: h.value,
                    unit: h.unit,
                    analyte: h.kind === 'e2' ? 'E2' : 'T',
                    ...(idx === 0 ? monitoring : {}),
                } as RawLab);
            });
        }
    }

    const profile = isObj(snap.userProfile) ? snap.userProfile : null;
    const weight = profile ? num(profile.weightKg) : null;

    return {
        events,
        labResults,
        ...(weight !== null && weight > 0 ? { weight } : {}),
        skipped,
    };
}
