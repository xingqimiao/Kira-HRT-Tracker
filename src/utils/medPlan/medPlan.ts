import { type TimeContext } from '../../../shared/timezone.ts';
import {
    initializePlanAnchor,
    sanitizeIgnoredDue,
    sanitizeMedPlans,
    type MedPlan,
    type MedPlanState,
} from '../../../shared/medPlan.ts';
import { get as secureGet, set as secureSet, remove as secureRemove } from '../security/secureStore.ts';
import { syncTimestamp } from '../syncClock.ts';

export * from '../../../shared/medPlan.ts';

/**
 * Browser storage & change-event adapter for medication plans.
 *
 * Pure scheduling, sanitization and matching rules live in `shared/medPlan.ts`
 * so the server can import them without pulling in browser storage or DOM APIs.
 */

let storageOwner = 'local';

/** Point the plan's storage at an account ('local' when signed out). */
export function setMedPlanOwner(owner: string): void {
    storageOwner = owner || 'local';
}

/** The current account's key, in the namespace shape `useAppData` uses. */
export const MED_PLAN_KEY = 'hrt-med-plan';
export const medPlanKey = (): string =>
    storageOwner === 'local' ? MED_PLAN_KEY : `hrt-u${storageOwner}-med-plan`;

export const medPlanAtKey = (): string => `${medPlanKey()}-at`;
export const medPlanClearedAtKey = (): string => `${medPlanKey()}-cleared-at`;

export function readMedPlans(): MedPlan[] {
    try { return sanitizeMedPlans(JSON.parse(secureGet(medPlanKey()) ?? '[]')); } catch { return []; }
}

export function medPlanUpdatedAt(): number {
    try { return Number(secureGet(medPlanAtKey())) || 0; } catch { return 0; }
}

export function medPlanClearedAt(): number {
    try { return Number(secureGet(medPlanClearedAtKey())) || 0; } catch { return 0; }
}

export function readMedPlanState(): MedPlanState {
    return { plans: readMedPlans(), updatedAt: medPlanUpdatedAt(), clearedAt: medPlanClearedAt() };
}

export const MED_PLAN_CHANGED_EVENT = 'hrt-med-plan-changed';

export function writeMedPlans(plans: MedPlan[], at: number = syncTimestamp(), clearedAt: number = 0): void {
    const next = sanitizeMedPlans(plans);
    const serialized = JSON.stringify(next);
    const cleared = next.length > 0 ? 0 : (clearedAt > 0 ? clearedAt : 0);
    let current: string | null = null;
    try { current = JSON.stringify(readMedPlans()); } catch { /* storage unavailable */ }
    if (current === serialized && cleared === medPlanClearedAt()) return;

    try {
        secureSet(medPlanKey(), serialized);
        if (at > 0) secureSet(medPlanAtKey(), String(at));
        if (cleared > 0) secureSet(medPlanClearedAtKey(), String(cleared));
        else secureRemove(medPlanClearedAtKey());
    } catch { /* private mode: the plan stays in memory for this session */ }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(MED_PLAN_CHANGED_EVENT));
}

export function ignorePlanOccurrences(planId: string, dueMs: number[]): void {
    if (dueMs.length === 0) return;
    let changed = false;
    const next = readMedPlans().map(plan => {
        if (plan.id !== planId) return plan;
        const merged = sanitizeIgnoredDue([...(plan.ignoredDue ?? []), ...dueMs]);
        if (merged && merged.join() === (plan.ignoredDue ?? []).join()) return plan;
        changed = true;
        return { ...plan, ignoredDue: merged };
    });
    if (changed) writeMedPlans(next);
}

export function restorePlanOccurrences(planId: string, dueMs: number[]): void {
    if (dueMs.length === 0) return;
    const drop = new Set(dueMs);
    let changed = false;
    const next = readMedPlans().map(plan => {
        if (plan.id !== planId || !plan.ignoredDue?.length) return plan;
        const kept = plan.ignoredDue.filter(ms => !drop.has(ms));
        changed = true;
        return { ...plan, ignoredDue: kept.length > 0 ? kept : undefined };
    });
    if (changed) writeMedPlans(next);
}

export function resetMedPlanStorage(): void {
    try {
        secureRemove(medPlanKey());
        secureRemove(medPlanAtKey());
        secureRemove(medPlanClearedAtKey());
    } catch { /* storage unavailable: nothing was kept locally */ }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(MED_PLAN_CHANGED_EVENT));
}

export function migrateLocalPlanAnchors(context: TimeContext): void {
    const state = readMedPlanState();
    const plans = state.plans.map(plan => initializePlanAnchor(plan, context, state.updatedAt));
    if (plans.some((plan, index) => plan !== state.plans[index])) writeMedPlans(plans, Math.max(state.updatedAt + 1, context.nowUtcMs));
}
