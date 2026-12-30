/**
 * The record-level half of an import that merges instead of replacing.
 *
 * Import used to replace a mode's arrays with the file's (see `processImportedData`),
 * which is why the old code had to compute tombstones for everything the file dropped.
 * The merge import only ever *adds*, so the only question left is what stamp an added
 * record gets — and that is a data-safety decision, not bookkeeping:
 *
 *   - A record this device still holds is not an addition at all. The import must not
 *     replace it, so a file that is older than the account cannot undo a newer edit.
 *
 *   - An id this device had *deleted* is restamped with the import time. That is what
 *     lets the restored copy postdate the tombstone every device (including the cloud)
 *     still carries; without it the next sync drops the record again and the import
 *     looks like it silently failed.
 *
 *   - Any other id keeps the file's own stamp. This is the case that needs the care:
 *     the device may simply not have pulled that record yet, and the cloud may hold a
 *     newer copy. Stamping it "now" would make the backup win that merge and overwrite
 *     the newer data — a fallback timer is not an edit.
 */
import { syncTimestamp } from '../syncClock.ts';

export function importedAdditions<T extends { id: string }>(
    incoming: readonly T[],
    existing: readonly { id: string }[],
    tombstones: Readonly<Record<string, number>>,
    now: number = syncTimestamp(),
): T[] {
    const ids = new Set(existing.map((record) => record.id));
    const out: T[] = [];
    for (const record of incoming) {
        if (!record || typeof record.id !== 'string' || !record.id || ids.has(record.id)) continue;
        ids.add(record.id);
        out.push(
            Object.hasOwn(tombstones, record.id)
                ? ({ ...record, updatedAt: now } as T)
                : record,
        );
    }
    return out;
}

/**
 * Non-clinical bookkeeping / timezone / plan metadata attached locally or by
 * cloud sync. Importing a backup does not regenerate these fields, so ignoring
 * them prevents clean same-ID records from falsely looking "changed", and
 * spreading `prev` preserves them when a genuine clinical repair runs.
 */
const IGNORED_META_KEYS = new Set([
    'updatedAt',
    'createdAt',
    'timestamp_utc_ms',
    'recorded_tz',
    'medPlanId',
    'loggedAtUtcMs',
]);

/**
 * Normalise a record for content comparison, ignoring sync bookkeeping timestamps
 * and local metadata so a re-import only flags rows whose clinical/meaningful
 * fields actually changed.
 */
function contentFingerprint(record: Record<string, unknown>): string {
    const clean: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
        if (IGNORED_META_KEYS.has(key)) continue;
        const val = record[key];
        if (val === undefined) continue;
        if (key === 'timeH' && typeof val === 'number' && Number.isFinite(val)) {
            clean[key] = Math.round(val * 1000) / 1000;
            continue;
        }
        if (val && typeof val === 'object' && !Array.isArray(val)) {
            const nested: Record<string, unknown> = {};
            for (const nk of Object.keys(val as Record<string, unknown>).sort()) {
                const nv = (val as Record<string, unknown>)[nk];
                if (nv !== undefined) nested[nk] = nv;
            }
            if (Object.keys(nested).length > 0) clean[key] = nested;
        } else {
            clean[key] = val;
        }
    }
    return JSON.stringify(clean);
}

/**
 * Count how many records in `incoming` share an `id` with `existing` AND carry
 * different content (for example, re-importing an Oyama or Featherline backup
 * after an importer bugfix).
 */
export function countRepairableRecords<T extends { id: string }>(
    incoming: readonly T[],
    existing: readonly T[],
): number {
    if (incoming.length === 0 || existing.length === 0) return 0;
    const byId = new Map<string, string>();
    for (const rec of existing) {
        if (rec && typeof rec.id === 'string' && rec.id) {
            byId.set(rec.id, contentFingerprint(rec as unknown as Record<string, unknown>));
        }
    }
    let count = 0;
    const seen = new Set<string>();
    for (const rec of incoming) {
        if (!rec || typeof rec.id !== 'string' || !rec.id || seen.has(rec.id)) continue;
        seen.add(rec.id);
        const prevFp = byId.get(rec.id);
        if (prevFp !== undefined && prevFp !== contentFingerprint(rec as unknown as Record<string, unknown>)) {
            count++;
        }
    }
    return count;
}

/**
 * Update existing records in place for any `id` present in `incoming` whose
 * meaningful fields differ, stamping `updatedAt = now` so cloud sync propagates
 * the repair. Untouched records (including anything added after the first import)
 * stay verbatim.
 */
export function importedRepairs<T extends { id: string }>(
    incoming: readonly T[],
    existing: readonly T[],
    now: number = syncTimestamp(),
): { next: T[]; repaired: number } {
    if (incoming.length === 0 || existing.length === 0) {
        return { next: [...existing], repaired: 0 };
    }
    const incomingById = new Map<string, T>();
    for (const rec of incoming) {
        // First occurrence wins, matching `countRepairableRecords` and `importedAdditions`.
        if (rec && typeof rec.id === 'string' && rec.id && !incomingById.has(rec.id)) {
            incomingById.set(rec.id, rec);
        }
    }
    let repaired = 0;
    const next = existing.map((prev) => {
        const inc = incomingById.get(prev.id);
        if (!inc) return prev;
        const prevObj = prev as unknown as Record<string, unknown>;
        const incObj = inc as unknown as Record<string, unknown>;
        // Never downgrade a previously typed lab ('E2'/'T') back to 'unknown'
        // when the user imports a legacy backup with legacyCompat toggled off.
        const effectiveIncObj: Record<string, unknown> =
            incObj.analyte === 'unknown' && (prevObj.analyte === 'E2' || prevObj.analyte === 'T')
                ? { ...incObj, analyte: prevObj.analyte }
                : incObj;
        const prevFp = contentFingerprint(prevObj);
        const incFp = contentFingerprint(effectiveIncObj);
        if (prevFp === incFp) return prev;
        repaired++;
        // Build from `inc` so omitted optional clinical fields (e.g. `monitoringOnly`,
        // `analyte`, `prolactin`) never leak stale values from `prev`; copy back only
        // allowlisted local metadata keys (and drop `timestamp_utc_ms` if `timeH` moved).
        const merged: Record<string, unknown> = { ...effectiveIncObj, updatedAt: now };
        const timeChanged = typeof prevObj.timeH === 'number'
            && typeof effectiveIncObj.timeH === 'number'
            && Math.abs(prevObj.timeH - effectiveIncObj.timeH) > 1e-4;
        for (const metaKey of IGNORED_META_KEYS) {
            if (metaKey === 'updatedAt' || metaKey === 'createdAt') continue;
            if (metaKey === 'timestamp_utc_ms' && timeChanged) continue;
            if (prevObj[metaKey] !== undefined && merged[metaKey] === undefined) {
                merged[metaKey] = prevObj[metaKey];
            }
        }
        return merged as T;
    });
    return { next, repaired };
}

/**
 * High-confidence signature of records corrupted by older Oyama imports where
 * unsupported/aliased oral drugs (notably BICA 50 mg) silently fell back to
 * `ester: 'E2'`. Clinically, a single oral E2 dose is never >= 20 mg, so this
 * only triggers on genuinely affected accounts.
 */
export function findSuspiciousImportedOralE2<
    T extends { id: string; route: string; ester: string; doseMG: number; timeH: number },
>(events: readonly T[]): T[] {
    return events
        .filter((e) => e.route === 'oral' && e.ester === 'E2' && Number.isFinite(e.doseMG) && e.doseMG >= 20)
        .sort((a, b) => b.timeH - a.timeH);
}
