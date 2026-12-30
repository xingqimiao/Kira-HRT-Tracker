import { useDeviceTimeZone } from '../hooks/useDeviceTimeZone';
import { ReminderAdjustment } from '../components/ReminderAdjustment';
import React from 'react';
import Icon from '../components/Icon';
import { Info, Share2, AlertTriangle, TriangleWarning, X, Bookmark, Check, ChevronRight, Upload } from '../icons';
import { M3LoadingIndicator } from '@alerix/m3-loading-indicator/react';
import { DoseEvent, ExtraKey, Route, SimulationResult, LabResult, AntiandrogenChartMode, CalibrationResult, CalibrationRouteKey, getDoseAdvisory, getHormoneLevelAdvisory, isTestosteroneLab, isEstradiolLab, isMonitoringOnlyLab, modelledEvents, antiandrogenReading } from '../../logic';
import ResultChart from '../components/ResultChart';
import FitText from '../components/FitText';
import EstimateInfoModal from '../components/EstimateInfoModal';
import NoticeModal from '../components/NoticeModal';
import { DoseTemplate } from '../components/DoseFormModal';
import { rememberTransformSource } from '../ui/ContainerTransform';
import { useHRTMode } from '../contexts/HRTModeContext';
import { AppTheme, ChartStyle } from '../constants';
import { useTranslation } from '../contexts/LanguageContext';
import { getShareCopy } from '../i18n/share';
import { formatRelativeParts } from '../utils/helpers';
import { readMedPlans, planStatuses, planQuickEntries, plansForMode, activePatches, patchRemovalEvent, ignorePlanOccurrences, restorePlanOccurrences, MED_PLAN_CHANGED_EVENT, type PlanStatus } from '../utils/medPlan/medPlan';
import { templateToEvent } from '../utils/templateToEvent';
import { findSuspiciousImportedOralE2 } from '../utils/backup/importMerge';
import { get as secureGet, set as secureSet } from '../utils/security/secureStore';
import {
    AdaptiveSheet,
    CookiePolygon,
    SegmentedList,
    SegmentedListItem,
    Snackbar,
    type LeadingTone,
} from '../ui/proto';
import { Icon as SpriteIcon } from '../ui/SvgDefs';
import { categoryForEster, modeOf } from '../components/dose_form/catalog';
import type { CoreSyncStatus } from '../hooks/useCoreSync';

interface HomeProps {
    t: (key: string) => string;
    currentLevel: number;
    currentT: number;
    currentStatus: { label: string, color: string, bg: string, border: string, tone?: 'ok' | 'warn' | 'err' | 'mute' } | null;
    /** The peak concentration each dose produces alone — kept for the page's callers. */
    dosePeaks: Record<string, number>;
    events: DoseEvent[];
    simulation: SimulationResult | null;
    labResults: LabResult[];
    onEditEvent: (e: DoseEvent) => void;
    calibrationFn: (timeH: number) => number;
    /** Additive endogenous baseline in pg/mL, when the engine estimates one. */
    calibrationOffsetFn?: (timeH: number) => number;
    /** Full calibration result, surfaced in the bottom sheet when tapping the ×1.xx chip. */
    calibration?: CalibrationResult;
    /** Whether 3-class per-route isolation is enabled. */
    calibrationRouteIsolation?: boolean;
    theme: AppTheme;
    onNavigateToHistory: () => void;
    onNavigateToLab: () => void;
    onNavigateToShare: () => void;
    onNavigateToImport?: () => void;
    /** Active account id (null when signed out), used to scope local dismissals. */
    userId?: string | null;
    authToken: string | null;
    onAuthRequired: () => void;
    /** Saved doses the overview can log in one tap. */
    doseTemplates: DoseTemplate[];
    onAddEvent: (e: DoseEvent) => void;
    /** Removes a saved one-tap dose (the quick-record sheet's × control). */
    onDeleteDoseTemplate?: (id: string) => void;
    /** The undo for a one-tap add, once the notice has closed. */
    onRemoveEvent: (id: string) => void;
    /** Which reading the anti-androgen column shows — see antiandrogenReading. */
    aaChartMode: AntiandrogenChartMode;
    /** "Now" for that reading, so "today" rolls over when the day does. */
    nowMs: number;
    /** Line or candles for the chart — the same personalization setting. */
    chartStyle: ChartStyle;
    /** Whether E2/T readings show a decimal place. Default off (whole numbers). */
    readingDecimals: boolean;
    /** Whether the overview hides the anti-androgen reading entirely. */
    hideAA: boolean;
    /** The shell's FAB opens this sheet; the page owns its content. */
    quickRecordOpen: boolean;
    onQuickRecordClose: () => void;
    /** Background cloud sync state, surfaced as a subtle pill while syncing. */
    syncStatus?: CoreSyncStatus;
    /** Bumps when a cloud sync applies remote changes locally. */
    syncRemoteRevision?: number;
}

/** Route → the sprite icon on a dose row. */
const ROUTE_ICON_ID: Record<string, string> = {
    oral: 'pill',
    sublingual: 'tongue',
    gel: 'gel',
    injection: 'syr',
    patchApply: 'patch',
    patchRemove: 'peel',
    nasal: 'nasal',
    pellet: 'pellet',
};

/**
 * The overview, as an M3 Expressive dashboard.
 *
 * Two columns from 1024px: the readings and the curve on the left, the doses on
 * record on the right (1.15fr / 1fr, 24px). Below that they stack, and the tiles
 * keep their 1.6fr / 1fr tension at every width because that asymmetry is what
 * makes the estradiol reading the subject of the page.
 *
 * The two tiles are the page's only pressable objects: the estradiol reading
 * gives into a 46/14 wedge under the finger, and the companion tile is either the
 * anti-androgen reading (a 26px secondary tile) or — when a patch is actually
 * being worn — a leaf-shaped tertiary tile that reports how long it has been on
 * and removes it in one tap.
 */
