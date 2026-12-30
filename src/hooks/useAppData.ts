import { useDeviceTimeZone } from './useDeviceTimeZone';
import { syncTimestamp } from '../utils/syncClock';
import { dayKeyToDate, doseDayKeyIn, deviceTimeZone, normalizeDoseDayCutoff, recordInstant, withUtcTime } from '../../shared/timezone';
import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { DoseEvent, Route, Ester, SimulationResult, runSimulation, interpolateConcentration_E2, interpolateConcentration_T, LabResult, computeCalibration, CalibrationMethod, CalibrationHistoryMode, normalizeCalibrationMethod, AntiandrogenChartMode, normalizeAntiandrogenChartMode, isTestosteroneEster, isEstradiolEster, isAntiandrogen, isTestosteroneLab, isEstradiolLab, PKCustomParams, applyPKOverrides, sanitizePKParams, isPlausibleBodyWeightKG,
         RecheckIntervals, normalizeRecheckIntervals,
         OcrModelTier, normalizeOcrModelTier,
         PkEngineId, normalizePkEngine, DEFAULT_PK_ENGINE,
         BODY_WEIGHT_KG_MIN, BODY_WEIGHT_KG_MAX, DOSE_MG_MAX, SPIRO_MG_MAX_PER_DAY,
         EVENT_TIME_H_MIN, EVENT_TIME_H_MAX, ExtraKey } from '../../logic';
import { builtinEngine, chooseEngine, loadVendorEngine, type PkEngine } from '../engine/registry';
import { createDayLabelFormatter, toDayKey } from '../utils/helpers';
import { useTranslation } from '../contexts/LanguageContext';
import { useHRTMode } from '../contexts/HRTModeContext';
import {
    MODE_KEYS, RecordKind, SyncState, Tombstones,
    pruneTombstones, sanitizeTombstones,
} from '../utils/backup/syncMerge';
import { applyAppSettings, appSettingsStamp, readAppSettings, touchAppSettings } from '../utils/appSettings';
import { JournalEntry, sanitizeJournalEntries } from '../utils/bodyJournal';
import { hrtDaysSince, normalizeHrtStartDate } from '../utils/hrtStart';
import { milestoneFor } from '../utils/hrtMilestone';
import { backfillLegacyLabAnalyte, normalizeImportedAnalyte, normalizeImportUnit } from '../utils/backup/labAnalyteImport';
import { countRepairableRecords, importedAdditions, importedRepairs } from '../utils/backup/importMerge';
import { get as secureGet, set as secureSet, remove as secureRemove, flushSecureStore } from '../utils/security/secureStore';
import { clearConsumedPlanOverrides, readMedPlans, readMedPlanState, writeMedPlans, setMedPlanOwner, MED_PLAN_CHANGED_EVENT } from '../utils/medPlan/medPlan';
import {
    LOCAL_OWNER,
    nsFor,
    modeKeyFor,
    adoptSignedOutData,
    loadJSON,
    type DoseTemplate,
    type QuickDose,
    type DoseDayGroup,
} from './appData/storage';
import { usePkSimulation } from './appData/usePkSimulation';

export type { DoseTemplate, QuickDose, DoseDayGroup };

