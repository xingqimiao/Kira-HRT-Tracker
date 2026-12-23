/**
 * Medication-plan notifications, both transports.
 *
 * Native (APK): the tauri notification plugin schedules one repeating system
 * notification per due time — it survives reboot and recomputes in the local
 * timezone, which is what a med reminder needs.
 *
 * Web (browser): no background scheduler exists, so a 60-second check while the
 * app is open fires a browser Notification when a due time passes without a
 * matching dose. Honest scope: it covers the app being open, not the phone in
 * your pocket — that is what the APK is for.
 *
 * The dose source is registered by the app at startup (the events live in the
 * app's data layer, not here), so this module never reaches into React state.
 */
import { Ester, Route } from '../../../logic';
import type { DoseEvent, HRTMode } from '../../../logic';
import {
    cancel,
    createChannel,
    Importance,
    isPermissionGranted,
    requestPermission,
    removeChannel,
    Schedule,
    sendNotification,
    Visibility,
} from '@choochmeque/tauri-plugin-notifications-api';
import { isNativeApp } from '../native/platform';
import { applyNotifFallbacks, notifFallbacks, type NotifFallbacks } from './notifLocale';
import { readMedPlans, writeMedPlans, medPlanUpdatedAt, medPlanClearedAt, sanitizeMedPlans, nextPlanOccurrences, matchesPlan, planStatuses, planScheduleRevision, plansForMode, localDateKey, isSavedTemplate, type MedPlan, type PlanStatus, type PlanTime } from './medPlan';
import { get, set } from '../security/secureStore';
import { occurrenceKey, readLedger, serializeLedger, pruneLedger } from './medPlanNotifyLedger';
import { deviceTimeContext } from '../../../shared/timezone';

// --- Migration: the old name+time reminders become plans ---------------------

const MIGRATED_KEY = 'hrt-med-plan-migrated';
const PLAN_METADATA_MIGRATED_KEY = 'hrt-med-plan-metadata-migrated';
const OWNED_NOTIFICATION_IDS_KEY = 'hrt-med-plan-notification-ids';
/**
 * The user's own "stop reminding me", as distinct from the permission.
 *
 * A browser permission cannot be revoked from a page, and on Android the app
 * cannot turn its own channel off. Without this flag the only "off" the UI could
 * offer was "you already granted it", which is not a control. Set by the plan
 * screen's switch; cleared when reminders are enabled again.
 */
const NOTIFY_OFF_KEY = 'hrt-med-plan-notify-off';
const NATIVE_QUEUE_SIZE = 5;
/**
 * The reminder notification channel, and the one it replaced.
 *
 * Android freezes a channel's settings the moment it is created — every later
 * createChannel with the same id is ignored — so "no vibration" could never reach
 * a device that already holds the vibrating channel. The quiet settings ship as a
 * new id and the old one is deleted once per process (a no-op when it does not
 * exist); the reschedule pass in the same run re-issues every scheduled ring on
 * the new channel, so nothing is stranded on the deleted one. The FCM service
 * (HrtMessagingService.kt) must keep using the same id and settings.
 */
const MED_CHANNEL_ID = 'hrt-med-v2';
const LEGACY_MED_CHANNEL_ID = 'hrt-med';
let legacyChannelDeleted = false;

function currentMode(): HRTMode {
    return get('hrt-mode') === 'transmasc' ? 'transmasc' : 'transfem';
}

// --- Notification language ------------------------------------------------------
//
// Both transports that draw outside React (a scheduled native ring, an FCM nudge the
// OS hands to the native service or the worker) need the app's own language, which is
// a device setting this module cannot read on its own. App binds the translator and
// pushes the resolved fallbacks to the remote transports whenever the language changes
// or the packs finish loading — see `setPlanNotificationLanguage`.
let notifTranslate: (key: string) => string = (key) => key;
let notifFallback: NotifFallbacks = { title: 'Medication reminder', body: '', hidden: 'You have a reminder' };

/**
 * The per-plan label map the background transports use, built from the plans this
 * account actually holds. Recomputed on language change and on every reschedule, so
 * an edit reaches the next push without a reload.
 */
export function planNotificationLabels(): Record<string, { title: string; body: string; revision: string }> {
    const out: Record<string, { title: string; body: string; revision: string }> = {};
    const doses = doseSource?.() ?? [];
    const now = Date.now();
    for (const plan of plansForMode(readMedPlans(), currentMode())) {
        if (plan.enabled) out[plan.id] = { title: reminderTitle(plan), body: reminderBody(plan), revision: planScheduleRevision(plan, doses, now) };
    }
    return out;
}