const Home: React.FC<HomeProps> = ({
    t,
    currentLevel,
    currentT,
    currentStatus,
    events,
    simulation,
    labResults,
    onEditEvent,
    calibrationFn,
    calibrationOffsetFn,
    calibration,
    calibrationRouteIsolation = true,
    theme,
    onNavigateToHistory,
    onNavigateToLab,
    onNavigateToShare,
    onNavigateToImport,
    userId = null,
    authToken,
    onAuthRequired,
    doseTemplates,
    onAddEvent,
    onDeleteDoseTemplate,
    onRemoveEvent,
    aaChartMode,
    nowMs,
    chartStyle,
    readingDecimals,
    hideAA,
    quickRecordOpen,
    onQuickRecordClose,
    syncStatus,
    syncRemoteRevision = 0,
}) => {
    const isDarkMode = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const [isEstimateInfoOpen, setIsEstimateInfoOpen] = React.useState(false);
    const [isAbsurdOpen, setIsAbsurdOpen] = React.useState(false);
    /** The undo offer under a recent action: a one-tap dose, or an ignored plan
     *  occurrence. One snackbar, so two quick actions never overlap. */
    const [undo, setUndo] = React.useState<
        { kind: 'dose'; id: string; name: string } | { kind: 'ignore'; planId: string; name: string; missed: number[] } | null
    >(null);
    // Two taps delete a saved quick record: the first arms the × (it turns red),
    // the second removes it. Nothing else in the row changes colour.
    const [armedTemplate, setArmedTemplate] = React.useState<string | null>(null);
    const armedTimer = React.useRef<number | null>(null);
    React.useEffect(() => () => {
        if (armedTimer.current) window.clearTimeout(armedTimer.current);
    }, []);
    React.useEffect(() => {
        if (!quickRecordOpen) setArmedTemplate(null);
    }, [quickRecordOpen]);

    // M3E contained sync indicator: stays quiet on fast no-op syncs (<250ms),
    // springs in as a tonal circular M3LoadingIndicator during longer syncs,
    // morphs into a tonal Check when done (or whenever remote changes arrive),
    // and always exits with a complete fade + scale-down before unmounting.
    const [badgeMode, setBadgeMode] = React.useState<'syncing' | 'synced' | null>(null);
    const [badgePhase, setBadgePhase] = React.useState<'enter' | 'in' | 'out'>('enter');
    const badgeRef = React.useRef<HTMLSpanElement | null>(null);
    const [indicatorColor, setIndicatorColor] = React.useState('#f7b1de');
    const badgeModeRef = React.useRef<'syncing' | 'synced' | null>(null);
    badgeModeRef.current = badgeMode;
    const prevSyncRef = React.useRef<CoreSyncStatus | undefined>(undefined);
    const shownForSyncRef = React.useRef(false);
    const lastRemoteRevRef = React.useRef(syncRemoteRevision);
    const hadRemoteChangeRef = React.useRef(false);
    const badgeTimersRef = React.useRef<{
        delay: number;
        hold: number;
        unmount: number;
        raf1: number;
        raf2: number;
    }>({ delay: 0, hold: 0, unmount: 0, raf1: 0, raf2: 0 });

    if (syncRemoteRevision !== lastRemoteRevRef.current) {
        lastRemoteRevRef.current = syncRemoteRevision;
        hadRemoteChangeRef.current = true;
    }

    const clearBadgeTimers = React.useCallback(() => {
        const tm = badgeTimersRef.current;
        if (tm.delay) { window.clearTimeout(tm.delay); tm.delay = 0; }
        if (tm.hold) { window.clearTimeout(tm.hold); tm.hold = 0; }
        if (tm.unmount) { window.clearTimeout(tm.unmount); tm.unmount = 0; }
        if (tm.raf1) { window.cancelAnimationFrame(tm.raf1); tm.raf1 = 0; }
        if (tm.raf2) { window.cancelAnimationFrame(tm.raf2); tm.raf2 = 0; }
    }, []);

    React.useEffect(() => () => clearBadgeTimers(), [clearBadgeTimers]);

    // M3LoadingIndicator draws on a 2D <canvas>, which ignores `currentColor`
    // and `var(--pri)` and falls back to #000. Read `--pri` directly from the
    // document root (never from `.sync-badge`'s transitioning `color`, which can
    // still be mid-transition from `--ok` green) and keep it live across theme,
    // OS prefers-color-scheme, and keyColor changes.
    React.useEffect(() => {
        if (!badgeMode) return;
        const syncColor = () => {
            const root = document.documentElement;
            const raw = getComputedStyle(root).getPropertyValue('--pri').trim();
            if (raw) setIndicatorColor(raw);
        };
        syncColor();
        const mo = new MutationObserver(syncColor);
        mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
        return () => mo.disconnect();
    }, [badgeMode, theme]);

    React.useEffect(() => {
        const prev = prevSyncRef.current;
        prevSyncRef.current = syncStatus;
        const tm = badgeTimersRef.current;

        const reveal = (nextMode: 'syncing' | 'synced', alreadyVisible: boolean) => {
            if (tm.unmount) { window.clearTimeout(tm.unmount); tm.unmount = 0; }
            setBadgeMode(nextMode);
            if (alreadyVisible) {
                setBadgePhase('in');
                return;
            }
            setBadgePhase('enter');
            tm.raf1 = window.requestAnimationFrame(() => {
                tm.raf1 = 0;
                tm.raf2 = window.requestAnimationFrame(() => {
                    tm.raf2 = 0;
                    setBadgePhase('in');
                });
            });
        };

        const fadeOut = () => {
            if (tm.unmount) window.clearTimeout(tm.unmount);
            setBadgePhase('out');
            tm.unmount = window.setTimeout(() => {
                tm.unmount = 0;
                setBadgeMode(null);
                setBadgePhase('enter');
            }, 300);
        };

        if (syncStatus === 'syncing') {
            clearBadgeTimers();
            shownForSyncRef.current = false;
            if (badgeModeRef.current) fadeOut();
            tm.delay = window.setTimeout(() => {
                tm.delay = 0;
                shownForSyncRef.current = true;
                reveal('syncing', false);
            }, 250);
            return;
        }

        if (prev === 'syncing' && syncStatus === 'synced') {
            const wasShown = shownForSyncRef.current;
            const hasRemote = hadRemoteChangeRef.current;
            shownForSyncRef.current = false;
            hadRemoteChangeRef.current = false;
            clearBadgeTimers();
            if (!wasShown && !hasRemote) {
                if (badgeModeRef.current) fadeOut();
                return;
            }
            reveal('synced', wasShown);
            tm.hold = window.setTimeout(() => {
                tm.hold = 0;
                fadeOut();
            }, 1150);
            return;
        }

        // Any other transition (idle / error / off): never cancel an active
        // hold/fade-out abruptly; if still showing 'syncing', fade out cleanly.
        shownForSyncRef.current = false;
        hadRemoteChangeRef.current = false;
        if (tm.delay) { window.clearTimeout(tm.delay); tm.delay = 0; }
        if (badgeModeRef.current === 'syncing') fadeOut();
    }, [syncStatus, clearBadgeTimers]);
    const { isTransmasc } = useHRTMode();
    const { lang } = useTranslation();
    const shareCopy = getShareCopy(lang);

    const doseAdvisory = React.useMemo(() => getDoseAdvisory(events), [events]);
    const hormoneAdvisory = React.useMemo(() => getHormoneLevelAdvisory(labResults), [labResults]);
    const chartEvents = React.useMemo(() => modelledEvents(events), [events]);
    const hormoneLabs = React.useMemo(() => labResults.filter(l => !isMonitoringOnlyLab(l)), [labResults]);
    const hasLabForMode = hormoneLabs.some(l => (isTransmasc ? isTestosteroneLab(l) : isEstradiolLab(l)));
    const showCalibrate = events.length > 0 && !hasLabForMode;

    const absurdLevel = isTransmasc ? currentT : currentLevel;
    const absurd = absurdLevel > 10000;
    const absurdNoticed = React.useRef(false);
    React.useEffect(() => {
        if (absurd && !absurdNoticed.current) {
            absurdNoticed.current = true;
            setIsAbsurdOpen(true);
        } else if (!absurd) {
            absurdNoticed.current = false;
        }
    }, [absurd]);

    const zone = useDeviceTimeZone();
    const antiandrogen = React.useMemo(
        () => antiandrogenReading(events, nowMs / 3_600_000, aaChartMode, zone),
        [events, nowMs, aaChartMode, zone],
    );
    // The heading is the tile's own slot, not the drug's full name: half a tile
    // cannot hold "Cyproterone Acetate (CPA)" in English, and the value below it
    // is the reading anyway. `label.aa_short.*` is the abbreviated label.
    const aaHeading = antiandrogen.kind === 'none'
        ? t('label.cpa_chart')
        : t(`label.aa_short.${antiandrogen.kind === 'grams' ? 'CPA' : antiandrogen.ester}`);
    const mgDecimals = (v: number) => (Number.isInteger(v) ? 0 : Number.isInteger(v * 10) ? 1 : 2);
    const nowSec = nowMs / 1000;

    const [showOverdue, setShowOverdue] = React.useState(false);
    const [showSuspectImport, setShowSuspectImport] = React.useState(false);
    const [showCalDetail, setShowCalDetail] = React.useState(false);
    const suspiciousOralE2 = React.useMemo(
        () => (isTransmasc ? [] : findSuspiciousImportedOralE2(events)),
        [events, isTransmasc],
    );
    const suspiciousKey = React.useMemo(
        () => suspiciousOralE2.map(e => e.id).sort().join(','),
        [suspiciousOralE2],
    );
    const dismissStorageKey = userId ? `hrt-u${userId}-import-e2-warn-dismissed` : 'hrt-import-e2-warn-dismissed';
    const [dismissedImportWarn, setDismissedImportWarn] = React.useState<string>(() => secureGet(dismissStorageKey) ?? '');
    React.useEffect(() => {
        setDismissedImportWarn(secureGet(dismissStorageKey) ?? '');
    }, [dismissStorageKey]);
    const showSuspiciousImportBanner = suspiciousOralE2.length > 0 && dismissedImportWarn !== suspiciousKey;
    React.useEffect(() => {
        if (showSuspectImport && suspiciousOralE2.length === 0) setShowSuspectImport(false);
    }, [showSuspectImport, suspiciousOralE2.length]);
    // The plan is read from storage inside the memo, not from props — a plan write
    // (an ignore, an edit in settings) re-renders nothing otherwise. Bump a
    // revision on the plan's own change event so the banner keeps up instantly.
    const [planRev, setPlanRev] = React.useState(0);
    React.useEffect(() => {
        const bump = () => setPlanRev(v => v + 1);
        window.addEventListener(MED_PLAN_CHANGED_EVENT, bump);
        return () => window.removeEventListener(MED_PLAN_CHANGED_EVENT, bump);
    }, []);
    const planState = React.useMemo(() => {
        const plans = plansForMode(readMedPlans(), isTransmasc ? 'transmasc' : 'transfem');
        if (plans.length === 0) return { overdue: false, statuses: [] as PlanStatus[], entries: [] };
        const statuses = planStatuses(plans, events, { nowUtcMs: Math.max(nowMs, Date.now()), deviceTimezone: zone });
        const covered = new Set(doseTemplates.map(d => `${d.ester}:${d.route}`));
        return {
            overdue: statuses.some(s => s.overdue),
            statuses,
            entries: planQuickEntries(plans, covered, t('plan.quick_suffix')),
        };
    }, [events, nowMs, doseTemplates, t, isTransmasc, planRev, zone]);

    // Fold the overdue sheet away once nothing is overdue — the ignore that
    // emptied it, or a dose logged from the quick-record sheet meanwhile.
    React.useEffect(() => {
        if (showOverdue && !planState.overdue) setShowOverdue(false);
    }, [showOverdue, planState.overdue]);

    const ignoreOccurrences = (s: PlanStatus) => {
        ignorePlanOccurrences(s.plan.id, s.missed);
        setUndo({ kind: 'ignore', planId: s.plan.id, name: s.plan.alias || t(`ester.${s.plan.ester}`), missed: s.missed });
    };

    const patches = React.useMemo(() => activePatches(events, nowMs / 3_600_000), [events, nowMs]);
    const removePatch = (patch: DoseEvent): void => {
        onAddEvent(patchRemovalEvent(patch, crypto.randomUUID(), nowMs / 3_600_000));
    };
    const elapsedPatch = (patch: DoseEvent): string => {
        const elapsedHours = Math.max(0, Math.floor(nowMs / 3_600_000 - patch.timeH));
        if (elapsedHours === 0) return t('time.just_now');
        return elapsedHours >= 24
            ? t('home.patch.elapsed_days').replace('{n}', String(Math.floor(elapsedHours / 24)))
            : t('home.patch.elapsed_hours').replace('{n}', String(elapsedHours));
    };

    const primaryDecimals = readingDecimals ? 1 : 0;

    const pricePair = isTransmasc
        ? { label: t('label.total_t'), value: currentT.toFixed(0), unit: 'ng/dl' }
        : { label: t('label.e2'), value: currentLevel.toFixed(primaryDecimals), unit: 'pg/ml' };

    const sinceParts = antiandrogen.kind === 'since'
        ? formatRelativeParts(nowSec - antiandrogen.sinceH * 3600, nowSec, t)
        : null;
    const aaPair = {
        label: aaHeading,
        value: antiandrogen.kind === 'grams' ? antiandrogen.grams.toFixed(2)
            : antiandrogen.kind === 'dose' ? antiandrogen.mgToday.toFixed(mgDecimals(antiandrogen.mgToday))
                : antiandrogen.kind === 'since' ? (sinceParts?.value ?? '')
                    : '--',
        unit: antiandrogen.kind === 'grams' ? 'g' : antiandrogen.kind === 'dose' ? 'mg'
            : antiandrogen.kind === 'since' ? (sinceParts?.unit ?? t('time.just_now'))
                : '',
    };

    const recent = React.useMemo(
        () => [...events].sort((a, b) => b.timeH - a.timeH).slice(0, 5),
        [events],
    );

    // Elapsed since the last recorded dose: hours below a day, whole days from
    // 24h up. The hidden-AA tile uses this, and so does the patch row's caption.
    const lastDoseHours = recent.length
        ? Math.max(0, Math.floor(nowMs / 3_600_000 - recent[0].timeH))
        : null;
    // Split the elapsed time into a big number and a small unit. The old tile
    // ran "12 小时前" as one 32px string, so the number could not dominate.
    const lastDoseValue = lastDoseHours === null
        ? '—'
        : lastDoseHours === 0
            ? t('time.just_now')
            : lastDoseHours >= 24
                ? String(Math.floor(lastDoseHours / 24))
                : String(lastDoseHours);
    const lastDoseUnit = lastDoseHours === null || lastDoseHours === 0
        ? ''
        : lastDoseHours >= 24
            ? t('home.last_dose.days').replace('{n}', '').trim()
            : t('home.last_dose.hours').replace('{n}', '').trim();

    // The status chip follows the clinical band, not one fixed colour: in-target
    // is green, follicular/luteal is amber, out-of-range is red.
    const statusTone = currentStatus?.tone ?? 'ok';
    const statusChipStyle = statusTone === 'ok'
        ? { background: 'var(--okc)', color: 'var(--ok)' }
        : statusTone === 'warn'
            ? { background: 'var(--warnc)', color: 'var(--warn)' }
            : statusTone === 'err'
                ? { background: 'var(--errc)', color: 'var(--err)' }
                : { background: 'var(--sch)', color: 'var(--var)' };

    const orderedTemplates = React.useMemo(
        () => [...doseTemplates, ...planState.entries].sort((a, b) => b.createdAt - a.createdAt),
        [doseTemplates, planState.entries],
    );

    const logTemplate = (template: DoseTemplate) => {
        const event = templateToEvent(template, crypto.randomUUID(), Date.now() / 3600000);
        const plan = planState.entries.find(entry => entry.id === template.id);
        if (plan) event.medPlanId = plan.medPlanId;
        onAddEvent(event);
        onQuickRecordClose();
        setUndo({ kind: 'dose', id: event.id, name: template.name });
    };

    /** The × control: arm on the first tap, delete on the second. */
    const armTemplateDelete = (id: string) => {
        if (armedTimer.current) window.clearTimeout(armedTimer.current);
        if (armedTemplate === id) {
            setArmedTemplate(null);
            onDeleteDoseTemplate?.(id);
            return;
        }
        setArmedTemplate(id);
        armedTimer.current = window.setTimeout(() => setArmedTemplate(null), 3000);
    };

    const timeLabel = (timeH: number): string =>
        new Date(timeH * 3_600_000).toLocaleString(lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

    return (
        <div className="pg on long" id="p0">
            <EstimateInfoModal isOpen={isEstimateInfoOpen} onClose={() => setIsEstimateInfoOpen(false)} />
            <NoticeModal
                isOpen={isAbsurdOpen}
                onClose={() => setIsAbsurdOpen(false)}
                titleKey="modal.absurd.title"
                bodyKey="modal.absurd.body"
                icon={<span style={{ color: 'var(--warn)', display: 'inline-flex' }}><Icon icon={AlertTriangle} weight="Filled" size={28} /></span>}
            />
            <OverdueSheet statuses={planState.statuses} isOpen={showOverdue} onClose={() => setShowOverdue(false)} t={t} onIgnore={ignoreOccurrences} />

            <AdaptiveSheet open={quickRecordOpen} onClose={onQuickRecordClose} title={t('quickadd.button')}>
                {orderedTemplates.length === 0 ? (
                    <div
                        className="d-col"
                        style={{
                            minHeight: 220,
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 8,
                            textAlign: 'center',
                        }}
                    >
                        <span className="ic" style={{ width: 48, height: 48, borderRadius: '50%', display: 'grid', placeItems: 'center', background: 'var(--sch)', color: 'var(--var)' }}>
                            <Icon icon={Bookmark} size={22} />
                        </span>
                        <p className="sub" style={{ margin: 0, maxWidth: 280 }}>{t('quickadd.empty_hint')}</p>
                    </div>
                ) : (
                    <SegmentedList label={t('quickadd.button')}>
                        {orderedTemplates.map(template => {
                            const category = categoryForEster(modeOf(isTransmasc), template.ester);
                            const tone: LeadingTone = category === 'aa' || category === 'cycle'
                                ? 'amber'
                                : category === 'progest' || category === 'hair'
                                    ? 'secondary'
                                    : 'primary';
                            // Only saved doses can be deleted; a plan's generated entry
                            // belongs to the plan, not to this list.
                            const deletable = !!onDeleteDoseTemplate
                                && doseTemplates.some(d => d.id === template.id);
                            const armed = deletable && armedTemplate === template.id;
                            return (
                                <SegmentedListItem
                                    key={template.id}
                                    sprite={ROUTE_ICON_ID[template.route] ?? 'pill'}
                                    leadingTone={tone}
                                    title={template.name}
                                    subtitle={armed
                                        ? t('quickadd.arm_delete')
                                        : `${t(`route.${template.route}`)} · ${template.doseMG.toFixed(2)} mg`}
                                    trailing={deletable ? (
                                        <span className={`qrec-x${armed ? ' on' : ''}`} aria-hidden="true">
                                            <Icon icon={X} size={18} />
                                        </span>
                                    ) : undefined}
                                    onClick={(e) => {
                                        // The right 48px is the × target, measured rather
                                        // than nested: a button inside a button is invalid
                                        // markup and steals the row's own click.
                                        if (deletable) {
                                            const rect = e.currentTarget.getBoundingClientRect();
                                            if (e.clientX >= rect.right - 48) {
                                                armTemplateDelete(template.id);
                                                return;
                                            }
                                            if (armed) { setArmedTemplate(null); return; }
                                        }
                                        logTemplate(template);
                                    }}
                                />
                            );
                        })}
                    </SegmentedList>
                )}
            </AdaptiveSheet>

            <Snackbar
                open={undo !== null}
                message={t(undo?.kind === 'ignore' ? 'plan.overdue_ignored' : 'quickadd.done').replace('{name}', undo?.name ?? '')}
                actionLabel={t('quickadd.undo')}
                onAction={() => {
                    if (undo?.kind === 'ignore') restorePlanOccurrences(undo.planId, undo.missed);
                    else if (undo) onRemoveEvent(undo.id);
                    setUndo(null);
                }}
                onClose={() => setUndo(null)}
            />

            <div className="hrow home-hrow">
                <h1>{t('nav.home')}</h1>
                {badgeMode && (
                    <span
                        ref={badgeRef}
                        className={`sync-badge ${badgePhase}${badgeMode === 'synced' ? ' synced' : ''}`}
                        role="status"
                        aria-live="polite"
                        aria-label={t(badgeMode === 'syncing' ? 'sync.status.syncing' : 'sync.status.synced')}
                        title={t(badgeMode === 'syncing' ? 'sync.status.syncing' : 'sync.status.synced')}
                    >
                        <span className={`sync-badge-glyph${badgeMode === 'syncing' ? ' on' : ''}`} aria-hidden="true">
                            <M3LoadingIndicator size={24} color={indicatorColor} paused={badgeMode !== 'syncing'} />
                        </span>
                        <span className={`sync-badge-glyph${badgeMode === 'synced' ? ' on' : ''}`} aria-hidden="true">
                            <Icon icon={Check} size={20} />
                        </span>
                    </span>
                )}
            </div>

            <AdaptiveSheet
                open={showSuspectImport && suspiciousOralE2.length > 0}
                onClose={() => setShowSuspectImport(false)}
                title={t('import.suspect_sheet_title').replace('{n}', String(suspiciousOralE2.length))}
                closeLabel={t('btn.close')}
                footer={(
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button
                            type="button"
                            className="btn x"
                            style={{ flex: 1 }}
                            onClick={() => {
                                secureSet(dismissStorageKey, suspiciousKey);
                                setDismissedImportWarn(suspiciousKey);
                                setShowSuspectImport(false);
                            }}
                        >
                            {t('import.suspect_dismiss')}
                        </button>
                        {onNavigateToImport && (
                            <button
                                type="button"
                                className="btn"
                                style={{ flex: 1 }}
                                onClick={() => {
                                    // Close the sheet first so `dropOverlayEntry()` pops its
                                    // history entry before `handleViewChange` pushes the next view.
                                    setShowSuspectImport(false);
                                    window.setTimeout(() => onNavigateToImport(), 0);
                                }}
                            >
                                <Icon icon={Upload} size={16} />
                                {t('import.suspect_reimport')}
                            </button>
                        )}
                    </div>
                )}
            >
                <div className="d-col" style={{ gap: 14 }}>
                    <div
                        style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 12,
                            padding: '12px 14px',
                            borderRadius: 20,
                            background: 'var(--warnc)',
                            border: '1px solid color-mix(in srgb, var(--warn) 18%, transparent)',
                            color: 'var(--warn)',
                        }}
                    >
                        <span
                            aria-hidden="true"
                            style={{
                                display: 'grid',
                                placeItems: 'center',
                                flex: 'none',
                                width: 34,
                                height: 34,
                                borderRadius: '50%',
                                background: 'color-mix(in srgb, var(--warn) 15%, transparent)',
                                marginTop: 1,
                            }}
                        >
                            <Icon icon={AlertTriangle} weight="Filled" size={18} />
                        </span>
                        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.6, color: 'inherit', opacity: 0.95, whiteSpace: 'pre-line' }}>
                            {t('import.suspect_sheet_body').replace('{n}', String(suspiciousOralE2.length))}
                        </p>
                    </div>
                    <SegmentedList label={t('import.suspect_list_label')}>
                        {suspiciousOralE2.slice(0, 12).map((ev) => (
                            <SegmentedListItem
                                key={ev.id}
                                sprite="pill"
                                leadingTone="amber"
                                title={t('ester.E2')}
                                subtitle={t('route.oral')}
                                trailing={(
                                    <div className="r">
                                        <b>{`${ev.doseMG} mg`}</b>
                                        <span className="s">{timeLabel(ev.timeH)}</span>
                                    </div>
                                )}
                                onClick={() => {
                                    setShowSuspectImport(false);
                                    onEditEvent(ev);
                                }}
                            />
                        ))}
                        {suspiciousOralE2.length > 12 && (
                            <div className="li no-hover" style={{ cursor: 'default', minHeight: 40, opacity: 0.78 }}>
                                <div className="t">
                                    <span className="s">{t('import.suspect_more').replace('{n}', String(suspiciousOralE2.length - 12))}</span>
                                </div>
                            </div>
                        )}
                    </SegmentedList>
                </div>
            </AdaptiveSheet>

            <AdaptiveSheet
                open={showCalDetail && Boolean(calibration && calibration.method !== 'off' && calibration.n > 0)}
                onClose={() => setShowCalDetail(false)}
                title={t('cal.current')}
                closeLabel={t('btn.close')}
            >
                {calibration && (
                    <div className="d-col" style={{ gap: 14 }}>
                        <div className="hero" style={{ borderRadius: 28, minHeight: 112, padding: '18px 20px' }}>
                            <CookiePolygon size={130} n={8} radius={58} className="deco" style={{ overflow: 'visible' }} />
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, position: 'relative' }}>
                                <span
                                    className="chip"
                                    style={{
                                        background: 'color-mix(in srgb, var(--onpric) 14%, transparent)',
                                        color: 'inherit',
                                        borderRadius: 999,
                                        padding: '4px 11px',
                                        fontSize: 12,
                                    }}
                                >
                                    {t(`cal.${calibration.method}`)}
                                </span>
                                <span className="l" style={{ fontSize: 12 }}>
                                    {calibrationRouteIsolation ? t('cal.route_isolation') : t('cal.current')}
                                </span>
                            </div>
                            <div className="row2" style={{ alignItems: 'flex-end', marginTop: 6 }}>
                                <div className="n" style={{ fontSize: 42 }}>
                                    ×{calibrationFn(nowMs / 3_600_000).toFixed(2)}
                                </div>
                                <div style={{ display: 'flex', gap: 16, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                    <div>
                                        <div style={{ fontSize: 11.5, opacity: 0.78 }}>{t('cal.labs')}</div>
                                        <div style={{ fontSize: 17, fontWeight: 800, lineHeight: 1.2 }}>{calibration.n}</div>
                                    </div>
                                    <div>
                                        <div style={{ fontSize: 11.5, opacity: 0.78 }}>{t('cal.fit')}</div>
                                        <div style={{ fontSize: 17, fontWeight: 800, lineHeight: 1.2 }}>
                                            {calibration.fitErrPct === null ? '—' : `±${calibration.fitErrPct.toFixed(0)}%`}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        {calibrationRouteIsolation && calibration.routes && calibration.routes.length > 0 ? (
                            <>
                                <p className="lab" style={{ margin: '2px 6px -6px' }}>{t('cal.by_route')}</p>
                                <SegmentedList label={t('cal.by_route')}>
                                    {calibration.routes.map((r) => {
                                        const spriteMap: Record<CalibrationRouteKey, string> = {
                                            injection: 'syr',
                                            oral: 'pill',
                                            transdermal: 'gel',
                                        };
                                        return (
                                            <SegmentedListItem
                                                key={r.route}
                                                sprite={spriteMap[r.route]}
                                                leadingTone={r.calibrated ? 'primary' : 'amber'}
                                                title={t(`cal.route.${r.route}`)}
                                                subtitle={r.calibrated ? `${r.labs} ${t('cal.labs')}` : t('cal.route_uncalibrated_badge')}
                                                trailing={r.calibrated ? (
                                                    <b>×{r.scale.toFixed(2)}</b>
                                                ) : (
                                                    <span
                                                        className="chip"
                                                        style={{
                                                            background: 'var(--terc)',
                                                            color: 'var(--onterc)',
                                                            borderRadius: 999,
                                                            padding: '4px 10px',
                                                            fontSize: 12,
                                                            fontVariantNumeric: 'tabular-nums',
                                                        }}
                                                    >
                                                        ×1.00
                                                    </span>
                                                )}
                                            />
                                        );
                                    })}
                                </SegmentedList>
                            </>
                        ) : (
                            <SegmentedList>
                                <div className="li no-hover" style={{ cursor: 'default', minHeight: 56 }}>
                                    <span className="ic" aria-hidden="true">
                                        <Icon icon={Info} size={20} />
                                    </span>
                                    <div className="t">
                                        <span className="s" style={{ marginTop: 0, whiteSpace: 'normal', color: 'var(--on)' }}>
                                            {t('cal.unified_note')}
                                        </span>
                                    </div>
                                </div>
                            </SegmentedList>
                        )}
                    </div>
                )}
            </AdaptiveSheet>

            {planState.overdue && (
                <div
                    className="card tap anim-in"
                    onClick={() => setShowOverdue(true)}
                    role="button"
                    tabIndex={0}
                    style={{
                        background: 'var(--errc)',
                        color: 'var(--err)',
                        padding: '12px 18px',
                        borderRadius: 20,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        cursor: 'pointer',
                        marginBottom: 10,
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span style={{ display: 'inline-flex', flex: 'none' }}>
                            <Icon icon={AlertTriangle} weight="Filled" size={20} />
                        </span>
                        <div>
                            <b style={{ display: 'block', fontSize: 14 }}>{t('plan.overdue_title')}</b>
                            <span style={{ fontSize: 12, opacity: 0.9 }}>
                                {t('plan.badge_hint')}
                            </span>
                        </div>
                    </div>
                    <span className="chip" style={{ background: 'rgba(255,255,255,0.18)', color: 'inherit', flex: 'none' }}>
                        {t('plan.overdue_view')}
                    </span>
                </div>
            )}

            {showSuspiciousImportBanner && (
                <button
                    type="button"
                    className="tap anim-in"
                    data-m
                    onClick={() => setShowSuspectImport(true)}
                    style={{
                        ['--mo' as string]: '16px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        width: '100%',
                        padding: '10px 14px 10px 12px',
                        marginBottom: 10,
                        borderRadius: 22,
                        border: '1px solid color-mix(in srgb, var(--warn) 20%, transparent)',
                        background: 'var(--warnc)',
                        color: 'var(--warn)',
                        textAlign: 'left',
                        font: 'inherit',
                        cursor: 'pointer',
                    }}
                >
                    <span
                        aria-hidden="true"
                        style={{
                            display: 'grid',
                            placeItems: 'center',
                            flex: 'none',
                            width: 32,
                            height: 32,
                            borderRadius: '50%',
                            background: 'color-mix(in srgb, var(--warn) 16%, transparent)',
                            color: 'var(--warn)',
                        }}
                    >
                        <Icon icon={AlertTriangle} weight="Filled" size={17} />
                    </span>
                    <span
                        style={{
                            minWidth: 0,
                            flex: 1,
                            fontSize: 14,
                            fontWeight: 600,
                            lineHeight: 1.3,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                        }}
                    >
                        {t('import.suspect_banner_title').replace('{n}', String(suspiciousOralE2.length))}
                    </span>
                    <span
                        aria-hidden="true"
                        style={{ display: 'inline-flex', flex: 'none', opacity: 0.72 }}
                    >
                        <Icon icon={ChevronRight} size={18} />
                    </span>
                </button>
            )}

            {events.length === 0 ? (
                <div className="card">
                    <div className="empty" style={{ padding: '42px 0 34px' }}>
                        <p style={{ fontSize: 16, fontWeight: 700, color: 'var(--on)' }}>{t('home.empty_title')}</p>
                        <p style={{ margin: '6px auto 18px', maxWidth: 280 }}>{t('home.empty_subtitle')}</p>
                        <button type="button" className="btn" onClick={onNavigateToHistory}>{t('home.empty_cta')}</button>
                    </div>
                </div>
            ) : (
                <div className="d-grid">
                    <div className="d-col">
                        <div style={{ display: 'grid', gridTemplateColumns: '1.6fr 1fr', gap: 10 }}>
                            <div
                                className="tile"
                                data-m
                                style={{ ['--mo' as string]: '46px 14px 46px 14px', background: 'var(--pric)', color: 'var(--onpric)', borderRadius: 28, minHeight: 136 }}
                            >
                                <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    <span className="l">{pricePair.label}</span>
                                    <button
                                        type="button"
                                        className="chip"
                                        style={{ background: 'rgba(255,255,255,.16)', color: 'inherit', padding: '5px 10px' }}
                                        aria-label={t('status.read_me')}
                                        onClick={() => setIsEstimateInfoOpen(true)}
                                    >
                                        <Icon icon={Info} size={13} />
                                    </button>
                                </span>
                                <div style={{ fontSize: 52, fontWeight: 800, letterSpacing: '-1.5px', lineHeight: 1, minWidth: 0 }}>
                                    <FitText minRatio={0.44}>
                                        <span>{pricePair.value}</span>
                                        <span style={{ fontSize: '.3em', fontWeight: 800, marginLeft: 4, letterSpacing: 0 }}>{pricePair.unit}</span>
                                    </FitText>
                                </div>
                                <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    {currentStatus ? (
                                        <span className="chip" style={statusChipStyle}>{t(currentStatus.label)}</span>
                                    ) : <span />}
                                    <button
                                        type="button"
                                        disabled={!events.length}
                                        aria-label={shareCopy.action}
                                        title={events.length ? shareCopy.modalDescription : shareCopy.noData}
                                        onClick={() => {
                                            if (!authToken) { onAuthRequired(); return; }
                                            onNavigateToShare();
                                        }}
                                        className="chip"
                                        style={{ background: 'rgba(255,255,255,.16)', color: 'inherit', padding: '5px 10px', opacity: events.length ? 1 : .45 }}
                                    >
                                        <Icon icon={Share2} size={13} />
                                    </button>
                                </span>
                            </div>

                            {/* The companion slot is the anti-androgen reading. It is a
                                tertiary leaf tile (`.tile.b`, `--terc`): the reading is a
                                category, not a feminizing level, and it must stay visible
                                even while a patch is being worn. Patches get their own
                                rows below instead of displacing it. */}
                            {!hideAA && antiandrogen.kind !== 'none' ? (
                                <div className="tile b" data-m style={{ ['--mo' as string]: '28px', minHeight: 136 }}>
                                    <span className="l">{aaPair.label}</span>
                                    <div style={{ fontSize: 44, fontWeight: 800, lineHeight: 1, letterSpacing: '-.5px', minWidth: 0 }}>
                                        <FitText minRatio={0.42}>
                                            <span>{aaPair.value || '--'}</span>
                                            {aaPair.unit ? (
                                                <span style={{ fontSize: '.34em', fontWeight: 800, marginLeft: 4, letterSpacing: 0 }}>{aaPair.unit}</span>
                                            ) : null}
                                        </FitText>
                                    </div>
                                </div>
                            ) : (
                                <div className="tile b" data-m style={{ ['--mo' as string]: '28px', minHeight: 136 }}>
                                    <span className="l">{t('home.last_dose.label')}</span>
                                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
                                        <span style={{ fontSize: 48, fontWeight: 800, lineHeight: .92, letterSpacing: '-1.5px', minWidth: 0 }}>
                                            <FitText minRatio={0.42}>{lastDoseValue}</FitText>
                                        </span>
                                        {lastDoseUnit ? (
                                            <span style={{ fontSize: 13, fontWeight: 700, lineHeight: 1.1, opacity: .82, whiteSpace: 'nowrap' }}>
                                                {lastDoseUnit}
                                            </span>
                                        ) : null}
                                    </div>
                                    {/* The worn patch is the strip below, never a third line
                                        in this tile: "wearing … for 10 days" reflowed the
                                        label and the reading into a block that no longer fit
                                        half a tile, and the strip says it once already. */}
                                    <span />
                                </div>
                            )}
                        </div>

                        {/* A worn patch is a status strip, not another card. It sits
                            directly under the two hero tiles so it is read in the
                            same glance and survives both the E2 + AA layout and the
                            hidden-AA one. No `.list` wrapper: the banner is a line of
                            text with one action, not a destination. */}
                        {patches.length > 0 && (
                            <div className="patch-strip">
                                {patches.map(patch => (
                                    <div className="patch-line" key={patch.id}>
                                        <span className="ic am"><SpriteIcon id="patch" /></span>
                                        <div className="t">
                                            <b>{t(`ester.${patch.ester}`)}</b>
                                            <span className="s">{t('home.patch.wearing').replace('{drug}', t(`ester.${patch.ester}`))} {elapsedPatch(patch)}</span>
                                        </div>
                                        <button type="button" className="btn x" style={{ minWidth: 0, color: 'var(--pri)' }} onClick={() => removePatch(patch)}>
                                            <Icon icon={X} size={13} />{t('home.patch.remove_action')}
                                        </button>
                                    </div>
                                ))}
                            </div>
                        )}

                        {(doseAdvisory || hormoneAdvisory || showCalibrate) && (
                            <div className="d-col" style={{ gap: 4 }}>
                                {doseAdvisory && (
                                    <p className="sub" style={{ margin: '0 6px', color: 'var(--warn)' }}>{t(`advisory.${doseAdvisory.kind}.body`)}</p>
                                )}
                                {hormoneAdvisory && (
                                    <p className="sub" style={{ margin: '0 6px', color: 'var(--warn)' }}>{t(`advisory.hormone_${hormoneAdvisory.kind}.body`)}</p>
                                )}
                                {showCalibrate && (
                                    <button
                                        type="button"
                                        className="btn x"
                                        style={{
                                            alignSelf: 'flex-start', height: 'auto', minHeight: 44,
                                            borderRadius: 999, padding: '8px 14px',
                                            justifyContent: 'flex-start', textAlign: 'left',
                                            whiteSpace: 'normal', lineHeight: 1.35,
                                            fontWeight: 500, color: 'var(--var)',
                                        }}
                                        onClick={onNavigateToLab}
                                    >
                                        <Icon icon={Info} size={14} className="shrink-0" />
                                        <span>{t('advisory.calibrate.cta')}</span>
                                    </button>
                                )}
                            </div>
                        )}

                        <div className="card">
                            <ResultChart
                                sim={simulation}
                                events={chartEvents}
                                onPointClick={onEditEvent}
                                labResults={hormoneLabs}
                                calibrationFn={calibrationFn}
                                calibrationOffsetFn={calibrationOffsetFn}
                                onCalFactorClick={!isTransmasc && calibration && calibration.method !== 'off' && calibration.n > 0 ? () => setShowCalDetail(true) : undefined}
                                hasRouteCalibration={Boolean(!isTransmasc && calibrationRouteIsolation && calibration?.routes?.some(r => r.calibrated))}
                                isDarkMode={isDarkMode}
                                chartStyle={chartStyle}
                                tall
                            />
                        </div>
                    </div>

                    <div className="d-col">
                        <div className="lab" style={{ marginTop: 2 }}>{t('orderbook.title')}</div>
                        <div className="list bigic">
                            {recent.map(event => {
                                const category = categoryForEster(modeOf(isTransmasc), event.ester);
                                const tone = category === 'aa' || category === 'cycle' ? 'am' : category === 'progest' || category === 'hair' ? 'sec' : 'p';
                                const amountLabel = event.extras?.[ExtraKey.releaseRateUGPerDay]
                                    ? `${event.extras[ExtraKey.releaseRateUGPerDay]} µg/d`
                                    : event.route !== Route.patchRemove
                                        ? `${event.doseMG.toFixed(2)} mg`
                                        : null;
                                return (
                                    <button
                                        type="button"
                                        className="li"
                                        key={event.id}
                                        onClick={(e) => {
                                            // The shell-level dose editor is a
                                            // container transform too; without this
                                            // the Home edit opened with a plain fade
                                            // while the History row unfolded from the
                                            // row it was tapped on.
                                            rememberTransformSource(e.currentTarget);
                                            onEditEvent(event);
                                        }}
                                        style={{ width: '100%', border: 0, textAlign: 'left', font: 'inherit', color: 'var(--on)' }}
                                    >
                                        <span className={`ic ${tone}`}><SpriteIcon id={ROUTE_ICON_ID[event.route] ?? 'pill'} /></span>
                                        <div className="t">
                                            <b>{event.route === Route.patchRemove ? t('route.patchRemove') : t(`ester.${event.ester}`)}</b>
                                            <span className="s">{t(`route.${event.route}`)}</span>
                                        </div>
                                        <div className="r">
                                            {amountLabel ? <b>{amountLabel}</b> : null}
                                            <span className="s">{timeLabel(event.timeH)}</span>
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};
/**
 * Today's missed doses, in the same adaptive sheet the rest of the app uses.
 *
 * It still logs nothing — the quick-record FAB is what logs a dose, and a second
 * write path from a status list would be a destructive-looking shortcut with none
 * of the undo the FAB's records carry. What it does offer is 忽略一次: forgiving
 * the occurrences a row shows, a plan-level edit (not a dose record) that stops
 * the badge, the reminder tick, the server's push scanner and the agent's status
 * from counting them — with the undo on the snackbar. Rows expand like the
 * monitoring notice's: tap one to slide the two actions out beneath it.
 */
const OverdueSheet: React.FC<{
    statuses: PlanStatus[];
    isOpen: boolean;
    onClose: () => void;
    t: (key: string) => string;
    onIgnore: (s: PlanStatus) => void;
}> = ({ statuses, isOpen, onClose, t, onIgnore }) => {
    const missed = statuses.filter(s => s.overdue);

    return (
        <AdaptiveSheet open={isOpen} onClose={onClose} title={t('plan.overdue_title')}>
            <div className="mb-4 flex justify-center" style={{ color: 'var(--warn)' }}>
                <Icon icon={TriangleWarning} weight="Filled" size={30} />
            </div>
            {missed.length === 0 ? (
                <p className="py-4 text-center text-sm muted">{t('plan.overdue_none')}</p>
            ) : (
                <SegmentedList>
                    {missed.map(s => (
                        <OverdueRow key={s.plan.id} status={s} t={t} onIgnore={onIgnore} />
                    ))}
                </SegmentedList>
            )}
        </AdaptiveSheet>
    );
};

/**
 * One missed plan, in the monitoring notice's expandable-row idiom (`.li.mon`):
 * tapping the segmented row reveals its reminder actions.
 */
const OverdueRow: React.FC<{
    status: PlanStatus;
    t: (key: string) => string;
    onIgnore: (s: PlanStatus) => void;
}> = ({ status: s, t, onIgnore }) => {
    const [open, setOpen] = React.useState(false);
    const panelId = React.useId();
    const ignoreTimer = React.useRef<number | null>(null);
    React.useEffect(() => () => {
        if (ignoreTimer.current) window.clearTimeout(ignoreTimer.current);
    }, []);
    const timeOf = (ms: number) => {
        const d = new Date(ms);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };
    // Fold first, forgive after the collapse: the write removes this row, and the
    // strip's own exit should be seen before the row goes. The delay is the
    // disclosure's own --duration-base.
    const ignore = () => {
        setOpen(false);
        if (ignoreTimer.current) window.clearTimeout(ignoreTimer.current);
        ignoreTimer.current = window.setTimeout(() => {
            ignoreTimer.current = null;
            onIgnore(s);
        }, 250);
    };
    const toggle = () => {
        // Re-opening mid-fold interrupts the pending ignore.
        if (!open && ignoreTimer.current) {
            window.clearTimeout(ignoreTimer.current);
            ignoreTimer.current = null;
        }
        setOpen(value => !value);
    };

    return (
        <div className={`li mon${open ? ' open' : ''}`}>
            <div className="mon-head">
                <button
                    type="button"
                    className="mon-btn"
                    onClick={toggle}
                    aria-expanded={open}
                    aria-controls={panelId}
                >
                    <span className="ic am" aria-hidden="true"><Icon icon={TriangleWarning} size={22} /></span>
                    <div className="t">
                        <b>{s.plan.alias || t(`ester.${s.plan.ester}`)}</b>
                        <span className="s">{`${t('plan.overdue_missed_at')}: ${s.missed.map(timeOf).join(' · ')}`}</span>
                    </div>
                    {s.plan.dose ? <div className="r"><span>{s.plan.dose}</span></div> : null}
                    <SpriteIcon id="chev" />
                </button>
            </div>
            <div id={panelId} className="disclosure" data-open={open}>
                <div className="disclosure-inner">
                    <div className="overdue-actions">
                        <ReminderAdjustment plan={s.plan} nextDueUtcMs={s.nextDueUtcMs} t={t} />
                        <button type="button" className="btn" onClick={ignore}>{t('plan.overdue_ignore')}</button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default Home;