export const useAppData = (
    showDialog: (type: 'alert' | 'confirm', message: string, onConfirm?: () => void) => void,
    /**
     * Storage owner: the signed-in account id, or null while signed out.
     *
     * Storage is keyed by this value, so getting it wrong does not error — it
     * silently reads and writes another account's namespace. Hence an explicit
     * parameter rather than something read from a context inside the hook, so the
     * precedence is visible at the call site.
     */
    ownerOverride?: string | null,
) => {
    const { t, lang } = useTranslation();
    const { mode, isTransmasc } = useHRTMode();

    // Everything below is scoped to (account, mode). `scope` is the composite the
    // reload/persist handshake keys on — see loadedScopeRef.
    const owner = ownerOverride ?? LOCAL_OWNER;
    const scope = `${owner}|${mode}`;
    const keyFor = (m: 'transfem' | 'transmasc', suffix: string) => modeKeyFor(owner, m, suffix);
    const sharedKey = (suffix: string) => nsFor(owner, suffix);

    // The medication plan lives in its own storage key (see medPlan.ts), edited by the
    // plan settings and read directly by Home. Mirroring it into state here is what
    // lets a plan edit become a sync-visible change: `writeMedPlans` dispatches the
    // event, this re-reads, and the value feeds the sync fingerprint — otherwise a plan
    // edit re-rendered nothing that the sync hook depends on and the push never armed.
    const [medPlan, setMedPlanState] = useState(() => {
        setMedPlanOwner(owner);
        return readMedPlans();
    });
    useEffect(() => {
        const reread = () => setMedPlanState(readMedPlans());
        window.addEventListener(MED_PLAN_CHANGED_EVENT, reread);
        return () => window.removeEventListener(MED_PLAN_CHANGED_EVENT, reread);
    }, []);

    // --- Deletion log ------------------------------------------------------
    // Cloud sync unions records by id, so without a record of what was deleted
    // "the cloud has an id we don't" always reads as "another device added it".
    // Every deletion this device makes therefore leaves a tombstone, which is
    // what makes a delete stick instead of coming back on the next sync.
    // Tombstones live outside React state: they are never rendered, and reading
    // them straight from storage keeps deletes correct even when several land in
    // the same commit.
    const readTombstones = (m: 'transfem' | 'transmasc'): Tombstones =>
        sanitizeTombstones(loadJSON<unknown>(keyFor(m, 'deletions'), null));

    const writeTombstones = (m: 'transfem' | 'transmasc', next: Tombstones) => {
        secureSet(keyFor(m, 'deletions'), JSON.stringify(pruneTombstones(next, Date.now())));
    };

    const recordDeletions = (kind: RecordKind, ids: string[], m: 'transfem' | 'transmasc' = mode) => {
        if (!ids.length) return;
        const current = readTombstones(m);
        const at = syncTimestamp();
        for (const id of ids) if (id) current[kind][id] = at;
        writeTombstones(m, current);
    };

    /**
     * Bringing a record back by hand — a file import, an explicit merge from a
     * backup — has to clear its tombstone, or the sync engine would dutifully
     * delete it again as soon as it ran.
     */
    const forgetDeletions = (kind: RecordKind, ids: string[], m: 'transfem' | 'transmasc' = mode) => {
        if (!ids.length) return;
        const current = readTombstones(m);
        let touched = false;
        for (const id of ids) {
            if (current[kind][id] !== undefined) { delete current[kind][id]; touched = true; }
        }
        if (touched) writeTombstones(m, current);
    };

    /**
     * A replace-style import (including "restore this backup") is a statement
     * about the whole set: whatever it leaves out is meant to be gone. Recording
     * those as deletions is what lets a restore survive the next sync instead of
     * being immediately undone by the cloud copy it was restoring from.
     */
    /**
     * How a set of records changed across an import, and the stamps that make the
     * change travel.
     *
     * A restore is the case that needs care. Importing a backup brings back records
     * that were deleted and synced away, and clearing the local tombstone is only half
     * of it: the cloud still holds its own tombstone, and the merge drops any record
     * whose stamp does not postdate the delete. So a restored record has to *look like
     * a fresh edit* — which is what `restoredIds` is for. The caller stamps those
     * records with the import time, and the merge then keeps them, because the record
     * is genuinely newer than the deletion it is undoing.
     *
     * Returns the ids the caller must restamp; the id sets are otherwise unchanged.
     */
    const reconcileReplacement = (
        m: 'transfem' | 'transmasc',
        kind: RecordKind,
        before: { id: string }[],
        after: { id: string }[],
    ): Set<string> => {
        const keep = new Set(after.map(r => r.id));
        const gone = before.map(r => r.id).filter(id => id && !keep.has(id));
        const tombstones = readTombstones(m)[kind];
        // Present after the import, and deleted before it: these are the restores.
        const restored = new Set(
            after.map(r => r.id).filter(id => id && tombstones[id] !== undefined),
        );
        forgetDeletions(kind, [...keep], m);
        recordDeletions(kind, gone, m);
        return restored;
    };

    // --- State ---
    const [events, setEvents] = useState<DoseEvent[]>(() => loadJSON(keyFor(mode, 'events'), [] as DoseEvent[]).map(withUtcTime));
    const [inactiveImportRevision, setInactiveImportRevision] = useState(0);
    const [weight, setWeightState] = useState<number>(() => {
        // Weight is shared across modes (a physical attribute of the person).
        const saved = secureGet(sharedKey('weight'));
        return saved ? parseFloat(saved) : 70.0;
    });
    // Weight and the PK overrides are single values, not record sets, so sync
    // resolves them last-write-wins — which needs a "when" alongside the "what".
    // Stamped here at the point of an actual user edit; the reload effect and
    // the sync apply path use the raw setters so neither forges a fresh write.
    const setWeight = (w: number) => {
        setWeightState(w);
        secureSet(sharedKey('weight-at'), String(syncTimestamp()));
    };
    const [labResults, setLabResults] = useState<LabResult[]>(() => loadJSON(keyFor(mode, 'lab-results'), [] as LabResult[]).map(withUtcTime));
    const [calibrationMethod, setCalibrationMethodState] = useState<CalibrationMethod>(() =>
        // Hybrid-MIPD is the default; legacy 'average'/'adaptive' values are migrated.
        normalizeCalibrationMethod(secureGet(sharedKey('cal-method')))
    );
    const setCalibrationMethod = (m: CalibrationMethod) => {
        setCalibrationMethodState(m);
        secureSet(sharedKey('cal-method'), m);
        touchAppSettings();
    };
    const [calibrationHistoryMode, setCalibrationHistoryModeState] = useState<CalibrationHistoryMode>(() => {
        const saved = secureGet(sharedKey('cal-history-mode'));
        return saved === 'forward' ? 'forward' : 'retrospective';
    });
    const setCalibrationHistoryMode = (m: CalibrationHistoryMode) => {
        setCalibrationHistoryModeState(m);
        secureSet(sharedKey('cal-history-mode'), m);
        touchAppSettings();
    };
    const [calibrationRouteIsolation, setCalibrationRouteIsolationState] = useState<boolean>(() =>
        secureGet(sharedKey('cal-route-isolation')) !== 'false'
    );
    const setCalibrationRouteIsolation = (enabled: boolean) => {
        setCalibrationRouteIsolationState(enabled);
        secureSet(sharedKey('cal-route-isolation'), enabled ? 'true' : 'false');
        touchAppSettings();
    };
    // Which reading the Home card's anti-androgen column shows. Account-scoped and
    // synced exactly like the two calibration settings above: it is a display
    // preference, so it rides the settings bag rather than the records.
    const [aaChartMode, setAaChartModeState] = useState<AntiandrogenChartMode>(() =>
        normalizeAntiandrogenChartMode(secureGet(sharedKey('aa-chart')))
    );
    const setAaChartMode = (m: AntiandrogenChartMode) => {
        setAaChartModeState(m);
        secureSet(sharedKey('aa-chart'), m);
        touchAppSettings();
    };
    /**
     * Minutes past midnight at which a dose-day starts; `0` is off. Someone
     * whose regimen says 23:30 but who doses at 00:15 took yesterday's dose,
     * and filing that under the day the clock just turned over splits one
     * evening for no reason but the clock.
     */
    const [doseDayCutoff, setDoseDayCutoffState] = useState<number>(() =>
        normalizeDoseDayCutoff(secureGet(sharedKey('dose-day-cutoff')))
    );
    const setDoseDayCutoff = (minutes: number) => {
        const normalized = normalizeDoseDayCutoff(minutes);
        setDoseDayCutoffState(normalized);
        try { secureSet(sharedKey('dose-day-cutoff'), String(normalized)); } catch { /* private mode */ }
        touchAppSettings();
    };
    // The day the user's HRT began, as `YYYY-MM-DD`. A plain string setting like
    // the three above, for the same reason: it is written in the intro, well
    // before there is any record to attach it to, and it has to reach the next
    // device with the account rather than staying in this browser.
    const [hrtStartDate, setHrtStartDateState] = useState<string>(() => {
        const stored = normalizeHrtStartDate(secureGet(sharedKey('hrt-start')));
        if (stored) return stored;
        if (owner !== LOCAL_OWNER) {
            const guestVal = normalizeHrtStartDate(secureGet(nsFor(LOCAL_OWNER, 'hrt-start')));
            if (guestVal) {
                secureSet(sharedKey('hrt-start'), guestVal);
                secureRemove(nsFor(LOCAL_OWNER, 'hrt-start'));
                return guestVal;
            }
        }
        return '';
    });
    const setHrtStartDate = (value: string) => {
        const normalized = normalizeHrtStartDate(value) ?? '';
        setHrtStartDateState(normalized);
        if (normalized) secureSet(sharedKey('hrt-start'), normalized);
        else secureRemove(sharedKey('hrt-start'));
        touchAppSettings();
    };
    // The re-check intervals, each individually adjustable in Settings. Stored as
    // JSON under one per-account key and synced as one setting; the reminder logic
    // (`normalizeRecheckIntervals`) fills in the default for anything absent, so a
    // device that has never opened the page keeps the app's defaults.
    const [recheckIntervals, setRecheckIntervalsState] = useState<RecheckIntervals>(() =>
        normalizeRecheckIntervals(loadJSON<unknown>(sharedKey('recheck-intervals'), null))
    );
    const setRecheckIntervals = (next: RecheckIntervals) => {
        const normalized = normalizeRecheckIntervals(next);
        setRecheckIntervalsState(normalized);
        try { secureSet(sharedKey('recheck-intervals'), JSON.stringify(normalized)); } catch { /* private mode */ }
        touchAppSettings();
    };
    // Which OCR model tier the scan uses. A preference like the intervals, so it
    // rides the settings bag; the models themselves are fetched only when a scan or
    // a retry actually needs them, never at app start.
    const [ocrModelTier, setOcrModelTierState] = useState<OcrModelTier>(() =>
        normalizeOcrModelTier(secureGet(sharedKey('ocr-model-tier')))
    );
    const setOcrModelTier = (tier: OcrModelTier) => {
        const normalized = normalizeOcrModelTier(tier);
        setOcrModelTierState(normalized);
        try { secureSet(sharedKey('ocr-model-tier'), normalized); } catch { /* private mode */ }
        touchAppSettings();
    };

    /**
     * Which pharmacokinetic engine computes the curve. A preference like the rest,
     * so it rides the settings bag and follows the account across devices.
     *
     * Two pieces of state, not one: `pkEngine` is the *preference*, `activeEngine` is
     * what is actually loaded. They differ while the Transmtf engine is being fetched,
     * and they differ permanently for a transmasc account, which the Transmtf engine
     * cannot serve at all (no testosterone model) — see `chooseEngine`.
     */
    const [pkEngine, setPkEngineState] = useState<PkEngineId>(() =>
        normalizePkEngine(secureGet(sharedKey('pk-engine')))
    );
    const setPkEngine = (id: PkEngineId) => {
        const normalized = normalizePkEngine(id);
        setPkEngineState(normalized);
        try { secureSet(sharedKey('pk-engine'), normalized); } catch { /* private mode */ }
        touchAppSettings();
    };

    // The loaded engine. The built-in one from the first render, so the default path
    // never waits on an import; the vendor engine replaces it only once fetched.
    // `isTransmasc` is a dependency because the choice is overruled by mode, not just
    // by the setting: switching to transfem mode is what makes the vendor engine usable.
    const [activeEngine, setActiveEngine] = useState<PkEngine>(builtinEngine);
    useEffect(() => {
        if (chooseEngine(pkEngine, isTransmasc, events) === 'builtin') {
            setActiveEngine(builtinEngine);
            return;
        }
        let cancelled = false;
        // Lazy: this is the only path that pulls the vendor chunk in. A failure —
        // offline, a blocked request — falls back to the built-in engine rather than
        // leaving the curve undefined, because an empty curve reads as "no doses".
        void loadVendorEngine()
            .then(engine => { if (!cancelled) setActiveEngine(engine); })
            .catch(() => { if (!cancelled) setActiveEngine(builtinEngine); });
        return () => { cancelled = true; };
        // `events` is a dependency because the compound veto reads it: logging a
        // compound the vendor cannot model has to move the app back to the built-in
        // engine, not leave it on an engine that will refuse the list and draw nothing.
    }, [pkEngine, isTransmasc, events]);
    /**
     * Which due re-check each reminder kind was last closed at, as
     * `<startH>:<intervalMonths>` per kind.
     *
     * A dismissal that only lasted the page view would not be a dismissal — the
     * reminder would be back the moment the Lab page was re-opened. So it is
     * stored, per account, in this device's `hrt-…-recheck-dismissed` key, and
     * deliberately not synced or exported (like `hrt-milestone`): it records
     * what *this* device has already shown, and showing it once more on a second
     * device is a smaller failure than a reminder silently suppressed. The due
     * date in the value is what brings it back — a later interval boundary
     * writes a new one and the reminder returns on schedule.
     */
    const [dismissedRechecks, setDismissedRechecksState] = useState<Record<string, string>>(() =>
        loadJSON(sharedKey('recheck-dismissed'), {} as Record<string, string>)
    );
    const dismissRecheck = (kind: string, due: string) => {
        // Read storage rather than the closed-over state so two dismissals in one
        // commit cannot lose the first.
        const next = { ...loadJSON(sharedKey('recheck-dismissed'), {} as Record<string, string>), [kind]: due };
        setDismissedRechecksState(next);
        try { secureSet(sharedKey('recheck-dismissed'), JSON.stringify(next)); } catch { /* private mode */ }
    };
    /**
     * A milestone the account page should celebrate this visit, as
     * `<days>:<cake|confetti>`, or '' for an ordinary day.
     *
     * ── Where "already shown" is stored, and the multi-device answer ─────────
     *
     * In this device's `hrt-…-hrt-milestone` key, as `YYYY-MM-DD:key` — the
     * *day the celebration was seen*, plus which one, so a milestone the user
     * skipped (never opened the page that day) is still owed on the next visit
     * rather than missed forever.
     *
     * It is deliberately **not** in `AppSettings`, and so does not ride the
     * Core sync. The bag is resolved whole and newest-wins, so a device writing
     * "I showed 365" would push its own stamp over a newer one and, worse, a
     * device that merely *read* the account would carry another device's
     * "shown" back with it. Celebrating twice — once here, once on the phone —
     * is a smaller failure than a celebration silently suppressed because some
     * other device claimed it. So: **per device.** Login on a second device and
     * you get the burst there too, once.
     *
     * The key is stamped the moment the milestone is armed, not when the
     * celebration ends: a reload mid-animation must not replay it, which is the
     * requirement, and the cost of the other ordering is exactly that replay.
     *
     * Because it is stamped rather than held, this value is only correct on the
     * mount that *did* the stamping — see `armMilestone` in
     * src/utils/hrtMilestone.ts for the half that keeps it alive across the
     * remount `CoreSessionProvider` performs while the session restores.
     */
    const [pendingMilestone] = useState<string>(() => {
        if (!hrtStartDate) return '';
        const days = hrtDaysSince(hrtStartDate);
        const milestone = milestoneFor(days);
        if (milestone === null || days === null) return '';
        const today = toDayKey(new Date());
        const key = sharedKey('hrt-milestone');
        // Unreadable storage is treated as "not shown yet": the alternative is
        // swallowing a celebration because a write once threw.
        try { if (secureGet(key) === `${today}:${milestone}`) return ''; } catch { /* see above */ }
        try { secureSet(key, `${today}:${milestone}`); } catch { /* see above */ }
        return `${days}:${milestone}`;
    });

    const [doseTemplates, setDoseTemplates] = useState<DoseTemplate[]>(() => loadJSON(keyFor(mode, 'dose-templates'), [] as DoseTemplate[]));
    const [quickDoses, setQuickDoses] = useState<QuickDose[]>(() => loadJSON(keyFor(mode, 'quick-doses'), [] as QuickDose[]));
    // The private body-and-mood log. Unlike the monitoring bloods and quick
    // doses above, this one *is* a record: it is exported and synced, so it has
    // tombstones and a real merge path (see "journal" in syncMerge.ts).
    const [journal, setJournal] = useState<JournalEntry[]>(() => loadJSON(keyFor(mode, 'journal'), [] as JournalEntry[]).map(withUtcTime));
    const [pkParams, setPkParamsState] = useState<PKCustomParams | null>(() => {
        const saved = secureGet(sharedKey('pk-params'));
        if (!saved) return null;
        try {
            const parsed = sanitizePKParams(JSON.parse(saved));
            applyPKOverrides(parsed); // Apply immediately so first simulation uses custom params
            return parsed;
        } catch { return null; }
    });

    const [currentTime, setCurrentTime] = useState(new Date());

    // --- Effects ---
    // Tracks the (account, mode) scope whose data is currently held in state.
    // Persist effects must wait until the reload effect has swapped state to the
    // new scope's data, otherwise stale state would overwrite the newly-selected
    // scope's localStorage entries — writing the previous mode's doses into this
    // mode, or worse, the previous account's into this one.
    //
    // IMPORTANT: setState calls inside the reload effect do NOT apply to the
    // current commit — they schedule a re-render. Any persist effect that also
    // runs in the *same* commit (because `scope` is in its dep array) would
    // therefore observe stale state. We mark the ref as `null` during reload so
    // persist effects skip, and re-establish it only after the new data has
    // actually flushed into state (detected in a follow-up effect that also
    // watches the data itself).
    const loadedScopeRef = useRef<string | null>(scope);

    // Reload every piece of scoped state whenever the HRT mode OR the signed-in
    // account changes. Signing out drops `owner` back to the signed-out
    // namespace, which is empty once the account adopted it — that is what stops
    // the next person on a shared device from seeing the last one's records.
    //
    // Declared before the persist effects on purpose: on mount it runs first, so
    // adoption happens before any persist effect can write an empty array into
    // the account's namespace and make adoption think it was already used.
    useEffect(() => {
        // First, because the plan's own readers (Home, the plan screen, the reminder
        // scheduler) go through the module rather than through this state, and they
        // must already be pointed at the account when adoption and the reads below
        // run.
        setMedPlanOwner(owner);
        adoptSignedOutData(owner);
        loadedScopeRef.current = null;
        // The plan lives outside this hook's state (see medPlan.ts), so the scope
        // switch has to re-read it too — otherwise a new account kept the previous
        // account's plan in memory and in the notification scheduler.
        setMedPlanState(readMedPlans());
        setEvents(loadJSON(keyFor(mode, 'events'), [] as DoseEvent[]).map(withUtcTime));
        setLabResults(loadJSON(keyFor(mode, 'lab-results'), [] as LabResult[]).map(withUtcTime));
        setDoseTemplates(loadJSON(keyFor(mode, 'dose-templates'), [] as DoseTemplate[]));
        setQuickDoses(loadJSON(keyFor(mode, 'quick-doses'), [] as QuickDose[]));
        setJournal(loadJSON(keyFor(mode, 'journal'), [] as JournalEntry[]).map(withUtcTime));
        // Mode-independent, but still per-account, so they reload on the same beat.
        const savedWeight = secureGet(sharedKey('weight'));
        setWeightState(savedWeight ? parseFloat(savedWeight) : 70.0);
        setCalibrationMethodState(normalizeCalibrationMethod(secureGet(sharedKey('cal-method'))));
        setCalibrationHistoryModeState(secureGet(sharedKey('cal-history-mode')) === 'forward' ? 'forward' : 'retrospective');
        setCalibrationRouteIsolationState(secureGet(sharedKey('cal-route-isolation')) !== 'false');
        setAaChartModeState(normalizeAntiandrogenChartMode(secureGet(sharedKey('aa-chart'))));
        setHrtStartDateState(normalizeHrtStartDate(secureGet(sharedKey('hrt-start'))) ?? '');
        setRecheckIntervalsState(normalizeRecheckIntervals(loadJSON<unknown>(sharedKey('recheck-intervals'), null)));
        setOcrModelTierState(normalizeOcrModelTier(secureGet(sharedKey('ocr-model-tier'))));
        setPkEngineState(normalizePkEngine(secureGet(sharedKey('pk-engine'))));
        setDismissedRechecksState(loadJSON(sharedKey('recheck-dismissed'), {} as Record<string, string>));
        setPkParamsState(sanitizePKParams(loadJSON<unknown>(sharedKey('pk-params'), null)));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scope]);

    // Mark the ref as "loaded for this mode" only after state updates have
    // flushed. Runs on every data mutation for the current mode, which is
    // harmless (idempotent assignment).
    //
    // `mode` is intentionally NOT in the dep array: including it would cause
    // this effect to fire in the same commit as the reload effect (which also
    // depends on `mode`), re-setting the ref to the new mode *before* the
    // reload's setState calls have flushed. The persist effects — which also
    // depend on `mode` and run in that same commit — would then observe
    // ref === mode and overwrite the new mode's localStorage with stale
    // previous-mode state. Watching only the data ensures we re-arm the ref
    // exactly when the reload's setState calls have actually committed
    // (because loadJSON always returns fresh array references).
    //
    // `readyScope` mirrors the ref into render output for the same reason, but
    // for consumers outside this hook: cloud sync must not read (let alone
    // upload) a payload assembled mid-switch, when in-memory state still belongs
    // to the previous account while the storage keys already point at the new
    // one. It waits for readyScope === scope.
    const [readyScope, setReadyScope] = useState<string>(scope);
    useEffect(() => {
        loadedScopeRef.current = scope;
        setReadyScope(prev => (prev === scope ? prev : scope));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [events, labResults, doseTemplates, quickDoses, journal]);


    useEffect(() => {
        if (loadedScopeRef.current !== scope) return;
        secureSet(keyFor(mode, 'events'), JSON.stringify(events));

        let active = true;
        if (readMedPlans().some(plan => plan.nextOverrideUtcMs != null)) {
            void flushSecureStore().then(() => {
                if (!active) return;
                const { plans, updatedAt } = readMedPlanState();
                const now = Date.now();
                const stamp = Math.max(syncTimestamp(), updatedAt + 1);
                const next = events.reduce<readonly typeof plans[number][]>((current, dose) =>
                    clearConsumedPlanOverrides(current, dose, mode, now, stamp), plans);
                if (next !== plans) writeMedPlans([...next], stamp);
            }).catch(() => undefined);
        }
        return () => { active = false; };
    }, [events, scope]);
    useEffect(() => {
        if (loadedScopeRef.current !== scope) return;
        secureSet(sharedKey('weight'), weight.toString());
    }, [weight, scope]);
    useEffect(() => {
        // The override is applied unconditionally — the simulation must track
        // whatever is in state right now. Only the *write* waits for the scope
        // handshake, so a mid-switch commit can't persist the previous account's
        // parameters into this one's namespace.
        applyPKOverrides(pkParams);
        if (loadedScopeRef.current !== scope) return;
        if (pkParams) {
            secureSet(sharedKey('pk-params'), JSON.stringify(pkParams));
        } else {
            secureRemove(sharedKey('pk-params'));
        }
    }, [pkParams, scope]);
    useEffect(() => {
        if (loadedScopeRef.current !== scope) return;
        // Every hormone lab stored before the analyte field existed gets the type its
        // unit has always implied. Without this an upgraded account loses its whole
        // calibration and the drawn level becomes the raw population curve.
        //
        // The first pass for a device also rescues rows 2.3.0 froze as `unknown`
        // before writing them back: that release's sync path sanitised a legacy row
        // into an explicit `unknown`, so "no field at all" is not the only shape the
        // damage takes. One pass, marked, and afterwards an explicit `unknown` is
        // honoured — an agent's lab with no stated type must stay uncalibrated.
        const marker = sharedKey('analyte-backfill');
        const oneTime = secureGet(marker) !== '1';
        const { labs, changed } = backfillLegacyLabAnalyte(labResults, { includeUnknown: oneTime });
        if (changed > 0) setLabResults(labs);
        // Close the window only once this device has actually seen records: a device
        // that starts empty and receives its history from the cloud on the next pull
        // must still get the same one-time rescue.
        if (oneTime && labResults.length > 0) secureSet(marker, '1');
    }, [labResults, scope]);
    useEffect(() => {
        if (loadedScopeRef.current !== scope) return;
        secureSet(keyFor(mode, 'lab-results'), JSON.stringify(labResults));
    }, [labResults, scope]);
    useEffect(() => {
        if (loadedScopeRef.current !== scope) return;
        secureSet(keyFor(mode, 'dose-templates'), JSON.stringify(doseTemplates));
    }, [doseTemplates, scope]);
    useEffect(() => {
        if (loadedScopeRef.current !== scope) return;
        secureSet(keyFor(mode, 'quick-doses'), JSON.stringify(quickDoses));
    }, [quickDoses, scope]);
    useEffect(() => {
        if (loadedScopeRef.current !== scope) return;
        secureSet(keyFor(mode, 'journal'), JSON.stringify(journal));
    }, [journal, scope]);

    useEffect(() => {
        const timer = setInterval(() => setCurrentTime(new Date()), 60000);
        return () => clearInterval(timer);
    }, []);

    const {
        simulation,
        calibration,
        calibrationFn,
        calibrationOffsetFn,
        calibrateFor,
        dosePeaks,
        currentLevel,
        currentT,
    } = usePkSimulation({
        events,
        labResults,
        weight,
        pkParams,
        activeEngine,
        calibrationMethod,
        calibrationHistoryMode,
        calibrationRouteIsolation,
        isTransmasc,
        currentTime,
    });

    // One section per dose day, newest first.
    //
    // #69: this used to accumulate into an object keyed by the day's *display*
    // label, which carries no year, so a dose on 2025-08-27 and one on 2026-08-27
    // hashed to the same bucket and rendered under a single "8月27日" heading.
    // Key and heading are two separate values now.
    //
    // A dose day rather than a calendar day, because a dose taken at 00:15
    // against a 23:30 regimen is that day's dose, taken late. The record's
    // own timestamp is never touched — see `doseDayKeyIn` in shared/timezone.ts
    // for where the line is drawn.
    //
    // An array rather than a Record, because `sorted` is already newest-first and
    // run-length grouping keeps that order structurally. Object key enumeration
    // would not: it quietly re-sorts any key that looks like an array index, so a
    // key such as "20260827" would have come back oldest-first.
    const zone = useDeviceTimeZone();
    const groupedEvents = useMemo<DoseDayGroup[]>(() => {
        const formatLabel = createDayLabelFormatter(lang, zone);
        const sorted = [...events].sort((a, b) => b.timeH - a.timeH);
        const groups: DoseDayGroup[] = [];
        for (const e of sorted) {
            const utc = recordInstant(e);
            const at = new Date(utc);
            const valid = Number.isFinite(at.getTime());
            const key = valid ? doseDayKeyIn(zone, utc, doseDayCutoff) : 'invalid-date';
            const last = groups[groups.length - 1];
            if (last && last.key === key) last.events.push(e);
            else {
                // Headed by the key the record was filed under, not its own
                // date, or a section headed the 29th would hold rows stamped
                // the 30th. Noon-anchored: midnight can be skipped by DST.
                groups.push({ key, label: formatLabel(dayKeyToDate(key, zone) ?? at), events: [e] });
            }
        }
        return groups;
    }, [events, lang, zone, doseDayCutoff]);

    // Pharmacological active duration for injected esters (hours):
    // EB: ~5d, EV: ~12d, EC/EN/TC/TE: ~21d, EU: ~60d, TU (Nebido): ~84d.
    const getEsterActiveHours = (ester: Ester): number => {
        switch (ester) {
            case Ester.EB: return 24 * 5;
            case Ester.EV: return 24 * 12;
            case Ester.EC:
            case Ester.EN:
            case Ester.TC:
            case Ester.TE: return 24 * 21;
            case Ester.EU: return 24 * 60;
            case Ester.TU: return 24 * 84;
            default: return 24 * 14;
        }
    };

    // Route detection: strictly determined by actual recent logged doses (events only, ignoring medPlan).
    // An injection regimen is active if:
    // 1) The most recent logged hormone dose was an injection (regimen of record); or
    // 2) An injection dose occurred within that specific ester's physiological depot lifespan.
    const isInjectionRegimen = useMemo(() => {
        const nowH = Date.now() / 3600000;
        const relevantEvents = events
            .filter(e => e.route !== Route.patchRemove && (!isTransmasc ? isEstradiolEster(e.ester) : isTestosteroneEster(e.ester)))
            .sort((a, b) => b.timeH - a.timeH);
        if (relevantEvents.length === 0) return false;

        // 1. Most recent active hormone dose was an injection
        if (relevantEvents[0].route === Route.injection) return true;

        // 2. Or a depot injection is still active within its pharmacological lifespan
        return relevantEvents.some(e => {
            if (e.route !== Route.injection) return false;
            return (nowH - e.timeH) <= getEsterActiveHours(e.ester);
        });
    }, [events, isTransmasc]);

    const currentStatus = useMemo(() => {
        if (isTransmasc) {
            // Transmasc: total T status bands (ng/dL). Reference: male physiological range 300–1000 ng/dL.
            if (currentT > 0) {
                const c = currentT;
                if (c > 1100) return { label: 'status.level.t_high',      tone: 'err' as const,  color: 'text-cos-warning', bg: 'bg-cos-warning-container', border: 'border-cos-warning' };
                if (c >= 700)  return { label: 'status.level.t_upper',     tone: 'ok' as const,   color: 'text-cos-success', bg: 'bg-cos-success-container', border: 'border-cos-success' };
                if (c >= 350)  return { label: 'status.level.t_male',      tone: 'ok' as const,   color: 'text-cos-success', bg: 'bg-cos-success-container', border: 'border-cos-success' };
                if (c >= 200)  return { label: 'status.level.t_subtarget', tone: 'warn' as const, color: 'text-cos-accent',  bg: 'bg-indigo-50',           border: 'border-indigo-200' };
                return { label: 'status.level.t_low', tone: 'err' as const, color: 'text-cos-on-surface-variant', bg: 'bg-cos-surface-container', border: 'border-cos-outline' };
            }
            return null;
        }
        if (currentLevel > 0) {
            const conc = currentLevel;

            // Route-specific clinical interpretation:
            // Injections exhibit pronounced peak-to-trough pharmacokinetics where mid-cycle levels of
            // 200-400 pg/mL are physiologically optimal, while oral/transdermal regimens maintain steady 100-250 pg/mL.
            if (isInjectionRegimen) {
                if (conc > 550) return { label: 'status.level.inj_high',   tone: 'err' as const,  color: 'text-cos-warning', bg: 'bg-cos-warning-container', border: 'border-cos-warning' };
                if (conc > 400) return { label: 'status.level.inj_peak',   tone: 'ok' as const,   color: 'text-cos-success', bg: 'bg-cos-success-container', border: 'border-cos-success' };
                if (conc >= 200) return { label: 'status.level.inj_target', tone: 'ok' as const,   color: 'text-cos-success', bg: 'bg-cos-success-container', border: 'border-cos-success' };
                if (conc >= 100) return { label: 'status.level.inj_trough', tone: 'ok' as const,   color: 'text-cos-success', bg: 'bg-cos-success-container', border: 'border-cos-success' };
                if (conc >= 50)  return { label: 'status.level.subtarget',  tone: 'warn' as const, color: 'text-cos-accent',  bg: 'bg-indigo-50',           border: 'border-indigo-200' };
                return { label: 'status.level.low', tone: 'err' as const, color: 'text-cos-warning', bg: 'bg-cos-warning-container', border: 'border-cos-warning' };
            }

            // Non-injection (oral, sublingual, gel, patch):
            // Endocrine Society guideline target: 100-200 pg/mL (safe upper margin up to 250 pg/mL).
            // 250-350 pg/mL is physiologically elevated (approaching ovulatory peak), not standard target.
            if (conc > 350) return { label: 'status.level.high',      tone: 'err' as const,  color: 'text-cos-warning', bg: 'bg-cos-warning-container', border: 'border-cos-warning' };
            if (conc > 250) return { label: 'status.level.upper',     tone: 'warn' as const, color: 'text-cos-accent',  bg: 'bg-indigo-50',           border: 'border-indigo-200' };
            if (conc >= 100) return { label: 'status.level.mtf',       tone: 'ok' as const,   color: 'text-cos-success', bg: 'bg-cos-success-container', border: 'border-cos-success' };
            if (conc >= 50)  return { label: 'status.level.subtarget', tone: 'warn' as const, color: 'text-cos-accent',  bg: 'bg-blue-50',             border: 'border-blue-200' };
            if (conc >= 10)  return { label: 'status.level.male',      tone: 'mute' as const, color: 'text-cos-on-surface-variant', bg: 'bg-cos-surface-container', border: 'border-cos-outline' };
            return { label: 'status.level.low', tone: 'err' as const, color: 'text-cos-warning', bg: 'bg-cos-warning-container', border: 'border-cos-warning' };
        }
        return null;
    }, [currentLevel, currentT, isTransmasc, isInjectionRegimen]);


    // --- Actions ---
    // Every write goes through here, which makes this the one place that has to
    // stamp `updatedAt`. Sync uses the stamp to tell an edit from its older
    // twin; an unstamped record silently loses that argument.
    const stamp = <T extends object>(record: T): T & { updatedAt: number } =>
        ({ ...record, updatedAt: syncTimestamp() });

    const stampTimed = <T extends { timeH: number; timestamp_utc_ms?: number; recorded_tz?: string }>(record: T, previous?: T) => {
        const changed = !previous || previous.timeH !== record.timeH;
        const instant = changed ? Math.round(record.timeH * 3_600_000) : recordInstant(previous);
        return withUtcTime({ ...stamp(record), timestamp_utc_ms: instant, recorded_tz: changed ? deviceTimeZone() : previous.recorded_tz });
    };

    const addEvent = (e: DoseEvent) => {
        forgetDeletions('events', [e.id]);
        const now = Date.now();
        const next = { ...stampTimed(e), loggedAtUtcMs: now };
        setEvents(prev => [...prev, next]);
        setCurrentTime(new Date(now));
    };
    const addEvents = (list: DoseEvent[]) => {
        if (!list.length) return;
        forgetDeletions('events', list.map(e => e.id));
        const now = Date.now();
        const next = list.map(event => ({ ...stampTimed(event), loggedAtUtcMs: now }));
        setEvents(prev => [...prev, ...next]);
        setCurrentTime(new Date(now));
    };
    const updateEvent = (e: DoseEvent) => {
        const previous = events.find(item => item.id === e.id);
        const next = stampTimed({ ...e, medPlanId: previous?.medPlanId ?? e.medPlanId, loggedAtUtcMs: previous?.loggedAtUtcMs ?? e.loggedAtUtcMs }, previous);
        setEvents(prev => prev.map(p => p.id === e.id ? next : p));
        setCurrentTime(new Date());
    };
    const deleteEvent = (id: string) => {
        recordDeletions('events', [id]);
        setEvents(prev => prev.filter(e => e.id !== id));
    };
    const deleteEvents = (ids: string[]) => {
        if (!ids.length) return;
        recordDeletions('events', ids);
        const idSet = new Set(ids);
        setEvents(prev => prev.filter(e => !idSet.has(e.id)));
    };
    const clearAllEvents = () => {
        if (!events.length) return;
        showDialog('confirm', t('drawer.clear_confirm'), () => {
            recordDeletions('events', events.map(e => e.id));
            setEvents([]);
        });
    }

    const addLabResult = (res: LabResult) => {
        forgetDeletions('labResults', [res.id]);
        setLabResults(prev => [...prev, stampTimed(res)]);
    };
    const updateLabResult = (res: LabResult) => {
        const next = stampTimed(res, labResults.find(item => item.id === res.id));
        setLabResults(prev => prev.map(r => r.id === res.id ? next : r));
    };
    const deleteLabResult = (id: string) => {
        recordDeletions('labResults', [id]);
        setLabResults(prev => prev.filter(r => r.id !== id));
    };
    const clearLabResults = () => {
        if (!labResults.length) return;
        showDialog('confirm', t('lab.clear_confirm'), () => {
            recordDeletions('labResults', labResults.map(r => r.id));
            setLabResults([]);
        });
    }

    // A check-in is added, edited, or deleted like a dose: the tombstone is what
    // stops another device pulling a deleted entry back out of the cloud.
    const addJournalEntry = (entry: JournalEntry) => {
        forgetDeletions('journal', [entry.id]);
        setJournal(prev => [...prev, stampTimed(entry)]);
    };
    const updateJournalEntry = (entry: JournalEntry) => {
        forgetDeletions('journal', [entry.id]);
        const next = stampTimed(entry, journal.find(item => item.id === entry.id));
        setJournal(prev => prev.map(p => p.id === entry.id ? next : p));
    };
    const deleteJournalEntry = (id: string) => {
        recordDeletions('journal', [id]);
        setJournal(prev => prev.filter(e => e.id !== id));
    };

    const addTemplate = (template: DoseTemplate) => {
        forgetDeletions('doseTemplates', [template.id]);
        // Upsert: the record panel's "modify" writes the same id back, and
        // appending would leave the old copy beside the new one.
        setDoseTemplates(prev => prev.some(t => t.id === template.id)
            ? prev.map(t => (t.id === template.id ? stamp(template) : t))
            : [...prev, stamp(template)]);
    };
    const deleteTemplate = (id: string) => {
        recordDeletions('doseTemplates', [id]);
        setDoseTemplates(prev => prev.filter(t => t.id !== id));
    };

    // Quick doses do round-trip: they are exported, and they sync inside
    // `appState.modes[mode].quickDoses` as well as their own `quick:` records. They
    // therefore need tombstones like every other record — without one, a deletion was
    // only local, and the next sync pulled the button straight back out of the cloud.
    // (An older comment here said they were neither exported nor synced and needed no
    // tombstone. That had stopped being true, and the comment is why it went unnoticed.)
    const addQuickDose = (dose: QuickDose) => {
        forgetDeletions('quickDoses', [dose.id]);
        setQuickDoses(prev => [...prev, dose]);
    };
    const deleteQuickDose = (id: string) => {
        recordDeletions('quickDoses', [id]);
        setQuickDoses(prev => prev.filter(d => d.id !== id));
    };

    const touchPkParams = () => secureSet(sharedKey('pk-params-at'), String(syncTimestamp()));
    const setPkParams = (params: PKCustomParams) => { touchPkParams(); setPkParamsState(params); };
    const clearPkParams = () => { touchPkParams(); setPkParamsState(null); };
    const resetPkParams = () => {
        showDialog('confirm', t('pk.reset_confirm'), () => {
            clearPkParams();
        });
    };

    // A backup with hundreds of thousands of same-day events makes the
    // simulation's peri-event sampling explode into a synchronous loop that
    // never finishes — and because state is persisted before the simulation
    // runs, the wedged data is reloaded on every subsequent open. Reject the
    // file outright so nothing is written.
    const MAX_IMPORT_ENTRIES = 20000;

    /**
     * Quick-add buttons from an imported backup.
     *
     * These are records, not free text: each needs a well-formed id or the merge
     * cannot tell two apart or record a deletion for one. Junk entries are dropped
     * rather than repaired — a button with a made-up id would resurrect on every sync.
     */
    const normalizeImportedRoute = (raw: unknown): Route | null => {
        if (raw === 'sc') return Route.injection;
        return Object.values(Route).includes(raw as Route) ? (raw as Route) : null;
    };

    const normalizeImportedEster = (raw: unknown): Ester | null => {
        if (raw === 'BICA' || raw === 'bica') return Ester.BICAL;
        if (raw === 'RLX' || raw === 'rlx') return Ester.RALOX;
        if (raw === 'LEUP' || raw === 'leup' || raw === 'TRIP' || raw === 'trip') return Ester.GNRH;
        return Object.values(Ester).includes(raw as Ester) ? (raw as Ester) : null;
    };

    const sanitizeImportedQuickDoses = (raw: unknown): QuickDose[] => {
        if (!Array.isArray(raw)) return [];
        if (raw.length > 500) throw new Error('Too many entries');
        return raw.flatMap((item: any) => {
            if (!item || typeof item !== 'object') return [];
            const id = typeof item.id === 'string' && item.id ? item.id : null;
            if (!id) return [];
            const route = normalizeImportedRoute(item.route);
            const ester = normalizeImportedEster(item.ester);
            if (!route || !ester) return [];
            return [{
                id,
                route,
                ester,
                value: Number(item.value) || 0,
                createdAt: Number(item.createdAt) || Date.now(),
                updatedAt: keepStamp(item),
            } as QuickDose];
        });
    };

    /**
     * A record id, as the server and MCP accept one: at most 200 characters of
     * `[A-Za-z0-9_.:-]`. An id is a storage key, a tombstone key and a sync
     * identity, so a hand-edited backup could otherwise plant a multi-kilobyte id
     * that every device then carries around forever.
     *
     * An id outside that shape is remapped **deterministically** — a digest of what
     * the file said, not a fresh draw. Re-minting a uuid per import made re-importing
     * the same backup through the merge path duplicate every row that carried a
     * non-conforming id; a stable remap gives the same file the same ids, so the
     * merge dedups it. FNV-1a is enough: the id needs to be stable and collision-
     * free for dedup, not unguessable.
     */
    const IMPORT_ID_SHAPE = /^[A-Za-z0-9_.:-]{1,200}$/;
    const FORBIDDEN_IDS = new Set([
        '__proto__', 'constructor', 'prototype',
        'toString', 'valueOf', 'hasOwnProperty',
        'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString',
    ]);
    /** 64-bit FNV-1a as two position-salted 32-bit lanes, 16 hex chars. */
    const fnv1a64Hex = (input: string): string => {
        let hi = 0x811c9dc5;
        let lo = 0x811c9dc5;
        for (let i = 0; i < input.length; i++) {
            const c = input.charCodeAt(i);
            hi = Math.imul(hi ^ c, 0x01000193);
            lo = Math.imul(lo ^ (c + i), 0x01000193);
        }
        return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
    };
    const importId = (raw: unknown): string => {
        if (typeof raw === 'string' && IMPORT_ID_SHAPE.test(raw) && !FORBIDDEN_IDS.has(raw)) return raw;
        if (typeof raw === 'string' && raw.length > 0) return `imp-${fnv1a64Hex(raw)}`;
        return uuidv4();
    };

    /**
     * Extras survive as numbers only.
     *
     * The PK engine reads named numeric fields out of this bag; a nested object or a
     * string there became NaN downstream and silently skewed a curve. Unknown keys are
     * dropped for the same reason — the schema is small and closed.
     */
    // Derived from the enum, not a hand list, so a new extra cannot be silently
    // dropped here (an import that loses the gel product would change the curve).
    const IMPORT_EXTRA_STRING_KEYS = new Set<string>(['patchInstanceId', 'patchRemovalFor']);
const IMPORT_EXTRA_KEYS = new Set<string>([...Object.values(ExtraKey), ...IMPORT_EXTRA_STRING_KEYS]);
    const importExtras = (raw: unknown): Record<string, number | string> => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const out: Record<string, number | string> = {};
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
            if (!IMPORT_EXTRA_KEYS.has(key)) continue;
            if (IMPORT_EXTRA_STRING_KEYS.has(key)) {
                // patch identity keys are strings and must not be Number()-coerced
                if (typeof value === 'string' && value) out[key] = value.slice(0, 200);
                continue;
            }
            const n = Number(value);
            if (Number.isFinite(n)) out[key] = n;
        }
        return out;
    };

    /** Carry a record's edit stamp through sanitising; absent or junk becomes undefined. */
    const keepStamp = (raw: any): number | undefined => {
        const n = Number(raw?.updatedAt);
        return Number.isFinite(n) && n > 0 ? n : undefined;
    };

    const sanitizeImportedEvents = (raw: any): DoseEvent[] => {
        if (!Array.isArray(raw)) throw new Error('Invalid format');
        if (raw.length > MAX_IMPORT_ENTRIES) throw new Error('Too many entries');
        const toStrictNumber = (value: unknown): number | null => {
            if (typeof value === 'number') return Number.isFinite(value) ? value : null;
            if (typeof value === 'string' && value.trim() !== '') {
                const n = Number(value);
                return Number.isFinite(n) ? n : null;
            }
            return null;
        };

        return raw.map((item: any) => {
            if (!item || typeof item !== 'object') return null;
            const { route: rawRoute, timeH, doseMG, ester: rawEster, extras } = item;
            const route = normalizeImportedRoute(rawRoute);
            if (!route) return null;
            const timeNum = toStrictNumber(timeH);
            // Out-of-range timestamps are dropped rather than clamped: moving a
            // record to a date the user never chose is worse than losing it, and
            // a stray one stretches the simulation grid over the whole span.
            if (timeNum === null || timeNum < EVENT_TIME_H_MIN || timeNum > EVENT_TIME_H_MAX) return null;
            // Never coerce an unknown drug code (e.g. P4/MPA) into Ester.E2 —
            // turning 200 mg progesterone into 200 mg oral estradiol corrupts
            // the curve silently. Only patchRemove may omit an ester.
            const validEster = route === Route.patchRemove
                ? (normalizeImportedEster(rawEster) ?? Ester.E2)
                : normalizeImportedEster(rawEster);
            if (!validEster) return null;
            const sanitizedExtras = importExtras(extras);
            let doseNum: number;
            if (route === Route.patchRemove && (doseMG === undefined || doseMG === null || doseMG === '')) {
                doseNum = 0;
            } else {
                const strictDose = toStrictNumber(doseMG);
                const isPatchRateRow = route === Route.patchApply
                    && typeof sanitizedExtras[ExtraKey.releaseRateUGPerDay] === 'number'
                    && sanitizedExtras[ExtraKey.releaseRateUGPerDay] > 0;
                if (strictDose === null) {
                    if (isPatchRateRow && (doseMG === undefined || doseMG === null || doseMG === '')) {
                        doseNum = 0;
                    } else {
                        return null;
                    }
                } else if (strictDose < 0) {
                    return null;
                } else {
                    doseNum = strictDose;
                }
            }
            return {
                id: importId(item.id),
                route,
                timeH: timeNum,
                // The ceiling is per compound: `DOSE_MG_MAX` is estradiol's, and an
                // anti-androgen is dosed in the hundreds of mg, so importing a 200 mg
                // spironolactone record must not clip it to 10 g… it would not, but a
                // future edit lowering DOSE_MG_MAX to an estradiol-sized bound would.
                doseMG: Math.min(validEster === Ester.SPIRO ? SPIRO_MG_MAX_PER_DAY : DOSE_MG_MAX, doseNum),
                ester: validEster,
                extras: sanitizedExtras,
                updatedAt: keepStamp(item)
            } as DoseEvent;
        }).filter((item): item is DoseEvent => item !== null);
    };

    const sanitizeImportedLabResults = (
        raw: any,
        opts?: { legacyAnalyteFromUnit?: boolean },
    ): LabResult[] => {
        if (!Array.isArray(raw)) return [];
        if (raw.length > MAX_IMPORT_ENTRIES) throw new Error('Too many entries');
        // A record may carry an estradiol/testosterone reading, monitoring bloods,
        // or both. The old parallel `monitoring-labs` store is gone, so any payload
        // still carrying those fields is read here.
        const toStrictNumber = (value: unknown): number | null => {
            if (typeof value === 'number') return Number.isFinite(value) ? value : null;
            if (typeof value === 'string' && value.trim() !== '') {
                const n = Number(value);
                return Number.isFinite(n) ? n : null;
            }
            return null;
        };
        const num = (v: unknown): number | undefined => {
            const n = toStrictNumber(v);
            return n !== null && n >= 0 ? n : undefined;
        };
        return raw.map((item: any) => {
            if (!item || typeof item !== 'object') return null;
            const timeNum = toStrictNumber(item.timeH);
            if (timeNum === null || timeNum < EVENT_TIME_H_MIN || timeNum > EVENT_TIME_H_MAX) return null;
            const valNum = num(item.concValue);
            const prolactin = num(item.prolactin);
            const alt = num(item.alt);
	            const ast = num(item.ast);
	            const potassium = num(item.potassium);
	            const lh = num(item.lh);
	            const fsh = num(item.fsh);
	            const hasMonitoring = prolactin !== undefined || alt !== undefined || ast !== undefined || potassium !== undefined || lh !== undefined || fsh !== undefined;
	            // Neither a hormone nor a monitoring reading: nothing to store.
	            if (valNum === undefined && !hasMonitoring) return null;
	            // Explicit flag wins; otherwise a record with no hormone value is
	            // monitoring-only by construction.
	            const monitoringOnly = item.monitoringOnly === true || valNum === undefined;
	            const unitVal = normalizeImportUnit(item.unit);
	            // Never infer from the unit: a missing/unknown analyte is the safe
	            // state, and calibration excludes it until the user confirms it.
	            const analyteVal = normalizeImportedAnalyte(item.analyte, monitoringOnly, {
	                ...opts,
	                unit: unitVal,
	            });
	            const prolactinUln = num(item.prolactinUln);
	            const altUln = num(item.altUln);
	            const lhUln = num(item.lhUln);
	            const fshUln = num(item.fshUln);
	            return {
	                id: importId(item.id),
	                timeH: timeNum,
	                // A monitoring-only record keeps the neutral placeholder the type
	                // requires; `monitoringOnly` is what tells readers to ignore it.
	                concValue: valNum ?? 0,
	                unit: unitVal,
	                ...(prolactin !== undefined ? { prolactin } : {}),
	                ...(prolactin !== undefined && prolactinUln !== undefined ? { prolactinUln } : {}),
	                ...(alt !== undefined ? { alt } : {}),
	                ...(alt !== undefined && altUln !== undefined ? { altUln } : {}),
	                ...(ast !== undefined ? { ast } : {}),
	                ...(potassium !== undefined ? { potassium } : {}),
	                ...(lh !== undefined ? { lh } : {}),
	                ...(lh !== undefined && lhUln !== undefined ? { lhUln } : {}),
	                ...(fsh !== undefined ? { fsh } : {}),
	                ...(fsh !== undefined && fshUln !== undefined ? { fshUln } : {}),
	                ...(monitoringOnly ? { monitoringOnly: true } : { analyte: analyteVal }),
	                updatedAt: keepStamp(item)
	            } as LabResult;
        }).filter((item): item is LabResult => item !== null);
    };

    const sanitizeImportedTemplates = (raw: any): DoseTemplate[] => {
        if (!Array.isArray(raw)) return [];
        if (raw.length > MAX_IMPORT_ENTRIES) throw new Error('Too many entries');
        return raw.map((item: any) => {
            if (!item || typeof item !== 'object') return null;
            const { name, route: rawRoute, ester: rawEster, doseMG, extras, createdAt } = item;
            const route = normalizeImportedRoute(rawRoute);
            const ester = normalizeImportedEster(rawEster);
            if (!route || !ester) return null;
            const doseNum = Number(doseMG);
            if (!Number.isFinite(doseNum) || doseNum < 0) return null;
            return {
                id: importId(item.id),
                name: typeof name === 'string' ? name : 'Template',
                route,
                ester,
                doseMG: doseNum,
                extras: importExtras(extras),
                createdAt: Number.isFinite(createdAt) ? createdAt : syncTimestamp(),
                updatedAt: keepStamp(item)
            } as DoseTemplate;
        }).filter((item): item is DoseTemplate => item !== null);
    };

    const processImportedData = (parsed: any, opts?: { legacyAnalyteFromUnit?: boolean }): boolean => {
        try {
            // Protocol §2: "a reader that does not understand a higher number should
            // refuse rather than guess." The check runs before any sanitiser, so a
            // file from a future version is refused whole instead of half-applied.
            // Two fields version this format: the root `version` (the flat era, the
            // protocol doc's §2) and `meta.version` (the multi-mode payload, currently
            // 3). An absent field is silence, not zero — foreign formats converted on
            // the way in carry neither.
            const NEWER_FILE = 'This backup was written by a newer version of the app — update the app, then import it again';
            const declaredMeta = Number(parsed?.meta?.version);
            if (Number.isFinite(declaredMeta) && declaredMeta > 3) throw new Error(NEWER_FILE);
            const declaredRoot = Number(parsed?.version);
            if (Number.isFinite(declaredRoot) && declaredRoot > 3) throw new Error(NEWER_FILE);
            let newEvents: DoseEvent[] = [];
            let newWeight: number | undefined = undefined;
            let newLabs: LabResult[] = [];
            let newTemplates: DoseTemplate[] = [];
            let newPkParams: PKCustomParams | undefined = undefined;
            // A backup writes `pkParams: null` to mean "this account has no custom
            // parameters" — the export states the field even when it is empty, so the
            // null is information, not the absence of it. `undefined` therefore has to
            // stay distinct from "the file says clear them": the first means the key
            // was not there, the second must actually clear.
            let pkParamsCleared = false;
            let importedOtherMode = false;
            // Which kinds the payload actually *speaks about*, tracked one by
            // one. A single "it had something for this mode" flag replaced all
            // three lists, so a file carrying only `events` — the shape a v1
            // export or a hand-written file often has — cleared the user's lab
            // results and templates as a side effect of importing doses.
            //
            // A present-but-empty array still means "none", so restoring a
            // backup with no labs still clears them. Only an absent key is
            // silence. The distinction matters more now that a replace-import
            // records what it drops as deletions: silence used to cost a wipe
            // this device might get back from another one, and would now cost
            // the same wipe on every device.
            const replaced = { events: false, labResults: false, doseTemplates: false, journal: false, quickDoses: false };
            let newJournal: JournalEntry[] = [];
            // Quick-dose buttons and the settings bag. Neither was read here at all,
            // so a backup that promised them restored nothing: the import reported
            // success over a file it had only half-applied.
            let newQuickDoses: QuickDose[] | undefined = undefined;
            let importedSettings: Record<string, unknown> | undefined = undefined;
            let importedSettingsAt = 0;

            // New multi-mode payload: { modes: { transfem: {...}, transmasc: {...} } }
            if (parsed && typeof parsed === 'object' && parsed.modes && typeof parsed.modes === 'object') {
                const modesBlock = parsed.modes as Record<string, any>;
                // Both modes are sanitised in full before anything is written — the
                // same shape applySyncedState uses. Sanitising the other mode's
                // journal only when its loop iteration reached it used to leave the
                // same iteration's events, labs and templates already written to the
                // store — tombstones for the pre-existing records included — when the
                // journal threw, and those tombstones would have propagated the
                // deletion to the cloud on the next sync.
                const sanitized = new Map<'transfem' | 'transmasc', {
                    block: Record<string, any>;
                    evs: DoseEvent[];
                    ls: LabResult[];
                    tmps: DoseTemplate[];
                    jour: JournalEntry[];
                }>();
                for (const m of ['transfem', 'transmasc'] as const) {
                    const block = modesBlock[m];
                    if (!block || typeof block !== 'object') continue;
                    sanitized.set(m, {
                        block,
                        evs: Array.isArray(block.events) ? sanitizeImportedEvents(block.events) : [],
                        ls: Array.isArray(block.labResults) ? sanitizeImportedLabResults(block.labResults, opts) : [],
                        tmps: Array.isArray(block.doseTemplates) ? sanitizeImportedTemplates(block.doseTemplates) : [],
                        jour: Array.isArray(block.journal) ? sanitizeJournalEntries(block.journal) : [],
                    });
                }
                for (const [m, s] of sanitized) {
                    if (m !== mode) continue;
                    if (Array.isArray(s.block.events)) { newEvents = s.evs; replaced.events = true; }
                    if (Array.isArray(s.block.labResults)) { newLabs = s.ls; replaced.labResults = true; }
                    if (Array.isArray(s.block.doseTemplates)) { newTemplates = s.tmps; replaced.doseTemplates = true; }
                    if (Array.isArray(s.block.journal)) { newJournal = s.jour; replaced.journal = true; }
                }
                // Write the other modes' data through the secure store — only after
                // every mode sanitised clean. Restored records are restamped with the
                // import time, so the merge can tell them from a copy that merely
                // predates its own deletion — see `reconcileReplacement`.
                for (const [m, s] of sanitized) {
                    if (m === mode) continue;
                    const stampNow = syncTimestamp();
                    if (Array.isArray(s.block.events)) {
                        const revived = reconcileReplacement(m, 'events', loadJSON<DoseEvent[]>(keyFor(m, 'events'), []), s.evs);
                        const out = s.evs.map(e => (revived.has(e.id) ? { ...e, updatedAt: stampNow } : e));
                        secureSet(keyFor(m, 'events'), JSON.stringify(out));
                        importedOtherMode = true;
                    }
                    if (Array.isArray(s.block.labResults)) {
                        const revived = reconcileReplacement(m, 'labResults', loadJSON<LabResult[]>(keyFor(m, 'lab-results'), []), s.ls);
                        const out = s.ls.map(r => (revived.has(r.id) ? { ...r, updatedAt: stampNow } : r));
                        secureSet(keyFor(m, 'lab-results'), JSON.stringify(out));
                        importedOtherMode = true;
                    }
                    if (Array.isArray(s.block.doseTemplates)) {
                        const revived = reconcileReplacement(m, 'doseTemplates', loadJSON<DoseTemplate[]>(keyFor(m, 'dose-templates'), []), s.tmps);
                        const out = s.tmps.map(r => (revived.has(r.id) ? { ...r, updatedAt: stampNow } : r));
                        secureSet(keyFor(m, 'dose-templates'), JSON.stringify(out));
                        importedOtherMode = true;
                    }
                    if (Array.isArray(s.block.journal)) {
                        const revived = reconcileReplacement(m, 'journal', loadJSON<JournalEntry[]>(keyFor(m, 'journal'), []), s.jour);
                        const out = s.jour.map(r => (revived.has(r.id) ? { ...r, updatedAt: stampNow } : r));
                        secureSet(keyFor(m, 'journal'), JSON.stringify(out));
                        importedOtherMode = true;
                    }
                    // The export writes both modes' quick doses, and the sync path
                    // installs both — the import used to read only the active block's,
                    // so a file restore on a device without cloud sync silently
                    // dropped the inactive mode's one-tap buttons.
                    if (Array.isArray(s.block.quickDoses)) {
                        const qds = sanitizeImportedQuickDoses(s.block.quickDoses);
                        const revived = reconcileReplacement(m, 'quickDoses', loadJSON<QuickDose[]>(keyFor(m, 'quick-doses'), []), qds);
                        const out = qds.map(r => (revived.has(r.id) ? { ...r, updatedAt: stampNow } : r));
                        secureSet(keyFor(m, 'quick-doses'), JSON.stringify(out));
                        importedOtherMode = true;
                    }
                }
                if (typeof parsed.weight === 'number' && Number.isFinite(parsed.weight) && parsed.weight > 0) {
                    newWeight = Math.min(BODY_WEIGHT_KG_MAX, Math.max(BODY_WEIGHT_KG_MIN, parsed.weight));
                }
                if (parsed.pkParams && typeof parsed.pkParams === 'object') {
                    newPkParams = sanitizePKParams(parsed.pkParams) ?? undefined;
                } else if (parsed.pkParams === null) {
                    // The export's way of saying "no custom parameters". Distinct from
                    // the key being absent, which means the file does not speak to it.
                    pkParamsCleared = true;
                }
                // The previous mode block's quick doses; the active mode's are taken
                // below so they go through the same replace path as the other kinds.
                const activeBlock = modesBlock[mode];
                if (activeBlock && Array.isArray(activeBlock.quickDoses)) {
                    newQuickDoses = sanitizeImportedQuickDoses(activeBlock.quickDoses);
                    replaced.quickDoses = true;
                }
            } else if (Array.isArray(parsed)) {
                newEvents = sanitizeImportedEvents(parsed);
                replaced.events = true;
            } else if (typeof parsed === 'object' && parsed !== null) {
                if (Array.isArray(parsed.events)) {
                    newEvents = sanitizeImportedEvents(parsed.events);
                    replaced.events = true;
                }
                if (typeof parsed.weight === 'number' && Number.isFinite(parsed.weight) && parsed.weight > 0) {
                    newWeight = Math.min(BODY_WEIGHT_KG_MAX, Math.max(BODY_WEIGHT_KG_MIN, parsed.weight));
                }
                if (Array.isArray(parsed.labResults)) {
                    newLabs = sanitizeImportedLabResults(parsed.labResults, opts);
                    replaced.labResults = true;
                }
                if (Array.isArray(parsed.doseTemplates)) {
                    newTemplates = sanitizeImportedTemplates(parsed.doseTemplates);
                    replaced.doseTemplates = true;
                }
                if (Array.isArray(parsed.journal)) {
                    newJournal = sanitizeJournalEntries(parsed.journal);
                    replaced.journal = true;
                }
                if (parsed.pkParams && typeof parsed.pkParams === 'object') {
                    newPkParams = sanitizePKParams(parsed.pkParams) ?? undefined;
                } else if (parsed.pkParams === null) {
                    pkParamsCleared = true;
                }
                // The settings bag travels at the payload root, not per mode. It was
                // never read here, so a restored backup kept the *importing* device's
                // preferences — HRT start date, calibration method, theme — which is
                // how two devices ended up disagreeing about the same account.
                if (parsed.appState && typeof parsed.appState === 'object' && parsed.appState.settings) {
                    importedSettings = parsed.appState.settings as Record<string, unknown>;
                    importedSettingsAt = Number(parsed.appState.settingsUpdatedAt) || Date.now();
                }
            }

            // v1 flat-format safety: if the payload contains items that belong to
            // the *other* HRT mode (T esters / T-unit labs), siphon them into that
            // mode's storage so they don't silently corrupt the active record.
            if (!('modes' in (parsed || {}))) {
                const otherMode: 'transfem' | 'transmasc' = mode === 'transmasc' ? 'transfem' : 'transmasc';
                const eventBelongs = (e: DoseEvent) =>
                    // Only a testosterone ester belongs to transmasc. Spironolactone
                    // is an anti-androgen and sits in a transfem regimen, so it must not
                    // be mistakable for a T record — which the bare `!isTestosteroneEster`
                    // test this replaces would have done if it had been written the other
                    // way round.
                    mode === 'transmasc' ? isTestosteroneEster(e.ester) : !isTestosteroneEster(e.ester);
                const keepEvs: DoseEvent[] = [];
                const otherEvs: DoseEvent[] = [];
                for (const e of newEvents) (eventBelongs(e) ? keepEvs : otherEvs).push(e);
                if (otherEvs.length) {
                    const existing = loadJSON<DoseEvent[]>(keyFor(otherMode, 'events'), []);
                    const existingIds = new Set(existing.map(x => x.id));
                    forgetDeletions('events', otherEvs.map(e => e.id), otherMode);
                    secureSet(
                        keyFor(otherMode, 'events'),
                        JSON.stringify([...existing, ...otherEvs.filter(e => !existingIds.has(e.id))])
                    );
                    importedOtherMode = true;
                    newEvents = keepEvs;
                }
                const labBelongs = (l: LabResult) =>
                    l.monitoringOnly || (l.analyte !== 'E2' && l.analyte !== 'T')
                        ? true
                        : (mode === 'transmasc' ? isTestosteroneLab(l) : isEstradiolLab(l));
                const keepLs: LabResult[] = [];
                const otherLs: LabResult[] = [];
                for (const l of newLabs) (labBelongs(l) ? keepLs : otherLs).push(l);
                if (otherLs.length) {
                    const existing = loadJSON<LabResult[]>(keyFor(otherMode, 'lab-results'), []);
                    const existingIds = new Set(existing.map(x => x.id));
                    forgetDeletions('labResults', otherLs.map(l => l.id), otherMode);
                    secureSet(
                        keyFor(otherMode, 'lab-results'),
                        JSON.stringify([...existing, ...otherLs.filter(l => !existingIds.has(l.id))])
                    );
                    importedOtherMode = true;
                    newLabs = keepLs;
                }
            }

            if (!importedOtherMode && !newEvents.length && !newWeight && !newLabs.length && !newTemplates.length && !newJournal.length && !newPkParams) throw new Error('No valid entries');

            // A replace-import states the whole set for each kind it mentions,
            // so anything it drops from one is a deletion. Recording it is what
            // stops the next sync from pulling the dropped records straight back
            // out of the cloud — which would make "restore this backup" a no-op.
            // A restored record is restamped as an edit at the import time. Without
            // that it keeps its original stamp from the backup, which is older than
            // the deletion it is undoing — and the merge would drop it again, which is
            // the "the import said it worked and then the records vanished" report.
            const replaceNow = syncTimestamp();
            if (replaced.events) {
                const revived = reconcileReplacement(mode, 'events', events, newEvents);
                setEvents(newEvents.map(e => (revived.has(e.id) ? { ...e, updatedAt: replaceNow } : e)));
            }
            if (replaced.labResults) {
                const revived = reconcileReplacement(mode, 'labResults', labResults, newLabs);
                setLabResults(newLabs.map(r => (revived.has(r.id) ? { ...r, updatedAt: replaceNow } : r)));
            }
            if (replaced.doseTemplates) {
                const revived = reconcileReplacement(mode, 'doseTemplates', doseTemplates, newTemplates);
                setDoseTemplates(newTemplates.map(r => (revived.has(r.id) ? { ...r, updatedAt: replaceNow } : r)));
            }
            if (replaced.journal) {
                const revived = reconcileReplacement(mode, 'journal', journal, newJournal);
                setJournal(newJournal.map(r => (revived.has(r.id) ? { ...r, updatedAt: replaceNow } : r)));
            }
            if (replaced.quickDoses && newQuickDoses) {
                const revived = reconcileReplacement(mode, 'quickDoses', quickDoses, newQuickDoses);
                setQuickDoses(newQuickDoses.map(r => (revived.has(r.id) ? { ...r, updatedAt: replaceNow } : r)));
            }
            if (newWeight !== undefined) setWeight(newWeight);
            if (newPkParams !== undefined) setPkParams(newPkParams);
            // Only when the file actually said so: an absent `pkParams` key must not
            // wipe parameters the user set on this device.
            else if (pkParamsCleared) clearPkParams();
            // Last, so the settings the file carries are the ones left in force. Applied
            // through the same path a synced payload uses, so the contexts that own
            // them are told — writing storage alone would leave the screen as it was.
            if (importedSettings) applyAppSettings(importedSettings as any, importedSettingsAt);

            showDialog('alert', t('drawer.import_success'));
            return true;
        } catch (err) {
            console.error(err);
            showDialog('alert', t('drawer.import_error'));
            return false;
        }
    };

    const countInvalidImport = (parsed: any, opts?: { legacyAnalyteFromUnit?: boolean }): number => {
        let rejected = 0;
        const count = (rows: unknown, sanitize: (input: unknown) => unknown[]) => {
            if (Array.isArray(rows)) rejected += rows.length - sanitize(rows).length;
        };
        const inspect = (block: any) => {
            if (!block || typeof block !== 'object') return;
            count(block.events, sanitizeImportedEvents);
            count(block.labResults, rows => sanitizeImportedLabResults(rows, opts));
            count(block.doseTemplates, sanitizeImportedTemplates);
            count(block.journal, sanitizeJournalEntries);
            count(block.quickDoses, sanitizeImportedQuickDoses);
        };
        if (Array.isArray(parsed)) count(parsed, sanitizeImportedEvents);
        else if (parsed?.modes && typeof parsed.modes === 'object') {
            inspect(parsed.modes.transfem);
            inspect(parsed.modes.transmasc);
        } else inspect(parsed);
        return rejected;
    };

    const countRepairableImport = (parsed: any, opts?: { legacyAnalyteFromUnit?: boolean }): number => {
        let total = 0;
        const checkBlock = (block: any, m: 'transfem' | 'transmasc') => {
            if (!block || typeof block !== 'object') return;
            const curEvs = m === mode ? events : loadJSON<DoseEvent[]>(keyFor(m, 'events'), []);
            const curLs = m === mode ? labResults : loadJSON<LabResult[]>(keyFor(m, 'lab-results'), []);
            const curTmps = m === mode ? doseTemplates : loadJSON<DoseTemplate[]>(keyFor(m, 'dose-templates'), []);
            const curQds = m === mode ? quickDoses : loadJSON<QuickDose[]>(keyFor(m, 'quick-doses'), []);
            if (Array.isArray(block.events)) total += countRepairableRecords(sanitizeImportedEvents(block.events), curEvs);
            if (Array.isArray(block.labResults)) total += countRepairableRecords(sanitizeImportedLabResults(block.labResults, opts), curLs);
            if (Array.isArray(block.doseTemplates)) total += countRepairableRecords(sanitizeImportedTemplates(block.doseTemplates), curTmps);
            if (Array.isArray(block.quickDoses)) total += countRepairableRecords(sanitizeImportedQuickDoses(block.quickDoses), curQds);
        };
        const checkFlat = (evsRaw: unknown, labsRaw: unknown, tmpsRaw: unknown, qdsRaw: unknown) => {
            const otherMode: 'transfem' | 'transmasc' = mode === 'transmasc' ? 'transfem' : 'transmasc';
            if (Array.isArray(evsRaw)) {
                const evs = sanitizeImportedEvents(evsRaw);
                const keep: DoseEvent[] = [];
                const other: DoseEvent[] = [];
                for (const e of evs) ((mode === 'transmasc' ? isTestosteroneEster(e.ester) : !isTestosteroneEster(e.ester)) ? keep : other).push(e);
                total += countRepairableRecords(keep, events);
                if (other.length) total += countRepairableRecords(other, loadJSON<DoseEvent[]>(keyFor(otherMode, 'events'), []));
            }
            if (Array.isArray(labsRaw)) {
                const ls = sanitizeImportedLabResults(labsRaw, opts);
                const keep: LabResult[] = [];
                const other: LabResult[] = [];
                for (const l of ls) (((l.monitoringOnly || (l.analyte !== 'E2' && l.analyte !== 'T')) ? true : (mode === 'transmasc' ? isTestosteroneLab(l) : isEstradiolLab(l))) ? keep : other).push(l);
                total += countRepairableRecords(keep, labResults);
                if (other.length) total += countRepairableRecords(other, loadJSON<LabResult[]>(keyFor(otherMode, 'lab-results'), []));
            }
            if (Array.isArray(tmpsRaw)) total += countRepairableRecords(sanitizeImportedTemplates(tmpsRaw), doseTemplates);
            if (Array.isArray(qdsRaw)) total += countRepairableRecords(sanitizeImportedQuickDoses(qdsRaw), quickDoses);
        };
        if (Array.isArray(parsed)) {
            checkFlat(parsed, undefined, undefined, undefined);
        } else if (parsed?.modes && typeof parsed.modes === 'object') {
            checkBlock(parsed.modes.transfem, 'transfem');
            checkBlock(parsed.modes.transmasc, 'transmasc');
        } else if (parsed && typeof parsed === 'object') {
            checkFlat(parsed.events, parsed.labResults, parsed.doseTemplates, parsed.quickDoses);
        }
        return total;
    };

    const mergeImportedData = (parsed: any, opts?: { legacyAnalyteFromUnit?: boolean; updateExisting?: boolean }): boolean => {
        let mayHaveWritten = false;
        try {
            const metaVersion = Number(parsed?.meta?.version), rootVersion = Number(parsed?.version);
            if ((Number.isFinite(metaVersion) && metaVersion > 3) || (Number.isFinite(rootVersion) && rootVersion > 3)) throw new Error('Unsupported backup version');
            const invalid = countInvalidImport(parsed, opts);
            if (invalid > 0) {
                showDialog('alert', t('import.invalid_records').replace('{n}', String(invalid)));
                return false;
            }
            if (parsed?.modes && typeof parsed.modes === 'object') {
                for (const m of ['transfem', 'transmasc'] as const) {
                    const block = parsed.modes[m];
                    if (!block || typeof block !== 'object') continue;
                    if (Array.isArray(block.events)) sanitizeImportedEvents(block.events);
                    if (Array.isArray(block.labResults)) sanitizeImportedLabResults(block.labResults, opts);
                    if (Array.isArray(block.doseTemplates)) sanitizeImportedTemplates(block.doseTemplates);
                    if (Array.isArray(block.journal)) sanitizeJournalEntries(block.journal);
                    if (Array.isArray(block.quickDoses)) sanitizeImportedQuickDoses(block.quickDoses);
                }
            }
            // Which added records may be restamped is a data-safety rule, not a
            // detail of this function — see `importedAdditions`. Tombstones are read
            // by each caller *before* `forgetDeletions` clears them.
            const added = <T extends { id: string }>(
                incoming: T[],
                existing: T[],
                tombstones: Readonly<Record<string, number>>,
            ): T[] => importedAdditions(incoming, existing, tombstones);
            let incomingEvents: DoseEvent[] = [];
            let incomingLabs: LabResult[] = [];
            let incomingTemplates: DoseTemplate[] = [];
            let incomingJournal: JournalEntry[] = [];
            let incomingQuickDoses: QuickDose[] = [];
            let mergedOther = 0;
            let hadOther = false;

            if (parsed && typeof parsed === 'object' && parsed.modes && typeof parsed.modes === 'object') {
                const modesBlock = parsed.modes as Record<string, any>;
                for (const m of ['transfem', 'transmasc'] as const) {
                    const block = modesBlock[m];
                    if (!block || typeof block !== 'object') continue;
                    const evs = Array.isArray(block.events) ? sanitizeImportedEvents(block.events) : [];
                    const ls = Array.isArray(block.labResults) ? sanitizeImportedLabResults(block.labResults, opts) : [];
                    const tmps = Array.isArray(block.doseTemplates) ? sanitizeImportedTemplates(block.doseTemplates) : [];
                    if (m === mode) {
                        incomingEvents = evs;
                        incomingLabs = ls;
                        incomingTemplates = tmps;
                        if (Array.isArray(block.journal)) incomingJournal = sanitizeJournalEntries(block.journal);
                        if (Array.isArray(block.quickDoses)) incomingQuickDoses = sanitizeImportedQuickDoses(block.quickDoses);
                    } else {
                        // Merge into the other mode's localStorage directly.
                        const existingEvs = loadJSON<DoseEvent[]>(keyFor(m, 'events'), []);
                        const existingLs = loadJSON<LabResult[]>(keyFor(m, 'lab-results'), []);
                        const existingTmps = loadJSON<DoseTemplate[]>(keyFor(m, 'dose-templates'), []);
                        const existingJour = loadJSON<JournalEntry[]>(keyFor(m, 'journal'), []);
                        const existingQuick = loadJSON<QuickDose[]>(keyFor(m, 'quick-doses'), []);
                        // Before `forgetDeletions` below, which is what decides a
                        // revived record's stamp.
                        const deleted = readTombstones(m);
                        const repair = Boolean(opts?.updateExisting);
                        const mergeList = <T extends { id: string }>(inc: T[], cur: T[], tombs: Readonly<Record<string, number>>) => {
                            const rep = repair ? importedRepairs(inc, cur) : { next: cur, repaired: 0 };
                            const newOnes = added(inc, rep.next, tombs);
                            return { next: newOnes.length ? [...rep.next, ...newOnes] : rep.next, changed: rep.repaired + newOnes.length };
                        };
                        const evRes = mergeList(evs, existingEvs, deleted.events);
                        const labRes = mergeList(ls, existingLs, deleted.labResults);
                        const tmpRes = mergeList(tmps, existingTmps, deleted.doseTemplates);
                        const jour = Array.isArray(block.journal) ? sanitizeJournalEntries(block.journal) : [];
                        const newJour = added(jour, existingJour, deleted.journal);
                        const jourRes = { next: newJour.length ? [...existingJour, ...newJour] : existingJour, changed: newJour.length };
                        const qds = Array.isArray(block.quickDoses) ? sanitizeImportedQuickDoses(block.quickDoses) : [];
                        const qdRes = mergeList(qds, existingQuick, deleted.quickDoses);
                        hadOther ||= Boolean(evs.length || ls.length || tmps.length || jour.length || qds.length);
                        // An explicit merge is the user asking for these records
                        // back, so any tombstone standing in the way goes.
                        mayHaveWritten = true;
                        forgetDeletions('events', evs.map(e => e.id), m);
                        forgetDeletions('labResults', ls.map(l => l.id), m);
                        forgetDeletions('doseTemplates', tmps.map(tm => tm.id), m);
                        forgetDeletions('journal', jour.map(j => j.id), m);
                        forgetDeletions('quickDoses', qds.map(q => q.id), m);
                        if (evRes.changed) secureSet(keyFor(m, 'events'), JSON.stringify(evRes.next));
                        if (labRes.changed) secureSet(keyFor(m, 'lab-results'), JSON.stringify(labRes.next));
                        if (tmpRes.changed) secureSet(keyFor(m, 'dose-templates'), JSON.stringify(tmpRes.next));
                        if (jourRes.changed) secureSet(keyFor(m, 'journal'), JSON.stringify(jourRes.next));
                        if (qdRes.changed) secureSet(keyFor(m, 'quick-doses'), JSON.stringify(qdRes.next));
                        mergedOther += evRes.changed + labRes.changed + tmpRes.changed + jourRes.changed + qdRes.changed;
                    }
                }
            } else if (Array.isArray(parsed)) {
                incomingEvents = sanitizeImportedEvents(parsed);
            } else if (typeof parsed === 'object' && parsed !== null) {
                if (Array.isArray(parsed.events)) incomingEvents = sanitizeImportedEvents(parsed.events);
                if (Array.isArray(parsed.labResults)) incomingLabs = sanitizeImportedLabResults(parsed.labResults, opts);
                if (Array.isArray(parsed.doseTemplates)) incomingTemplates = sanitizeImportedTemplates(parsed.doseTemplates);
                if (Array.isArray(parsed.journal)) incomingJournal = sanitizeJournalEntries(parsed.journal);
                if (Array.isArray(parsed.quickDoses)) incomingQuickDoses = sanitizeImportedQuickDoses(parsed.quickDoses);
            }

            // v1 flat-format safety (merge): siphon wrong-mode events *and labs*
            // into the other mode's store so a transfem backup merged from
            // transmasc mode doesn't contaminate the transmasc record.
            if (!('modes' in (parsed || {}))) {
                const otherMode: 'transfem' | 'transmasc' = mode === 'transmasc' ? 'transfem' : 'transmasc';
                const eventBelongs = (e: DoseEvent) =>
                    // Only a testosterone ester belongs to transmasc. Spironolactone
                    // is an anti-androgen and sits in a transfem regimen, so it must not
                    // be mistakable for a T record — which the bare `!isTestosteroneEster`
                    // test this replaces would have done if it had been written the other
                    // way round.
                    mode === 'transmasc' ? isTestosteroneEster(e.ester) : !isTestosteroneEster(e.ester);
                const keepEvs: DoseEvent[] = [];
                const otherEvs: DoseEvent[] = [];
                for (const e of incomingEvents) (eventBelongs(e) ? keepEvs : otherEvs).push(e);
                if (otherEvs.length) {
                    mayHaveWritten = true;
                    const existing = loadJSON<DoseEvent[]>(keyFor(otherMode, 'events'), []);
                    const rep = opts?.updateExisting ? importedRepairs(otherEvs, existing) : { next: existing, repaired: 0 };
                    const newOnes = added(otherEvs, rep.next, readTombstones(otherMode).events);
                    hadOther = true;
                    forgetDeletions('events', otherEvs.map(e => e.id), otherMode);
                    if (rep.repaired > 0 || newOnes.length > 0) {
                        const next = newOnes.length ? [...rep.next, ...newOnes] : rep.next;
                        secureSet(keyFor(otherMode, 'events'), JSON.stringify(next));
                        mergedOther += rep.repaired + newOnes.length;
                    }
                    incomingEvents = keepEvs;
                }
                const labBelongs = (l: LabResult) =>
                    l.monitoringOnly || (l.analyte !== 'E2' && l.analyte !== 'T')
                        ? true
                        : (mode === 'transmasc' ? isTestosteroneLab(l) : isEstradiolLab(l));
                const keepLs: LabResult[] = [];
                const otherLs: LabResult[] = [];
                for (const l of incomingLabs) (labBelongs(l) ? keepLs : otherLs).push(l);
                if (otherLs.length) {
                    mayHaveWritten = true;
                    const existing = loadJSON<LabResult[]>(keyFor(otherMode, 'lab-results'), []);
                    const rep = opts?.updateExisting ? importedRepairs(otherLs, existing) : { next: existing, repaired: 0 };
                    const newOnes = added(otherLs, rep.next, readTombstones(otherMode).labResults);
                    hadOther = true;
                    forgetDeletions('labResults', otherLs.map(l => l.id), otherMode);
                    if (rep.repaired > 0 || newOnes.length > 0) {
                        const next = newOnes.length ? [...rep.next, ...newOnes] : rep.next;
                        secureSet(keyFor(otherMode, 'lab-results'), JSON.stringify(next));
                        mergedOther += rep.repaired + newOnes.length;
                    }
                    incomingLabs = keepLs;
                }
            }

            if (!hadOther && !incomingEvents.length && !incomingLabs.length && !incomingTemplates.length && !incomingJournal.length && !incomingQuickDoses.length) throw new Error('No valid entries');

            let merged = mergedOther;

            // The stamps a revival needs, read before `forgetDeletions` clears them.
            const deleted = readTombstones(mode);

            // Compute diffs synchronously against current state so the count is
            // available immediately when showDialog is called (setter callbacks
            // are invoked asynchronously by React and would not update `merged`
            // in time).
            const repair = Boolean(opts?.updateExisting);

            if (incomingEvents.length > 0) {
                mayHaveWritten = true;
                const rep = repair ? importedRepairs(incomingEvents, events) : { next: events, repaired: 0 };
                const newOnes = added(incomingEvents, rep.next, deleted.events);
                merged += rep.repaired + newOnes.length;
                forgetDeletions('events', incomingEvents.map(e => e.id));
                if (rep.repaired > 0 || newOnes.length > 0) {
                    setEvents(prev => {
                        const r = repair ? importedRepairs(incomingEvents, prev) : { next: prev, repaired: 0 };
                        const add = added(incomingEvents, r.next, deleted.events);
                        return add.length > 0 ? [...r.next, ...add] : r.next;
                    });
                }
            }

            if (incomingLabs.length > 0) {
                mayHaveWritten = true;
                const rep = repair ? importedRepairs(incomingLabs, labResults) : { next: labResults, repaired: 0 };
                const newOnes = added(incomingLabs, rep.next, deleted.labResults);
                merged += rep.repaired + newOnes.length;
                forgetDeletions('labResults', incomingLabs.map(r => r.id));
                if (rep.repaired > 0 || newOnes.length > 0) {
                    setLabResults(prev => {
                        const r = repair ? importedRepairs(incomingLabs, prev) : { next: prev, repaired: 0 };
                        const add = added(incomingLabs, r.next, deleted.labResults);
                        return add.length > 0 ? [...r.next, ...add] : r.next;
                    });
                }
            }

            if (incomingTemplates.length > 0) {
                mayHaveWritten = true;
                const rep = repair ? importedRepairs(incomingTemplates, doseTemplates) : { next: doseTemplates, repaired: 0 };
                const newOnes = added(incomingTemplates, rep.next, deleted.doseTemplates);
                merged += rep.repaired + newOnes.length;
                forgetDeletions('doseTemplates', incomingTemplates.map(t => t.id));
                if (rep.repaired > 0 || newOnes.length > 0) {
                    setDoseTemplates(prev => {
                        const r = repair ? importedRepairs(incomingTemplates, prev) : { next: prev, repaired: 0 };
                        const add = added(incomingTemplates, r.next, deleted.doseTemplates);
                        return add.length > 0 ? [...r.next, ...add] : r.next;
                    });
                }
            }

            if (incomingJournal.length > 0) {
                mayHaveWritten = true;
                const newOnes = added(incomingJournal, journal, deleted.journal);
                merged += newOnes.length;
                forgetDeletions('journal', incomingJournal.map(e => e.id));
                if (newOnes.length > 0) setJournal(prev => [...prev, ...newOnes]);
            }

            if (incomingQuickDoses.length > 0) {
                mayHaveWritten = true;
                const rep = repair ? importedRepairs(incomingQuickDoses, quickDoses) : { next: quickDoses, repaired: 0 };
                const newOnes = added(incomingQuickDoses, rep.next, deleted.quickDoses);
                merged += rep.repaired + newOnes.length;
                forgetDeletions('quickDoses', incomingQuickDoses.map(q => q.id));
                if (rep.repaired > 0 || newOnes.length > 0) {
                    setQuickDoses(prev => {
                        const r = repair ? importedRepairs(incomingQuickDoses, prev) : { next: prev, repaired: 0 };
                        const add = added(incomingQuickDoses, r.next, deleted.quickDoses);
                        return add.length > 0 ? [...r.next, ...add] : r.next;
                    });
                }
            }
            // Inactive-mode data lives in storage and is not in the active records
            // fingerprint, so report a genuine change to the sync scheduler.
            if (mergedOther > 0) setInactiveImportRevision(n => n + 1);
            showDialog('alert', (t('account.merge_success') as string).replace('{n}', String(merged)));
            return true;
        } catch (err) {
            console.error(err);
            showDialog('alert', t(mayHaveWritten ? 'import.merge_partial' : 'account.merge_failed'));
            return false;
        }
    };

    const buildExportPayload = () => {
        const readMode = (m: 'transfem' | 'transmasc') => ({
            events: loadJSON<DoseEvent[]>(keyFor(m, 'events'), []),
            labResults: loadJSON<LabResult[]>(keyFor(m, 'lab-results'), []),
            doseTemplates: loadJSON<DoseTemplate[]>(keyFor(m, 'dose-templates'), []),
            quickDoses: loadJSON<QuickDose[]>(keyFor(m, 'quick-doses'), []),
            journal: loadJSON<JournalEntry[]>(keyFor(m, 'journal'), []),
            deletions: readTombstones(m),
        });
        const modes = {
            transfem: readMode('transfem'),
            transmasc: readMode('transmasc'),
        };
        // Overlay current in-memory state for the active mode.
        modes[mode] = {
            events, labResults, doseTemplates, quickDoses, journal,
            deletions: readTombstones(mode),
        };
        // The plan travels only when this device has an opinion: a plan, or the user's
        // own clear. An empty list alone is "nothing to say" — sending it as
        // `medPlan: []` made every device that had never held a plan a deletion
        // candidate for the account's copy.
        const plan = readMedPlanState();
        const planFields = plan.plans.length > 0 || plan.clearedAt > 0
            ? { medPlan: plan.plans, medPlanUpdatedAt: plan.updatedAt, medPlanClearedAt: plan.clearedAt }
            : {};

        return {
            /**
             * The protocol identifier, so a reader knows what it is holding without
             * guessing from the shape.
             *
             * `meta.version` already versions the payload, but a version number is
             * only meaningful to something that already knows it is looking at this
             * format — and the import path has to decide that *before* it can trust
             * the version. It also has to tell our file apart from Oyama's, which this
             * app was forked from and which writes a v2 with the same `meta`/`modes`
             * keys; shape-sniffing cannot separate them, and a misread is silent. See
             * docs/hrt-import-export-protocol.md.
             */
            format: 'kira-hrt',
            // 3 adds the journal collection to each mode block.
            meta: { version: 3, exportedAt: new Date().toISOString() },
            mode,
            weight,
            // Last-write stamps for the two values sync can't merge per record.
            // Missing on payloads written before sync existed, which is exactly
            // how they should lose to a stamped one.
            weightUpdatedAt: Number(secureGet(sharedKey('weight-at'))) || undefined,
            modes,
            // Flat v1-compatible fields mirror the currently active mode.
            events,
            labResults,
            doseTemplates,
            // PK parameter overrides. Explicitly `null` when the user cleared
            // them — omitting the key would read as "this payload says nothing
            // about PK params", and the cleared state would never propagate.
            pkParams: pkParams ?? null,
            pkParamsUpdatedAt: Number(secureGet(sharedKey('pk-params-at'))) || undefined,
            // The medication plan (用药方案) as a synced scalar, next to weight and PK
            // overrides. It lives in its own account-scoped key (see medPlan.ts), read
            // here through the module so the scope and the value cannot disagree; the
            // stamp makes the merge's last-write-wins work across devices, and the
            // clear marker is what lets an empty plan mean "the user removed it"
            // rather than "this device has never heard of one".
            ...planFields,
            // App-only collections. The Core stores this verbatim in
            // `user_settings.app_state` and is the *only* place templates and
            // quick doses persist — it does not read them out of `modes` — so
            // omitting this key silently dropped them on every Core sync. The
            // calibration settings ride along for the same reason: they are
            // account-scoped, and nothing else moves them between devices.
            appState: {
                modes: {
                    transfem: {
                        doseTemplates: modes.transfem.doseTemplates,
                        quickDoses: modes.transfem.quickDoses,
                    },
                    transmasc: {
                        doseTemplates: modes.transmasc.doseTemplates,
                        quickDoses: modes.transmasc.quickDoses,
                    },
                },
                settings: {
                    ...readAppSettings(),
                    last_known_timezone: secureGet(sharedKey('last-known-timezone')) ?? undefined,
                    calMethod: calibrationMethod,
                    calHistoryMode: calibrationHistoryMode,
                    calRouteIsolation: calibrationRouteIsolation,
                    aaChartMode,
                    // The re-check intervals ride the settings bag, so changing one
                    // on this device reaches the next one. Always present rather than
                    // omitted at the default, so resetting an interval to the default
                    // propagates instead of leaving the other device customized.
                    recheckIntervals: JSON.stringify(recheckIntervals),
                    ocrModelTier,
                    pkEngine,
                    // Explicit empty string propagates a user-initiated clear, while
                    // never-answered devices that have never touched settings still
                    // defer to a stamped remote date via `appSettingsUpdatedAt`.
                    hrtStartDate: hrtStartDate || '',
                    // Always present, like the re-check intervals above: a cutoff put
                    // back to the default has to propagate as 240 rather than vanish,
                    // or the other device keeps the customized value it adopted.
                    doseDayCutoff: String(doseDayCutoff),
                },
                // The stamp lives inside the blob because `appState` is the only
                // part the Core stores verbatim — a sibling top-level field would
                // be dropped on the way in and read back as "never edited".
                settingsUpdatedAt: appSettingsStamp() || undefined,
            },
        };
    };

    /**
     * Install the result of a cloud sync. Deliberately silent: this runs on its
     * own schedule, not because anyone pressed anything, and a dialog for it
     * would fire at arbitrary moments.
     *
     * Records go through the same sanitisers as a file import — the payload has
     * made a round trip through storage this device does not control, and the
     * import limits (entry ceiling, field validation, timestamp range) are the
     * reason a malformed one can't wedge the simulation.
     */
    /**
     * Sanitize an import payload before overwrite-mode cloud restore (`POST /api/restore`),
     * ensuring every record carries a valid ID and normalized fields so `payloadToDocs`
     * never silently drops legacy/flat records that omit `id`.
     */
    const sanitizeImportForOverwrite = (
        parsed: any,
        opts?: { legacyAnalyteFromUnit?: boolean },
    ): unknown => {
        if (Array.isArray(parsed)) {
            return { events: sanitizeImportedEvents(parsed) };
        }
        if (!parsed || typeof parsed !== 'object') return parsed;
        if (parsed.modes && typeof parsed.modes === 'object' && !Array.isArray(parsed.modes)) {
            const nextModes: Record<string, any> = {};
            for (const m of MODE_KEYS) {
                const block = parsed.modes[m];
                if (!block || typeof block !== 'object') continue;
                nextModes[m] = {
                    ...block,
                    ...(Array.isArray(block.events) ? { events: sanitizeImportedEvents(block.events) } : {}),
                    ...(Array.isArray(block.labResults) ? { labResults: sanitizeImportedLabResults(block.labResults, opts) } : {}),
                    ...(Array.isArray(block.doseTemplates) ? { doseTemplates: sanitizeImportedTemplates(block.doseTemplates) } : {}),
                    ...(Array.isArray(block.journal) ? { journal: sanitizeJournalEntries(block.journal) } : {}),
                    ...(Array.isArray(block.quickDoses) ? { quickDoses: sanitizeImportedQuickDoses(block.quickDoses) } : {}),
                };
            }
            return { ...parsed, modes: nextModes };
        }
        return {
            ...parsed,
            ...(Array.isArray(parsed.events) ? { events: sanitizeImportedEvents(parsed.events) } : {}),
            ...(Array.isArray(parsed.labResults) ? { labResults: sanitizeImportedLabResults(parsed.labResults, opts) } : {}),
            ...(Array.isArray(parsed.doseTemplates) ? { doseTemplates: sanitizeImportedTemplates(parsed.doseTemplates) } : {}),
            ...(Array.isArray(parsed.journal) ? { journal: sanitizeJournalEntries(parsed.journal) } : {}),
            ...(Array.isArray(parsed.quickDoses) ? { quickDoses: sanitizeImportedQuickDoses(parsed.quickDoses) } : {}),
        };
    };

    const applySyncedState = (state: SyncState, opts?: { replace?: boolean }): void => {
        // Sanitise both modes up front: the sanitisers throw on an oversized
        // payload, and doing that halfway through the writes would leave one
        // mode updated and the other not.
        const clean = MODE_KEYS.map(m => ({
            m,
            events: sanitizeImportedEvents(state.modes[m].events),
            // Classify a legacy row *before* the sanitiser, which would otherwise
            // stamp a server copy with no analyte field as an explicit `unknown` and
            // hide it from the one-time rescue above.
            labResults: sanitizeImportedLabResults(backfillLegacyLabAnalyte(state.modes[m].labResults ?? []).labs),
            doseTemplates: sanitizeImportedTemplates(state.modes[m].doseTemplates),
            quickDoses: state.modes[m].quickDoses ?? [],
            journal: sanitizeJournalEntries(state.modes[m].journal ?? []),
            deletions: state.modes[m].deletions,
        }));

        for (const block of clean) {
            writeTombstones(block.m, block.deletions);
            secureSet(keyFor(block.m, 'events'), JSON.stringify(block.events));
            secureSet(keyFor(block.m, 'lab-results'), JSON.stringify(block.labResults));
            secureSet(keyFor(block.m, 'dose-templates'), JSON.stringify(block.doseTemplates));
            secureSet(keyFor(block.m, 'quick-doses'), JSON.stringify(block.quickDoses));
            secureSet(keyFor(block.m, 'journal'), JSON.stringify(block.journal));
            if (block.m === mode) {
                setEvents(block.events);
                setLabResults(block.labResults);
                setDoseTemplates(block.doseTemplates);
                setQuickDoses(block.quickDoses);
                setJournal(block.journal);
            }
        }

        // App-only settings, including whichever ones the merge decided this
        // device should adopt. Writing the storage keys is only half of it — the
        // contexts that own them have to be told, or the theme on screen stays
        // the one this device booted with until the next reload.
        if (state.appSettings) {
            const { calMethod, calHistoryMode, calRouteIsolation, aaChartMode, hrtStartDate, recheckIntervals, ocrModelTier, last_known_timezone, pkEngine: syncedPkEngine, doseDayCutoff: syncedDoseDayCutoff, ...global } = state.appSettings;
            // The merge's stamp is handed to `applyAppSettings` so this device
            // records the account's settings as *adopted*, not as an edit of its
            // own — otherwise it would immediately look newer and push the same
            // values straight back.
            applyAppSettings(global, state.appSettingsUpdatedAt);
            if (last_known_timezone) secureSet(sharedKey('last-known-timezone'), last_known_timezone);
            if (calMethod) {
                const normalized = normalizeCalibrationMethod(calMethod);
                setCalibrationMethodState(normalized);
                secureSet(sharedKey('cal-method'), normalized);
            }
            if (calHistoryMode) {
                const normalized: CalibrationHistoryMode = calHistoryMode === 'forward' ? 'forward' : 'retrospective';
                setCalibrationHistoryModeState(normalized);
                secureSet(sharedKey('cal-history-mode'), normalized);
            }
            if (typeof calRouteIsolation === 'boolean') {
                setCalibrationRouteIsolationState(calRouteIsolation);
                secureSet(sharedKey('cal-route-isolation'), calRouteIsolation ? 'true' : 'false');
            }
            if (aaChartMode) {
                const normalized = normalizeAntiandrogenChartMode(aaChartMode);
                setAaChartModeState(normalized);
                secureSet(sharedKey('aa-chart'), normalized);
            }
            // On the raw setter, not `setDoseDayCutoff`, for the same reason the
            // re-check intervals below are: adopting the account's value must not
            // stamp it as an edit made on this device.
            if (syncedDoseDayCutoff !== undefined) {
                const normalized = normalizeDoseDayCutoff(syncedDoseDayCutoff);
                setDoseDayCutoffState(normalized);
                secureSet(sharedKey('dose-day-cutoff'), String(normalized));
            }
            // Set on the raw setter, not `setRecheckIntervals`: adopting the
            // account's value must not stamp it as this device's edit.
            if (recheckIntervals !== undefined) {
                const normalized = normalizeRecheckIntervals(recheckIntervals);
                setRecheckIntervalsState(normalized);
                try { secureSet(sharedKey('recheck-intervals'), JSON.stringify(normalized)); } catch { /* private mode */ }
            }
            if (ocrModelTier !== undefined) {
                const normalized = normalizeOcrModelTier(ocrModelTier);
                setOcrModelTierState(normalized);
                try { secureSet(sharedKey('ocr-model-tier'), normalized); } catch { /* private mode */ }
            }
            // Raw setter again: the engine choice follows the account, so adopting it
            // must not look like this device's own edit and bounce back.
            if (syncedPkEngine !== undefined) {
                const normalized = normalizePkEngine(syncedPkEngine);
                setPkEngineState(normalized);
                try { secureSet(sharedKey('pk-engine'), normalized); } catch { /* private mode */ }
            }
            // Set on the raw setters, not `setHrtStartDate`: adopting the
            // account's value must not stamp it as this device's edit.
            if (hrtStartDate !== undefined) {
                const normalized = normalizeHrtStartDate(hrtStartDate) ?? '';
                setHrtStartDateState(normalized);
                if (normalized) secureSet(sharedKey('hrt-start'), normalized);
                else secureRemove(sharedKey('hrt-start'));
            }
        }

        // Scalars keep the winning side's stamp rather than being restamped
        // "now" — restamping would make every sync look like a fresh local edit
        // and let a stale value beat a newer one on the next round.
        if (state.weight !== undefined && isPlausibleBodyWeightKG(state.weight)) {
            setWeightState(state.weight);
            secureSet(sharedKey('weight'), String(state.weight));
            if (state.weightUpdatedAt > 0) secureSet(sharedKey('weight-at'), String(state.weightUpdatedAt));
        } else if (opts?.replace) {
            setWeightState(70.0);
            secureRemove(sharedKey('weight'));
            secureRemove(sharedKey('weight-at'));
        }
        if (state.pkParams !== undefined) {
            const next = sanitizePKParams(state.pkParams);
            setPkParamsState(next);
            if (next) secureSet(sharedKey('pk-params'), JSON.stringify(next));
            else secureRemove(sharedKey('pk-params'));
            if (state.pkParamsUpdatedAt > 0) secureSet(sharedKey('pk-params-at'), String(state.pkParamsUpdatedAt));
        } else if (opts?.replace) {
            setPkParamsState(null);
            secureRemove(sharedKey('pk-params'));
            secureRemove(sharedKey('pk-params-at'));
        }
        // The plan's own stamps travel with it, so adopting the account's copy is not
        // restamped as a fresh local edit, and a clear marker is written (or removed)
        // exactly as the merge decided — see `writeMedPlans`.
        if (state.medPlan !== undefined) {
            writeMedPlans(state.medPlan, state.medPlanUpdatedAt, state.medPlanClearedAt);
        } else if (opts?.replace) {
            writeMedPlans([], 0, 0);
        }
    };

    return {
        events, setEvents,
        inactiveImportRevision,
        weight, setWeight,
        labResults, setLabResults,
        doseTemplates, setDoseTemplates,
        quickDoses, setQuickDoses,
        pkParams,
        setPkParams,
        clearPkParams,
        resetPkParams,
        /** The medication plan, mirrored from storage; drives the sync fingerprint. */
        medPlan,
        simulation,
        currentTime,
        calibrationFn,
        calibrationOffsetFn,
        calibrationMethod, setCalibrationMethod,
        calibrationHistoryMode, setCalibrationHistoryMode,
        calibrationRouteIsolation, setCalibrationRouteIsolation,
        aaChartMode, setAaChartMode,
        doseDayCutoff, setDoseDayCutoff,
        hrtStartDate, setHrtStartDate,
        recheckIntervals, setRecheckIntervals,
        ocrModelTier, setOcrModelTier,
        pkEngine, setPkEngine,
        // Which engine the app will use, as the preference resolved against the mode
        // and the logged compounds. Not the `activeEngine` object above: a caller
        // asking this is deciding what to *show*, and during the vendor chunk's load
        // the object still points at the built-in one — which would make the gel fields
        // flicker in a moment later.
        engineInUse: chooseEngine(pkEngine, isTransmasc, events),
        dismissedRechecks, dismissRecheck,
        pendingMilestone,
        calibration,
        calibrateFor,
        currentLevel,
        currentT,
        currentStatus,
        dosePeaks,
        groupedEvents,
        addEvent, addEvents, updateEvent, deleteEvent, deleteEvents, clearAllEvents,
        addLabResult, updateLabResult, deleteLabResult, clearLabResults,
        journal, setJournal, addJournalEntry, updateJournalEntry, deleteJournalEntry,
        addTemplate, deleteTemplate,
        addQuickDose, deleteQuickDose,
        processImportedData,
        mergeImportedData,
        countInvalidImport,
        countRepairableImport,
        sanitizeImportForOverwrite,
        buildExportPayload,
        applySyncedState,
        // (account, mode) currently selected vs. the one whose data is actually
        // in state. Cloud sync waits for the two to agree — see readyScope.
        scope,
        readyScope,
    };
};