/** Push the language fallbacks *and* the plan labels to both remote transports. */
function pushNotifFallbacks(): void {
    applyNotifFallbacks({ ...notifFallback, plans: planNotificationLabels() });
}

/** The app's translator, bound once from App. */
export function setPlanNotificationLanguage(t: (key: string) => string): void {
    notifTranslate = t;
    notifFallback = notifFallbacks(t);
    pushNotifFallbacks();
}

/** The title a reminder shows: the user's alias, else the localized drug name. */
function reminderTitle(plan: { alias?: string; ester: string }): string {
    return plan.alias || notifTranslate(`ester.${plan.ester}`) || String(plan.ester);
}

/** The body: the plan's own dose string, else the localized generic line. */
function reminderBody(plan: { dose?: string }): string {
    return plan.dose || notifFallback.body;
}

/** Old reminders carry a free-text name and no compound; the migration defaults
 *  the compound to estradiol (the dominant reminder target) and keeps the name as
 *  the alias, so nothing fires twice and nothing disappears. Editable in the UI. */
export function migrateOldRemindersToPlans(): void {
    try {
        let plans = readMedPlans();
        if (get(PLAN_METADATA_MIGRATED_KEY) !== '1') {
            const migrated = plans.filter(plan => plan.route !== Route.patchRemove).map(plan => ({
                ...plan,
                hrtMode: plan.hrtMode ?? currentMode(),
                anchorDate: plan.mode === 'days' ? plan.anchorDate ?? localDateKey(new Date()) : plan.anchorDate,
            }));
            // Enrichment is not an edit, and this used to be the destructive part of
            // the bug: writing the list back unconditionally restamped it with "now",
            // so on a device that held no plan it produced "[] @ now" — an empty plan
            // claiming to be the newest, which the merge accepted and pushed to every
            // device, erasing the real one everywhere. Only write when the migration
            // actually changed something, and keep the plan's own stamp: this adds
            // metadata to a local copy, it is not a new decision about the plan.
            if (plans.length > 0 && JSON.stringify(migrated) !== JSON.stringify(plans)) {
                writeMedPlans(migrated, medPlanUpdatedAt() || 1, medPlanClearedAt());
            }
            plans = migrated;
            set(PLAN_METADATA_MIGRATED_KEY, '1');
        }
        if (get(MIGRATED_KEY) === '1') return;
        const old = sanitizeOldReminders(JSON.parse(get('hrt-med-reminders') ?? '[]'));
        const existingIds = new Set(plans.map(plan => plan.id));
        const additions: MedPlan[] = old.filter(reminder => !existingIds.has(reminder.id)).map(reminder => ({
            id: reminder.id,
            ester: Ester.E2,
            hrtMode: currentMode(),
            alias: reminder.name,
            dose: '',
            mode: 'times',
            doseTimes: [],
            firstHour: reminder.hour,
            firstMinute: reminder.minute,
            enabled: reminder.enabled,
        }));
        if (additions.length) writeMedPlans([...plans, ...additions]);
        set(MIGRATED_KEY, '1');
    } catch {
        // Leave migration markers unset so transient storage errors can retry.
    }
}

function sanitizeOldReminders(value: unknown): { id: string; name: string; hour: number; minute: number; enabled: boolean }[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap(item => {
        if (!item || typeof item !== 'object') return [];
        const r = item as { id?: unknown; name?: unknown; hour?: unknown; minute?: unknown; enabled?: unknown };
        if (typeof r.id !== 'string' || typeof r.name !== 'string') return [];
        const hour = Number(r.hour), minute = Number(r.minute);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return [];
        return [{ id: r.id, name: r.name, hour, minute, enabled: r.enabled !== false }];
    });
}

// --- Native: only this module's scheduled notifications are replaced ------------

function stableIntId(id: string): number {
    let hash = 2166136261;
    for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
    return (hash >>> 0) & 0x7fffffff;
}

/**
 * Defer Android Tauri mobile-plugin IPC until after `window.load` + a short tick.
 *
 * On Tauri 2 Android, invoking `run_mobile_plugin` (such as `createChannel`) while
 * `RustWebViewClient.onPageFinished -> Rust.onPageLoaded` is still running on the
 * Android main thread can AB-BA deadlock on Tauri's internal WebviewManager mutex
 * (IPC thread holds the lock waiting on the main thread; main thread waits on the
 * lock inside `onPageLoaded`), causing a 5s startup ANR.
 */
