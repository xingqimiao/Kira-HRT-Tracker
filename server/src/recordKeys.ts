import type { RecordCategory } from './records.ts';

export type Mode = 'transfem' | 'transmasc';
export const MODES: readonly Mode[] = ['transfem', 'transmasc'];

/**
 * The record kinds this layer writes, and how each is addressed and filed.
 *
 * The three fields differ on purpose and none is derivable from the others:
 *
 *   - `prefix` is the app's address for the record. It is what a caller sees as
 *     `record_id`, and it is not always the kind's name — a dose template is
 *     `tpl:` because that is what `payloadToRecords` in the app writes.
 *   - `category` is the store's coarse plaintext column. A template is `setting`,
 *     not `dose`: it is not a clinical event, and filing it as one would put every
 *     saved template on the timeline and in the "doses" count.
 *   - `deletionKind` is the tombstone map the app records a removal in, which is
 *     again the app's naming (`doseTemplates`, not `templates`).
 */
export const KIND_SPEC = {
    dose:     { prefix: 'dose',    category: 'dose',    deletionKind: 'events' },
    lab:      { prefix: 'lab',     category: 'lab',     deletionKind: 'labResults' },
    journal:  { prefix: 'journal', category: 'journal', deletionKind: 'journal' },
    template: { prefix: 'tpl',     category: 'setting', deletionKind: 'doseTemplates' },
    quick:    { prefix: 'quick',   category: 'setting', deletionKind: 'quickDoses' },
} as const satisfies Record<string, { prefix: string; category: RecordCategory; deletionKind: string }>;

export type RecordKind = keyof typeof KIND_SPEC;

const specs = Object.values(KIND_SPEC);

export function specForPrefix(prefix: string) {
    return specs.find(spec => spec.prefix === prefix);
}

export function tombstonePrefix(kind: string) {
    return specs.find(spec => spec.deletionKind === kind)?.prefix;
}

/**
 * The record id for one app-level record.
 *
 * The mode is part of the address because a dose belongs to one of the two records
 * the app keeps, and the same app-level id may legitimately exist in both.
 */
export function recordKey(kind: RecordKind, mode: Mode, id: string): string {
    return `${KIND_SPEC[kind].prefix}:${mode}:${id}`;
}

/** The mode inside a structured record id, or null for one this version did not mint. */
export function modeOfKey(key: string): Mode | null {
    const mode = key.split(':')[1] as Mode;
    return MODES.includes(mode) ? mode : null;
}

/** The app-level id inside a structured record id, unchanged for a bare id. */
export function innerIdOfKey(key: string): string {
    const parts = key.split(':');
    return parts.length >= 3 ? parts.slice(2).join(':') : key;
}
