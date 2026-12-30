import { DoseEvent, Ester, Route } from '../../../logic';
import { get as secureGet, set as secureSet, remove as secureRemove, LOCAL_OWNER_KEY } from '../../utils/security/secureStore';

/** Namespace used while signed out. Its keys are the original, un-prefixed ones. */
export const LOCAL_OWNER = 'local';

export const nsFor = (owner: string, suffix: string) =>
    owner === LOCAL_OWNER ? `hrt-${suffix}` : `hrt-u${owner}-${suffix}`;

export const modeKeyFor = (owner: string, mode: 'transfem' | 'transmasc', suffix: string) =>
    nsFor(owner, mode === 'transmasc' ? `masc-${suffix}` : suffix);

export const MODE_SUFFIXES = ['events', 'lab-results', 'dose-templates', 'quick-doses', 'journal', 'deletions'] as const;
export const SHARED_SUFFIXES = [
    'weight', 'pk-params', 'cal-method', 'cal-history-mode', 'cal-route-isolation', 'aa-chart', 'hrt-start',
    'recheck-intervals', 'ocr-model-tier', 'pk-engine',
    'weight-at', 'pk-params-at',
    'med-plan', 'med-plan-at', 'med-plan-cleared-at',
    'hrt-milestone',
    'recheck-dismissed',
    'last-known-timezone',
    'analyte-backfill',
] as const;

/**
 * First sign-in on this device adopts whatever was recorded while signed out.
 *
 * Only genuine anonymous local data (`hrt-local-owner` absent) or data
 * preserved from the *same* account (`hrt-local-owner === owner`) may be
 * adopted. Data preserved when a different account signed out is never adopted,
 * preventing cross-account medical record leakage and cloud contamination.
 */
export function adoptSignedOutData(owner: string): void {
    if (owner === LOCAL_OWNER) return;
    const localOwner = secureGet(LOCAL_OWNER_KEY);
    if (localOwner && localOwner !== owner) return;

    const moves: [string, string][] = [];
    for (const m of ['transfem', 'transmasc'] as const) {
        for (const s of MODE_SUFFIXES) {
            moves.push([modeKeyFor(LOCAL_OWNER, m, s), modeKeyFor(owner, m, s)]);
        }
    }
    for (const s of SHARED_SUFFIXES) moves.push([nsFor(LOCAL_OWNER, s), nsFor(owner, s)]);

    const ADOPT_IF_EMPTY = ['-hrt-start', '-med-plan', '-med-plan-at', '-med-plan-cleared-at'];
    const hasTargetData = moves.some(([, to]) => secureGet(to) !== null);
    for (const [from, to] of moves) {
        const value = secureGet(from);
        if (value === null) continue;
        const targetValue = secureGet(to);
        const perKey = targetValue === null && ADOPT_IF_EMPTY.some(suffix => to.endsWith(suffix));
        if (!hasTargetData || perKey) {
            secureSet(to, value);
            secureRemove(from);
        }
    }
    if (localOwner === owner) {
        secureRemove(LOCAL_OWNER_KEY);
    }
}

export function loadJSON<T>(key: string, fallback: T): T {
    try {
        const s = secureGet(key);
        return s ? (JSON.parse(s) as T) : fallback;
    } catch { return fallback; }
}

export interface DoseTemplate {
    id: string;
    name: string;
    /** Full capsule label for the M3E template strip (drug/custom + amount). */
    label?: string;
    /** The dose panel's UI drug id, when the template was saved from it. */
    drugId?: string;
    /** Panel mode that owns the template; absent on legacy rows. */
    mode?: 'mtf' | 'ftm';
    route: Route;
    ester: Ester;
    doseMG: number;
    extras: any;
    createdAt: number;
    /** Epoch ms of the last edit — see DoseEvent.updatedAt. */
    updatedAt?: number;
}

export interface QuickDose {
    id: string;
    route: Route;
    ester: Ester;
    value: number;
    createdAt: number;
}

/** One day's worth of dose records, as the history list renders them. */
export interface DoseDayGroup {
    /** Stable "YYYY-MM-DD" identity. For grouping and React keys, never for display. */
    key: string;
    /** What the section heading shows, in the reader's language. */
    label: string;
    events: DoseEvent[];
}