let nativePageLoadedPromise: Promise<void> | null = null;
function waitForNativePageLoaded(): Promise<void> {
    if (typeof window === 'undefined' || !isNativeApp()) return Promise.resolve();
    if (!nativePageLoadedPromise) {
        const settle = () => new Promise<void>(resolve => window.setTimeout(resolve, 150));
        nativePageLoadedPromise = document.readyState === 'complete'
            ? settle()
            : new Promise<void>(resolve => {
                window.addEventListener('load', () => { void settle().then(resolve); }, { once: true });
            });
    }
    return nativePageLoadedPromise;
}

/** Serialises the reschedules so two of them can never interleave. */
let rescheduleChain: Promise<boolean> = Promise.resolve(false);

export async function reschedulePlanNotifications(request = false): Promise<boolean> {
    if (!isNativeApp()) return false;
    // Single flight. This runs on launch, on every visibility/focus change and
    // after every plan save; two overlapping runs each cancelled only the ids
    // they had read, then both scheduled — the "one reminder rang twice" bug.
    // Chaining them means the second run sees what the first actually wrote.
    const run = rescheduleChain.catch(() => false).then(() => rescheduleOnce(request));
    rescheduleChain = run.catch(() => false);
    return run;
}

async function rescheduleOnce(request: boolean): Promise<boolean> {
    await waitForNativePageLoaded();
    // The plans can have changed since the last push (add, edit, delete, account
    // switch); the background transports need the current labels before a nudge
    // can arrive.
    pushNotifFallbacks();
    let granted = await isPermissionGranted();
    if (!granted && request) granted = (await requestPermission()) === 'granted';
    // Private: the tray entry is complete once the device is unlocked, but the
    // lock screen shows only the public version (app lock plan §10).
    if (!legacyChannelDeleted) {
        legacyChannelDeleted = true;
        await removeChannel(LEGACY_MED_CHANNEL_ID).catch(() => undefined);
    }
    await createChannel({ id: MED_CHANNEL_ID, name: 'HRT medication', importance: Importance.Default, vibration: false, visibility: Visibility.Private });

    // Cancel every id this module has ever issued, not just the ones the plugin
    // still reports as pending. `pending()` can drop an id it has already
    // handed to the OS scheduler, and an id that is not in the list was
    // previously left uncancelled — so it rang alongside the freshly scheduled
    // one. Cancelling a dead id is a no-op, so the full list is the safe read.
    const storedIds = (() => {
        try { return JSON.parse(get(OWNED_NOTIFICATION_IDS_KEY) ?? '[]') as number[]; } catch { return []; }
    })();
    const ownedIds = storedIds.filter((id): id is number => Number.isInteger(id));
    if (ownedIds.length) {
        try { await cancel(ownedIds); } catch { return false; }
    }
    const bridge = (globalThis as { HrtTimeZone?: { generation(): string; replaceQueue(zone: string, generation: string, queue: string): boolean } }).HrtTimeZone;
    if (ownedIds.length && bridge) set(OWNED_NOTIFICATION_IDS_KEY, '[]');
    const generation = bridge?.generation() ?? '';
    const context = deviceTimeContext();
    const doses = doseSource?.() ?? [];
    const slotsByDrug = new Map<string, { key: string; identity: string; planId: string; dueAt: number; zone: string }>();
    const plans = granted && get(NOTIFY_OFF_KEY) !== '1' ? plansForMode(readMedPlans(), currentMode()) : [];
    for (const plan of plans) {
        if (!plan.enabled || plan.route === Route.patchRemove) continue;
        const zone = plan.mode === 'hours' || plan.nextOverrideUtcMs != null ? '' : context.deviceTimezone;
        const revision = planScheduleRevision(plan, doses, context.nowUtcMs);
        for (const dueAt of nextPlanOccurrences(plan, context, NATIVE_QUEUE_SIZE, doses)) {
            const key = plan.id + ':' + dueAt;
            const identity = JSON.stringify([key, zone, revision]);
            const drugSlot = drugKeyOf(plan) + ':' + dueAt;
            if (!slotsByDrug.has(drugSlot)) slotsByDrug.set(drugSlot, { key, identity, planId: plan.id, dueAt, zone });
        }
    }
    if (bridge) {
        bridge.replaceQueue(context.deviceTimezone, generation, JSON.stringify([...slotsByDrug.values()]));
        return granted;
    }
    const nextIds: number[] = [];
    for (const slot of slotsByDrug.values()) {
        const plan = plans.find(item => item.id === slot.planId)!;
        const id = stableIntId(slot.key);
        nextIds.push(id);
        await sendNotification({ id, title: reminderTitle(plan), body: reminderBody(plan),
            channelId: MED_CHANNEL_ID, schedule: Schedule.at(new Date(slot.dueAt), false, true) });
    }
    set(OWNED_NOTIFICATION_IDS_KEY, JSON.stringify(nextIds));
    return granted;
}
/**
 * The identity a reminder is deduplicated by: compound + route.
 *
 * Deliberately not the plan id. One person taking estradiol orally at 21:00
 * should get one reminder at 21:00, whether they wrote that down as one plan or
 * two — and the reminder text is the same either way.
 */
function drugKeyOf(plan: { ester: string; route?: string }): string {
    return `${plan.ester}|${plan.route ?? '*'}`;
}

// --- Web: a 60-second check while the app is open ------------------------------

let webTimerStarted = false;
let webTimer: ReturnType<typeof setInterval> | null = null;
let doseSource: (() => DoseEvent[]) | null = null;
/** What this browser has already shown. Persisted, so a reload does not re-fire a
 *  reminder that already appeared. Keyed by plan id + due instant (see the ledger). */
const WEB_LEDGER_KEY = 'hrt-med-plan-notified-v1';

export function registerDoseSource(getter: () => DoseEvent[]): void {
    doseSource = getter;
}

export function isWebPlanNotificationPermission(): boolean {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

export async function requestWebPlanNotificationPermission(): Promise<boolean> {
    if (typeof Notification === 'undefined') return false;
    if (Notification.permission === 'granted') return true;
    const res = await Notification.requestPermission();
    return res === 'granted';
}

/**
 * Whether this transport can post medication reminders, and how to ask for it.
 *
 * Native (APK) uses the system notification permission; the web uses the browser's.
 * Both are surfaced through one pair so the settings UI does not branch: the APK
 * shows "enable notifications", the browser shows "enable browser notifications",
 * and each grants the permission its own transport needs.
 */
export async function isPlanNotificationGranted(): Promise<boolean> {
    if (!isNativeApp()) return isWebPlanNotificationPermission();
    await waitForNativePageLoaded();
    try { return await isPermissionGranted(); } catch { return false; }
}

export async function requestPlanNotificationPermission(): Promise<boolean> {
    if (!isNativeApp()) return requestWebPlanNotificationPermission();
    await waitForNativePageLoaded();
    try {
        if (await isPermissionGranted()) return true;
        return (await requestPermission()) === 'granted';
    } catch { return false; }
}

/**
 * Open the APK's system notification settings.
 *
 * When notifications are off in Android settings, the runtime dialog never appears
 * again, so `requestPlanNotificationPermission` returns denied instantly and an
 * in-app "enable" button reads as dead. This sends the user to the one screen that
 * can turn it back on; on return the settings UI re-reads the permission. No-op off
 * the native app.
 */
export function openNativeNotificationSettings(): void {
    if (!isNativeApp()) return;
    const bridge = (window as unknown as { HrtNotif?: { openSettings?: () => void } }).HrtNotif;
    try { bridge?.openSettings?.(); } catch { /* best effort — the plugin path may still work */ }
}

/**
 * Whether Android grants this app exact alarms ("Alarms & reminders").
 *
 * Android 14 denies the special access by default for apps targeting 33+, and the
 * notifications plugin then schedules inexact alarms that Doze can delay by minutes
 * to hours — the ring still comes, just not at the dose time. Native only; null
 * off the APK or on an older bridge, so callers can treat "web" and "unknown"
 * alike and never nag on a transport that has no gate.
 */
export function canScheduleExactAlarms(): boolean | null {
    if (!isNativeApp()) return null;
    const bridge = (window as unknown as { HrtNotif?: { canScheduleExactAlarms?: () => boolean } }).HrtNotif;
    try { return bridge?.canScheduleExactAlarms?.() ?? null; } catch { return null; }
}

/**
 * Open Android's exact-alarm request flow: the system dialog on 14+, the "Alarms &
 * reminders" page on 12/13. On return the app's focus handler reschedules, which
 * then schedules exactly. No-op off the native app.
 */
export function openNativeExactAlarmSettings(): void {
    if (!isNativeApp()) return;
    const bridge = (window as unknown as { HrtNotif?: { openExactAlarmSettings?: () => void } }).HrtNotif;
    try { bridge?.openExactAlarmSettings?.(); } catch { /* best effort — the fallback page may still work */ }
}

/** Whether the one-shot auto-prompt already asked, so a denial is never repeated. */
const EXACT_ALARM_PROMPTED_KEY = 'hrt-exact-alarm-prompted';

/**
 * Ask for the exact-alarm special access when reminders are on without it.
 *
 * Two callers: the enable flow (the user just turned reminders on and is looking
 * at the screen) and the app's launch — which exists for the users who enabled
 * reminders before this gate existed and silently run on inexact alarms. `onceOnly`
 * is the launch shape: it fires at most once per device, because re-asking every
 * open after a denial reads as nagging — the settings row stays as the manual path.
 * All the gates (native, actually denied, reminders on, a plan exists) are checked
 * here so callers stay one line.
 */
export async function maybePromptExactAlarms(opts: { onceOnly?: boolean } = {}): Promise<void> {
    if (!isNativeApp()) return;
    if (canScheduleExactAlarms() !== false) return;
    try {
        if (arePlanNotificationsMuted()) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        if (!(await isPlanNotificationGranted())) return;
        if (plansForMode(readMedPlans(), currentMode()).length === 0) return;
        if (opts.onceOnly && get(EXACT_ALARM_PROMPTED_KEY) === '1') return;
    } catch {
        return;
    }
    try { set(EXACT_ALARM_PROMPTED_KEY, '1'); } catch { /* a lost flag only risks one extra future ask */ }
    openNativeExactAlarmSettings();
}

/** Start the web check. The permission must already be granted (asked in settings). */
export function startPlanWebNotifications(): void {
    if (webTimerStarted || isNativeApp()) return;
    if (get(NOTIFY_OFF_KEY) === '1') return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    webTimerStarted = true;
    webTimer = setInterval(() => {
        try {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
            if (get(NOTIFY_OFF_KEY) === '1') return;
            const plans = plansForMode(readMedPlans(), currentMode());
            if (plans.length === 0) return;
            const nowMs = Date.now();
            const context = deviceTimeContext(nowMs);
            // Prune on every tick, and persist the pruned set when it shrank, so
            // expired occurrences do not linger in storage.
            const stored = readLedger(get(WEB_LEDGER_KEY));
            const ledger = pruneLedger(stored, nowMs);
            if (ledger.length !== stored.length) set(WEB_LEDGER_KEY, serializeLedger(ledger));
            const seen = new Set(ledger);
            // `seen` also swallows the second of two plans that describe the same
            // drug at the same instant: the key is the drug, not the plan, so one
            // due time is one notification however many plans point at it.
            const fired = new Set<string>();
            for (const st of planStatuses(plans, doseSource?.() ?? [], context)) {
                for (const missed of st.missed) {
                    const key = occurrenceKey(drugKeyOf(st.plan), missed);
                    if (seen.has(key) || fired.has(key)) continue;
                    fired.add(key);
                    seen.add(key);
                    // Persist before dispatch: at-most-once beats a duplicate ring on
                    // every reload, so a failed post must not leave the key unrecorded.
                    set(WEB_LEDGER_KEY, serializeLedger([...seen]));
                    // Generic text only: a browser notification has no private/redacted
                    // variant, so whatever is posted here ends up on the lock screen of
                    // a device the user walks away from. The alias and dose stay inside
                    // the app — which is open in front of the user whenever this tick
                    // fires, and whose own UI already names the missed dose. The APK
                    // keeps the specific text through its Private channel instead.
                    try {
                        new Notification(notifFallback.title, { body: notifFallback.hidden, tag: key });
                    } catch {
                        // Some browsers require the SW constructor; a silent skip is
                        // better than a crash inside a timer.
                    }
                }
            }
        } catch {
            // A bad tick must never kill the interval.
        }
    }, 60_000);
}

/**
 * Stop the web check, and keep it stopped across reloads.
 *
 * The browser permission itself cannot be withdrawn by the page, so "off" is
 * this flag: the interval is cleared and `startPlanWebNotifications` — which App
 * calls on every launch — refuses to arm it again.
 */
export function stopPlanWebNotifications(): void {
    if (webTimer !== null) {
        clearInterval(webTimer);
        webTimer = null;
    }
    webTimerStarted = false;
    set(NOTIFY_OFF_KEY, '1');
}

/** Turn reminders back on for this device, clearing the opt-out. */
export function resumePlanNotifications(): void {
    set(NOTIFY_OFF_KEY, '0');
    startPlanWebNotifications();
}

/** Whether the user has switched reminders off on this device. */
export function arePlanNotificationsMuted(): boolean {
    return get(NOTIFY_OFF_KEY) === '1';
}

// --- Re-export so callers need only this module --------------------------------

export { readMedPlans, writeMedPlans, sanitizeMedPlans, matchesPlan, planStatuses, isSavedTemplate };
export type { MedPlan, PlanStatus, PlanTime };
