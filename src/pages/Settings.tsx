import React, { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import Icon from '../components/Icon';
import Switch from '../components/Switch';
import { TimePage } from '../components/TimePage';
import { DOSE_DAY_DEFAULT_CUTOFF_MINUTES } from '../../shared/timezone';
import {
    Activity,
    CalendarDays,
    Check,
    ChevronRight,
    CircleOff,
    Clock3,
    CodeFile,
    Coffee,
    Database,
    Download,
    Droplet,
    Gauge,
    Globe,
    HardDrive,
    Info,
    LockKeyhole,
    Monitor,
    MonitorSmartphone,
    RefreshCw,
    Rewind,
    Settings2,
    Scan,
    Shield,
    RotateCcw,
    ShieldCheck,
    TestTube2,
    Trash2,
    TriangleWarning,
    Upload,
    UserCircle,
} from '../icons';
import type { IconComponent } from '../icons';
import type { Lang } from '../i18n/types';
import { AppTheme, APP_VERSION } from '../constants';
import {
    AntiandrogenChartMode,
    ANTIANDROGEN_CHART_MODES,
    DoseEvent,
    PKCustomParams,
    RecheckIntervals,
    DEFAULT_RECHECK_INTERVALS,
    OcrModelTier,
    CalibrationMethod,
    CalibrationHistoryMode,
    CalibrationResult,
    CalibrationRouteKey,
    CALIBRATION_METHODS,
    CALIBRATION_HISTORY_MODES,
    getRecheckReminders,
    visibleRecheckReminders,
    recheckDueKey,
} from '../../logic';
import { useHRTMode } from '../contexts/HRTModeContext';
import { formatDoseDayCutoff } from '../utils/helpers';
import { isNativeApp } from '../utils/native/platform';
import { openExternalUrl } from '../utils/native/externalLinks';
import MedPlanSettings from '../components/MedPlanSettings';
import { Icon as SpriteIcon } from '../ui/SvgDefs';
import { GEL_PRODUCTS_EVENT, readGelProducts, writeGelProducts, type GelProduct } from '../utils/gelProducts';
import { CalibrationAnimation } from '../components/CalibrationAnimation';
import type { DoseTemplate } from '../components/DoseForm';
import { useBackHandler } from '../utils/native/nativeBack';
import { checkNativeUpdate, fetchLatestApkUrl, SELF_UPDATE_ENABLED } from '../utils/native/nativeUpdate';
import { openUpdateSheet } from '../utils/updateSheet';
import {
    confirmLockDisabled,
    disableLock,
    enableLock,
    isAppLockEnabled,
    isBackgroundLock,
    lockAvailable,
    lockStatus,
    onEnrollmentReturn,
    openBiometricEnrollment,
    setAppLockFlag,
    setBackgroundLock,
    type LockStatus,
} from '../utils/security/appLock';
import {
    clearLocalCache,
    clearOwnerLocalData,
    getLocalStorageSummary,
    readDataKeyBase64,
    removeDataKeyBase64,
    writeDataKeyBase64,
    getOwnerUsername,
    type LocalStorageOwnerSummary,
    type LocalStorageSummary,
} from '../utils/security/secureStore';
import {
    cancelOcrModelDownload,
    deleteOcrModels,
    formatBytesMb,
    getOcrModelStatus,
    startOcrModelDownload,
    type OcrDownloadEvent,
    type OcrModelStatus,
} from '../utils/ocr/ocrModels';
import {
    AdaptiveSheet,
    ConnectedButtonGroup,
    CookiePolygon,
    HeaderBack,
    SegmentedList,
    SegmentedListItem,
    useMediaQuery,
} from '../ui/proto';

interface SettingsProps {
    t: (key: string) => string;
    lang: Lang;
    setLang: (lang: Lang) => void;
    theme: AppTheme;
    setTheme: (theme: AppTheme) => void;
    /** Saved dose templates, so a plan can import a drug from one. */
    doseTemplates: DoseTemplate[];
    languageOptions: { value: Lang; label: string }[];
    onImportJson: (text: string) => boolean | Promise<boolean>;
    labResults: any[];
    onExport: (encrypt: boolean, password?: string, legacy?: boolean) => Promise<string | null>;
    onQuickExport: (legacy?: boolean) => void;
    onClearAllEvents: () => void;
    onWipeDeviceData?: () => Promise<void>;
    currentUser?: { userId: string; username: string } | null;
    events: DoseEvent[];
    showDialog: (type: 'alert' | 'confirm', message: string, onConfirm?: () => void) => void;
    setIsDisclaimerOpen: (isOpen: boolean) => void;
    onShowIntro: () => void;
    /** Opens the open-source licence notice. */
    onOpenLicences?: () => void;
    /** Opens the tip jar (Buy Me a Coffee + crypto addresses). */
    onOpenDonate?: () => void;
    weight: number;
    setIsWeightModalOpen: (isOpen: boolean) => void;
    pkParams: PKCustomParams | null;
    onNavigateToPKParams: () => void;
    onNavigateToLanguage: () => void;
    onNavigateToAppearance: () => void;
    onNavigateToWeight: () => void;
    onNavigateToExport: () => void;
    onNavigateToImport: () => void;
    autoSync: boolean;
    setAutoSync: (v: boolean) => void;
    /** Whether anyone is signed in — the auto-sync toggle only means something then. */
    isLoggedIn: boolean;
    /** Which reading the Home card's anti-androgen column shows. */
    aaChartMode: AntiandrogenChartMode;
    setAaChartMode: (m: AntiandrogenChartMode) => void;
    /** Whether the overview hides the anti-androgen column entirely. */
    hideAA: boolean;
    setHideAA: (v: boolean) => void;
    /**
     * Minutes past midnight at which a dose-day starts; `0` files every record on
     * its own calendar day. A dose taken at 00:40 against a 23:30 regimen belongs
     * to the previous day, and this is what says so.
     */
    doseDayCutoff: number;
    setDoseDayCutoff: (minutes: number) => void;
    /** The user's re-check intervals — each individually adjustable. */
    recheckIntervals: RecheckIntervals;
    setRecheckIntervals: (v: RecheckIntervals) => void;
    /** Due-date keys already dismissed on this device. */
    dismissedRechecks: Record<string, string>;
    /** Close the reminder for this due date. */
    onDismissRecheck: (kind: string, due: string) => void;
    /** Which OCR model tier the lab scan uses. */
    ocrModelTier: OcrModelTier;
    setOcrModelTier: (tier: OcrModelTier) => void;
    /** Opt-in advanced gel modeling on the built-in PK engine. */
    gelAdvanced: boolean;
    setGelAdvanced: (enabled: boolean) => void;
    /** Which estimator personalises the curve, and how it is applied to history. */
    calibrationMethod: CalibrationMethod;
    setCalibrationMethod: (m: CalibrationMethod) => void;
    calibrationHistoryMode: CalibrationHistoryMode;
    setCalibrationHistoryMode: (m: CalibrationHistoryMode) => void;
    /** Opt-in per-route calibration isolation (injection / oral / transdermal). */
    calibrationRouteIsolation: boolean;
    setCalibrationRouteIsolation: (enabled: boolean) => void;
    /** The current fit, shown beside the choices as the live result. */
    calibration: CalibrationResult;
    /** Bumped by the shell when the user taps a tab, resetting mobile drill-in to the hub. */
    resetSignal?: number;
}

type SettingsCat = 'general' | 'algo' | 'plans' | 'reminders' | 'data' | 'about';
type MobileView = 'list' | SettingsCat;
/** The choices that drill one level further inside the detail pane. */
type SubPanel = 'aa' | 'dose_day' | 'gel' | 'calib' | 'ocr' | 'storage';

/** The master-detail breakpoint, the same one the M3E pages use for desktop. */
const DESKTOP_QUERY = '(min-width: 760px)';

/** Days → hours for the reminder ordering below (30.44 d/month, as logic.ts uses). */
const HOURS_PER_RECHECK_MONTH = 30.44 * 24;

let _savedCat: SettingsCat = 'general';
let _savedMobileView: MobileView = 'list';

/** Reset Settings back to its first-level menu (called on tab bar navigation). */
export function resetSettingsView(): void {
    _savedMobileView = 'list';
}

function RecheckIntervalRow({ label, value, onCommit }: {
    label: string;
    value: number;
    onCommit: (months: number) => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);

    return (
        <label className="li" style={{ cursor: 'default' }}>
            <div className="t"><b>{label}</b></div>
            <input
                type="number"
                min={1}
                max={120}
                inputMode="numeric"
                enterKeyHint="done"
                value={draft ?? String(value)}
                onChange={e => setDraft(e.currentTarget.value)}
                onBlur={e => {
                    const months = e.currentTarget.valueAsNumber;
                    setDraft(null);
                    if (Number.isFinite(months) && months !== value) onCommit(months);
                }}
                onKeyDown={e => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.currentTarget.blur();
                    }
                }}
                className="num-pill"
            />
        </label>
    );
}

/**
 * Settings, as an M3 Expressive master–detail page. AGENTS.md §2.4.
 *
 * Desktop is a 330px / 1fr split: the five categories are a persistent
 * SegmentedList with one detached, `--pric`-filled row, and the chosen category
 * is a 32px detail surface whose title is a heading rather than a back control.
 * Below 1024px only the hub exists; choosing a category swaps the hub for that
 * surface full-width, and the arrow comes back because that is the only way out.
 *
 * The two choices that used to expand inline (the anti-androgen readout and the
 * PK engine) are third-level panels inside the detail pane: their rows keep the
 * chosen value as a subtitle, and the panel keeps the HeaderBack arrow at every
 * width. Everything else is a real route and keeps its `onNavigateTo*` callback.
 */
const Settings: React.FC<SettingsProps> = ({
    t, lang, theme, languageOptions, onClearAllEvents, onWipeDeviceData, currentUser, events,
    showDialog, setIsDisclaimerOpen, onShowIntro,
    onOpenLicences,
    onOpenDonate,
    weight, pkParams, onNavigateToPKParams,
    onNavigateToLanguage, onNavigateToAppearance, onNavigateToWeight,
    onNavigateToExport, onNavigateToImport, autoSync, setAutoSync, isLoggedIn,
    aaChartMode, setAaChartMode,
    hideAA, setHideAA,
    doseDayCutoff, setDoseDayCutoff,
    recheckIntervals, setRecheckIntervals,
    dismissedRechecks, onDismissRecheck,
    gelAdvanced, setGelAdvanced,
    calibrationMethod, setCalibrationMethod,
    calibrationHistoryMode, setCalibrationHistoryMode,
    calibrationRouteIsolation, setCalibrationRouteIsolation,
    calibration,
    doseTemplates, labResults,
    resetSignal = 0,
}) => {
    const { mode, setMode } = useHRTMode();
    // Anti-androgens are a transfem concept: masculinising regimens use them never,
    // so both the entry row and the pane behind it are gated on the same value. The
    // pane needs its own gate — `sub` survives a mode switch, so opening the panel
    // and then flipping to masculinising used to leave it reachable.
    const aaAvailable = mode === 'transfem';
    // Bumped on every method change so the preview replays its morph instead of
    // sitting on the previous curve.
    const [calibrationReplay, setCalibrationReplay] = React.useState(0);
    const [customGels, setCustomGels] = useState<GelProduct[]>(() => readGelProducts());
    useEffect(() => {
        const sync = () => setCustomGels(readGelProducts());
        window.addEventListener(GEL_PRODUCTS_EVENT, sync);
        return () => window.removeEventListener(GEL_PRODUCTS_EVENT, sync);
    }, []);
    // Optimistic UI mirror for the route-isolation switch so the thumb and
    // collapsible route breakdown animate on frame 1 while PK recalibration
    // runs in a deferred transition without blocking the tap frame.
    const [routeIsoUi, setRouteIsoUi] = React.useState(calibrationRouteIsolation);
    const routeIsoTimerRef = React.useRef<number | null>(null);
    const pendingRouteIsoRef = React.useRef<boolean | null>(null);
    const setRouteIsoLatestRef = React.useRef(setCalibrationRouteIsolation);
    setRouteIsoLatestRef.current = setCalibrationRouteIsolation;
    const lastCalRoutesRef = React.useRef(calibration.routes);
    if (calibration.routes && calibration.routes.length > 0) {
        lastCalRoutesRef.current = calibration.routes;
    }
    useEffect(() => {
        if (pendingRouteIsoRef.current !== null) return;
        setRouteIsoUi(calibrationRouteIsolation);
    }, [calibrationRouteIsolation]);
    useEffect(() => () => {
        if (routeIsoTimerRef.current !== null) {
            window.clearTimeout(routeIsoTimerRef.current);
            routeIsoTimerRef.current = null;
        }
        if (pendingRouteIsoRef.current !== null) {
            const pending = pendingRouteIsoRef.current;
            pendingRouteIsoRef.current = null;
            setRouteIsoLatestRef.current(pending);
        }
    }, []);
    const handleToggleRouteIsolation = (next: boolean) => {
        setRouteIsoUi(next);
        pendingRouteIsoRef.current = next;
        if (routeIsoTimerRef.current !== null) window.clearTimeout(routeIsoTimerRef.current);
        routeIsoTimerRef.current = window.setTimeout(() => {
            routeIsoTimerRef.current = null;
            const committed = pendingRouteIsoRef.current;
            pendingRouteIsoRef.current = null;
            if (committed !== null) {
                React.startTransition(() => setRouteIsoLatestRef.current(committed));
            }
        }, 300);
    };
    const isDesktop = useMediaQuery(DESKTOP_QUERY);
    const [cat, setCat] = useState<SettingsCat>(_savedCat);
    const [mobileView, setMobileView] = useState<MobileView>(_savedMobileView);
    const [sub, setSub] = useState<SubPanel | null>(null);

    const lastResetSignalRef = React.useRef(resetSignal);
    useEffect(() => {
        if (resetSignal === lastResetSignalRef.current) return;
        lastResetSignalRef.current = resetSignal;
        _savedMobileView = 'list';
        setMobileView('list');
        setSub(null);
    }, [resetSignal]);
    const [selfHostUpdate, setSelfHostUpdate] = useState<{ version: string; latest: string; releaseUrl: string | null } | null>(null);
    const [selfHostUpdateDismissed, setSelfHostUpdateDismissed] = useState(false);

    useEffect(() => {
        if (import.meta.env.VITE_SELF_HOST !== '1') return;
        let cancelled = false;
        const origin = (import.meta.env.VITE_API_ORIGIN as string | undefined)?.replace(/\/+$/, '') || '';
        void fetch(`${origin}/version`, { cache: 'no-store' })
            .then(async (res) => (res.ok ? res.json() : null))
            .then((data: { version?: string | null; latest?: string | null; updateAvailable?: boolean; releaseUrl?: string | null } | null) => {
                if (cancelled || !data?.updateAvailable || !data.latest) return;
                setSelfHostUpdate({
                    version: data.version || APP_VERSION.replace(/^v/, ''),
                    latest: data.latest,
                    releaseUrl: data.releaseUrl ?? null,
                });
            })
            .catch(() => undefined);
        return () => { cancelled = true; };
    }, []);

    // ── App lock (Android only) ──────────────────────────────────────────────
    // `lockPresent` is false on web and on any build without the native bridge;
    // the rows simply do not exist there, which is also what keeps the Web/PWA
    // path untouched (app lock plan §12.9).
    const lockPresent = lockAvailable();
    const [lockOn, setLockOn] = useState(() => lockPresent && isAppLockEnabled());
    const [bgLock, setBgLock] = useState(() => lockPresent && isBackgroundLock());
    const [lockBusy, setLockBusy] = useState(false);
    const [lockNotice, setLockNotice] = useState<LockStatus | null>(null);
    const [ocrStatus, setOcrStatus] = useState<OcrModelStatus>(() => getOcrModelStatus());
    const [ocrDl, setOcrDl] = useState<OcrDownloadEvent | null>(null);
    const [ocrError, setOcrError] = useState<string | null>(null);
    const activeStorageOwner = currentUser?.userId ?? 'local';
    const [storageSummary, setStorageSummary] = useState<LocalStorageSummary>(() => getLocalStorageSummary(activeStorageOwner));
    const [storageBusy, setStorageBusy] = useState(false);
    const [pendingClearOwner, setPendingClearOwner] = useState<LocalStorageOwnerSummary | null>(null);
    const [storageConfirmKind, setStorageConfirmKind] = useState<'cache' | 'wipe' | null>(null);

    useEffect(() => {
        if (sub === 'storage') setStorageSummary(getLocalStorageSummary(activeStorageOwner));
    }, [sub, activeStorageOwner, events.length, labResults.length]);

    const formatStorageSize = (bytes: number): string => {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    };

    useEffect(() => {
        const onProgress = (event: Event) => {
            const detail = (event as CustomEvent<OcrDownloadEvent>).detail;
            if (!detail) return;
            if (detail.phase === 'done' || detail.phase === 'cancelled') {
                setOcrDl(null);
                setOcrError(null);
                setOcrStatus(getOcrModelStatus());
                return;
            }
            if (detail.phase === 'error') {
                setOcrDl(null);
                setOcrError(detail.error || t('scan.download_failed'));
                setOcrStatus(getOcrModelStatus());
                return;
            }
            setOcrError(null);
            setOcrDl(detail);
        };
        window.addEventListener('hrt-ocr-download', onProgress);
        return () => window.removeEventListener('hrt-ocr-download', onProgress);
    }, [t]);

    const toggleAppLock = (next: boolean) => {
        if (next) void enableAppLock();
        else void disableAppLock();
    };

    const enableAppLock = async (status: LockStatus = lockStatus()) => {
        if (!lockPresent) return;
        if (status !== 'ok') {
            setLockNotice(status);
            return;
        }
        const key = await readDataKeyBase64();
        if (!key) {
            showDialog('alert', t('settings.app_lock.enable_failed'));
            return;
        }
        setLockBusy(true);
        const result = await enableLock(key, t('settings.app_lock.title'), t('btn.cancel'));
        setLockBusy(false);
        if (!result.ok) {
            if (result.error !== 'cancelled') showDialog('alert', t('settings.app_lock.enable_failed'));
            return;
        }
        setAppLockFlag(true);
        try {
            await removeDataKeyBase64();
        } catch {
            // The flag is already set; initSecureStoreWithKey retries this on the
            // next unlocked start. Nothing user-visible depends on it now.
        }
        setLockOn(true);
    };

    const disableAppLock = async () => {
        setLockBusy(true);
        const result = await disableLock(t('settings.app_lock.title'), t('btn.cancel'));
        setLockBusy(false);
        if (!result.ok || !result.key) {
            if (result.error !== 'cancelled') showDialog('alert', t('settings.app_lock.enable_failed'));
            return;
        }
        // Restore the plugin entry before dropping the envelope: if this write
        // fails, the lock must stay on rather than leaving the key nowhere.
        try {
            await writeDataKeyBase64(result.key);
        } catch {
            showDialog('alert', t('settings.app_lock.enable_failed'));
            return;
        }
        confirmLockDisabled();
        setAppLockFlag(false);
        setLockOn(false);
    };

    /** Coming back from the system enrolment screen continues the toggle. */
    useEffect(() => {
        if (!lockNotice) return undefined;
        return onEnrollmentReturn(status => {
            if (status === 'ok') {
                setLockNotice(null);
                void enableAppLock('ok');
            } else {
                showDialog('alert', t('settings.app_lock.still_missing'));
            }
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lockNotice]);

    const lockNoticeDesc = (status: LockStatus): string => {
        switch (status) {
            case 'not_enrolled': return t('settings.app_lock.unavailable.not_enrolled');
            case 'weak_only': return t('settings.app_lock.unavailable.weak_only');
            case 'no_hardware': return t('settings.app_lock.unavailable.no_hardware');
            case 'hw_unavailable': return t('settings.app_lock.unavailable.hw_busy');
            default: return t('settings.app_lock.unavailable.not_enrolled');
        }
    };
    const canEnroll = lockNotice === 'not_enrolled' || lockNotice === 'weak_only';

    /**
     * Settings swaps whole panes in place. View Transitions give the outgoing
     * category/hub a real exit instead of letting React replace it on one frame;
     * reduced motion falls straight through.
     */
    const morphTo = (update: () => void) => {
        const go = () => flushSync(update);
        const transition = (document as Document & {
            startViewTransition?: (cb: () => void) => unknown;
        }).startViewTransition;
        // Desktop uses in-place master-detail panes; whole-page view transitions
        // cause full-screen shudder and are reserved for mobile full-screen drill-in.
        if (!isDesktop && transition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            transition.call(document, go);
        } else {
            go();
        }
    };

    const selectCat = (c: SettingsCat) => {
        _savedCat = c;
        morphTo(() => {
            setCat(c);
            setSub(null);
        });
    };

    const enterMobileCat = (c: SettingsCat) => {
        _savedCat = c;
        _savedMobileView = c;
        morphTo(() => {
            setCat(c);
            setMobileView(c);
            setSub(null);
        });
    };

    const exitMobileCat = () => {
        _savedMobileView = 'list';
        morphTo(() => {
            setMobileView('list');
            setSub(null);
        });
    };

    const openSub = (next: SubPanel) => morphTo(() => setSub(next));
    const closeSub = () => morphTo(() => setSub(prev => (prev === 'ocr' ? 'storage' : null)));

    // On mobile the category screen is an internal state below the `settings`
    // view, so system back must exit it before the view-level handler pops to
    // home. An open third-level panel is the topmost one and closes first.
    useBackHandler(mobileView !== 'list' || sub !== null, () => {
        if (sub !== null) {
            closeSub();
            return true;
        }
        exitMobileCat();
        return true;
    });

    const navTo = (fn: () => void, forCat: SettingsCat) => {
        _savedCat = forCat;
        _savedMobileView = forCat;
        fn();
    };

    const cats: { id: SettingsCat; label: string; icon: IconComponent; hint: string }[] = [
        { id: 'general', label: t('settings.group.general'), icon: Settings2, hint: [...(lockAvailable() ? [t('settings.app_lock.title')] : []), t('drawer.lang'), t('settings.theme')].join(' · ') },
        { id: 'algo', label: t('settings.group.algorithm'), icon: Gauge, hint: [t('cal.settings'), mode === 'transfem' ? t('settings.gel_advanced.title') : t('settings.pk_params')].join(' · ') },
        { id: 'plans', label: t('plan.title'), icon: Clock3, hint: t('plan.hint') },
        { id: 'reminders', label: t('settings.group.reminders'), icon: CalendarDays, hint: [t('settings.reminders.liver'), t('settings.reminders.estradiol')].join(' · ') },
        { id: 'data', label: t('settings.group.data'), icon: Database, hint: [t('export.title'), t('import.title'), t('settings.storage.title')].join(' · ') },
        { id: 'about', label: t('settings.group.about'), icon: Info, hint: selfHostUpdate && !selfHostUpdateDismissed ? `${selfHostUpdate.version} → ${selfHostUpdate.latest}` : [t('drawer.algorithm_credits'), t('licence.title')].join(' · ') },
    ];

    const chevron = <Icon icon={ChevronRight} size={18} />;

    // ── General ───────────────────────────────────────────────────────────────
    const aaLabel = hideAA ? t('settings.aa_display.none') : t(`settings.aa_display.${aaChartMode}`);

    // Remember the last non-zero cutoff so toggling Day Boundary off and back
    // on restores the user's chosen time instead of resetting to 04:00.
    const [isDoseDayPickerOpen, setIsDoseDayPickerOpen] = useState(false);
    const lastDoseDayCutoffRef = React.useRef(doseDayCutoff > 0 ? doseDayCutoff : DOSE_DAY_DEFAULT_CUTOFF_MINUTES);
    if (doseDayCutoff > 0) lastDoseDayCutoffRef.current = doseDayCutoff;
    const doseDayCutoffLabel = formatDoseDayCutoff(doseDayCutoff);
    const doseDayPickerDate = React.useMemo(() => {
        const date = new Date();
        const minutes = doseDayCutoff > 0 ? doseDayCutoff : lastDoseDayCutoffRef.current;
        date.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
        return date;
    }, [doseDayCutoff]);

    const renderGeneral = (): React.ReactNode => (
        <>
        <SegmentedList label={t('settings.group.general')}>
            <SegmentedListItem
                icon={Globe}
                title={t('drawer.lang')}
                subtitle={languageOptions.find(o => o.value === lang)?.label ?? lang}
                trailing={chevron}
                onClick={() => navTo(onNavigateToLanguage, 'general')}
            />
            <SegmentedListItem
                icon={Monitor}
                title={t('settings.theme')}
                subtitle={t(`theme.${theme}`)}
                trailing={chevron}
                onClick={() => navTo(onNavigateToAppearance, 'general')}
            />
            <SegmentedListItem
                icon={Activity}
                title={t('status.weight')}
                subtitle={`${weight} kg`}
                trailing={chevron}
                onClick={() => navTo(onNavigateToWeight, 'general')}
            />

            {isLoggedIn && (
                /* A switch is its own control, so this row is not a button: nesting
                   the switch inside one would leave two overlapping activation
                   targets and an invalid button-in-button tree. */
                <div className="li" style={{ cursor: 'default' }}>
                    <span className="ic"><Icon icon={RefreshCw} size={22} /></span>
                    <div className="t">
                        <b>{t('settings.auto_sync')}</b>
                        <span className="s" style={{ whiteSpace: 'normal' }}>{t('settings.auto_sync_desc')}</span>
                    </div>
                    <Switch checked={autoSync} onChange={setAutoSync} label={t('settings.auto_sync')} />
                </div>
            )}

            {lockPresent && (
                <>
                    <div className="li" style={{ cursor: 'default' }}>
                        <span className="ic"><Icon icon={LockKeyhole} size={22} /></span>
                        <div className="t">
                            <b>{t('settings.app_lock.title')}</b>
                            <span className="s" style={{ whiteSpace: 'normal' }}>{t('settings.app_lock.desc')}</span>
                        </div>
                        <Switch
                            checked={lockOn}
                            onChange={toggleAppLock}
                            disabled={lockBusy}
                            label={t('settings.app_lock.title')}
                        />
                    </div>
                    {lockOn && (
                        <div className="li" style={{ cursor: 'default' }}>
                            <span className="ic"><Icon icon={Clock3} size={22} /></span>
                            <div className="t">
                                <b>{t('settings.app_lock.relock_title')}</b>
                                <span className="s" style={{ whiteSpace: 'normal' }}>{t('settings.app_lock.relock_desc')}</span>
                            </div>
                            <Switch
                                checked={bgLock}
                                onChange={value => {
                                    setBackgroundLock(value);
                                    setBgLock(value);
                                }}
                                label={t('settings.app_lock.relock_title')}
                            />
                        </div>
                    )}
                </>
            )}
        </SegmentedList>

        <AdaptiveSheet
            open={lockNotice !== null}
            onClose={() => setLockNotice(null)}
            title={t('settings.app_lock.enroll_required_title')}
            closeLabel={t('btn.cancel')}
        >
            {lockNotice ? (
                <>
                    <p className="text-sm leading-relaxed" style={{ color: 'var(--color-m3-on-surface-variant)' }}>
                        {lockNoticeDesc(lockNotice)}
                    </p>
                    {canEnroll ? (
                        <p className="mt-3 text-sm leading-relaxed" style={{ color: 'var(--color-m3-on-surface-variant)' }}>
                            {t('settings.app_lock.enroll_required_desc')}
                        </p>
                    ) : null}
                    {canEnroll ? (
                        <button
                            type="button"
                            className="btn mt-5 w-full"
                            onClick={() => {
                                openBiometricEnrollment();
                                setLockNotice(null);
                            }}
                        >
                            {t('settings.app_lock.enroll_cta')}
                        </button>
                    ) : null}
                </>
            ) : null}
        </AdaptiveSheet>
        <div className="lab">{t('settings.group.display')}</div>
        <SegmentedList label={t('settings.group.display')}>
            {aaAvailable && (
                <SegmentedListItem
                    icon={Shield}
                    title={t('settings.aa_display')}
                    subtitle={aaLabel}
                    trailing={chevron}
                    onClick={() => openSub('aa')}
                />
            )}
            <SegmentedListItem
                icon={Clock3}
                title={t('settings.dose_day.title')}
                subtitle={doseDayCutoff > 0 ? doseDayCutoffLabel : t('settings.dose_day.off')}
                trailing={chevron}
                onClick={() => openSub('dose_day')}
            />
        </SegmentedList>
        </>
    );

    const DOSE_DAY_PRESETS = [120, 180, 240, 300, 360] as const;

    const renderDoseDayPanel = (): React.ReactNode => {
        const enabled = doseDayCutoff > 0;
        return (
            <div className="d-col" style={{ gap: 12 }}>
                <SegmentedList label={t('settings.dose_day.title')}>
                    <SegmentedListItem
                        icon={Clock3}
                        title={t('settings.dose_day.title')}
                        subtitle={t('settings.dose_day.desc')}
                        trailing={
                            <Switch
                                checked={enabled}
                                onChange={(nextOn) => setDoseDayCutoff(nextOn ? lastDoseDayCutoffRef.current : 0)}
                                label={t('settings.dose_day.title')}
                            />
                        }
                    />
                </SegmentedList>

                <div className={`m3e-collapse${enabled ? ' open' : ''}`} aria-hidden={!enabled}>
                    <div className="m3e-collapse-inner">
                        <div className="d-col" style={{ gap: 10 }}>
                            <div className="lab">{t('m3e.time.clock')}</div>
                            <ConnectedButtonGroup
                                options={DOSE_DAY_PRESETS.map(mins => ({
                                    value: String(mins),
                                    label: formatDoseDayCutoff(mins),
                                }))}
                                value={DOSE_DAY_PRESETS.includes(doseDayCutoff as (typeof DOSE_DAY_PRESETS)[number]) ? String(doseDayCutoff) : ''}
                                onChange={(v) => {
                                    const mins = Number(v);
                                    if (Number.isFinite(mins) && mins > 0) setDoseDayCutoff(mins);
                                }}
                                label={t('m3e.time.clock')}
                            />
                            <SegmentedList label={t('m3e.time.clock')}>
                                <SegmentedListItem
                                    icon={Clock3}
                                    title={<span className="tabular-nums">{formatDoseDayCutoff(enabled ? doseDayCutoff : lastDoseDayCutoffRef.current)}</span>}
                                    subtitle={t('m3e.time.clock')}
                                    trailing={chevron}
                                    onClick={() => setIsDoseDayPickerOpen(true)}
                                />
                            </SegmentedList>
                        </div>
                    </div>
                </div>

                <TimePage
                    open={isDoseDayPickerOpen}
                    mode="time"
                    showRestoreNow={false}
                    initialDate={doseDayPickerDate}
                    title={t('settings.dose_day.title')}
                    onClose={() => setIsDoseDayPickerOpen(false)}
                    onConfirm={date => {
                        const mins = date.getHours() * 60 + date.getMinutes();
                        setDoseDayCutoff(mins);
                        setIsDoseDayPickerOpen(false);
                    }}
                />
            </div>
        );
    };

    // ── Algorithm ─────────────────────────────────────────────────────────────
    // Two second-level entries, each drilling into a third level. They used to
    // live inside General, which both buried them and duplicated the calibration
    // controls that the checkup page also exposed.
    const renderAlgo = (): React.ReactNode => (
        <SegmentedList label={t('settings.group.algorithm')}>
            {/* Calibration is a model setting, not a transfem-only one. Hiding it in
                masculinising mode stranded anyone who switched modes with no way
                back to the estimator. */}
            <SegmentedListItem
                icon={Gauge}
                title={t('cal.settings')}
                subtitle={`${t(`cal.${calibrationMethod}`)} · ${t(`cal.${calibrationHistoryMode}`)}`}
                trailing={
                    <>
                        {calibration.n > 0 ? <span className="chip soft">{calibration.n} {t('cal.labs')}</span> : null}
                        {chevron}
                    </>
                }
                onClick={() => openSub('calib')}
            />
            {mode === 'transfem' && (
                <SegmentedListItem
                    icon={Droplet}
                    title={t('settings.gel_advanced.title')}
                    subtitle={gelAdvanced ? t('settings.gel_advanced.on') : t('settings.dose_day.off')}
                    trailing={chevron}
                    onClick={() => openSub('gel')}
                />
            )}
            <SegmentedListItem
                icon={Gauge}
                title={t('settings.pk_params')}
                trailing={
                    <>
                        {pkParams && (
                            <span className="chip warn">{t('pk.customized')}</span>
                        )}
                        {chevron}
                    </>
                }
                onClick={() => navTo(onNavigateToPKParams, 'algo')}
            />
        </SegmentedList>
    );

    // ── Third level: anti-androgen readout ────────────────────────────────────
    const aaOptions: { value: AntiandrogenChartMode | 'none'; label: string }[] = [
        ...ANTIANDROGEN_CHART_MODES.map(m => ({ value: m, label: t(`settings.aa_display.${m}`) })),
        // Hiding is its own choice, not a fifth reading: it leaves the remembered
        // mode alone, so turning it back on restores whichever reading was shown.
        { value: 'none', label: t('settings.aa_display.none') },
    ];

    const renderAaPanel = (): React.ReactNode => (
        <div className="flex flex-col gap-4">
            <ConnectedButtonGroup
                options={aaOptions}
                value={hideAA ? 'none' : aaChartMode}
                onChange={(value) => {
                    if (value === 'none') {
                        setHideAA(true);
                        return;
                    }
                    setHideAA(false);
                    setAaChartMode(value);
                }}
                label={t('settings.aa_display')}
                className="wrap"
            />
        </div>
    );

    // ── Third level: OCR model settings ───────────────────────────────────────
    const renderOcrPanel = (): React.ReactNode => {
        const isDownloading = Boolean(ocrDl) || ocrStatus.downloading;
        const total = ocrDl?.overallTotal || ocrStatus.requiredBytes;
        const done = ocrDl?.overallDownloaded ?? ocrStatus.installedBytes;
        const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

        const dlLabel = ocrDl?.phase === 'verifying'
            ? t('scan.download_verifying')
            : ocrDl?.fileKey === 'ori'
                ? t('scan.download_item_ori')
                : ocrDl?.fileKey === 'det'
                    ? t('scan.download_item_mmproj')
                    : ocrDl?.fileKey === 'rec' || ocrDl?.fileKey === 'dict'
                        ? t('scan.download_item_llm')
                        : t('scan.download_preparing');

        return (
            <div className="flex flex-col gap-4">
                <div className="card flex flex-col gap-2">
                    <b style={{ fontSize: 15 }}>{t('settings.ocr.model_name')}</b>
                    <span className="text-xs muted leading-relaxed">
                        {t('settings.ocr.status_line')
                            .replace('{status}', ocrStatus.installed ? t('settings.ocr.installed') : t('settings.ocr.not_installed'))
                            .replace('{size}', formatBytesMb(ocrStatus.installed ? ocrStatus.installedBytes : ocrStatus.requiredBytes))}
                    </span>
                    <span className="text-xs muted leading-relaxed">
                        {t('scan.req_storage')
                            .replace('{required}', formatBytesMb(ocrStatus.requiredBytes))
                            .replace('{free}', ocrStatus.freeStorageBytes > 0 ? formatBytesMb(ocrStatus.freeStorageBytes) : '—')}
                    </span>
                    <span className="text-xs muted leading-relaxed">
                        {t('scan.req_perf')
                            .replace('{ram}', ocrStatus.totalRamMb > 0 ? `${(ocrStatus.totalRamMb / 1024).toFixed(1)} GB` : '—')}
                    </span>
                </div>

                {ocrError && (
                    <p className="text-xs text-[var(--color-m3-error)] px-1">{ocrError}</p>
                )}

                {isDownloading ? (
                    <div className="card flex flex-col gap-3">
                        <div className="text-xs muted">{dlLabel}</div>
                        <div className="h-2 rounded-full bg-[var(--color-m3-surface-container-high)] overflow-hidden">
                            <div
                                className="h-full bg-[var(--color-m3-primary)] transition-[width] duration-200"
                                style={{ width: `${pct}%` }}
                            />
                        </div>
                        <div className="flex justify-between text-xs muted tabular-nums">
                            <span>{formatBytesMb(done)} / {formatBytesMb(total)}</span>
                            <span>{pct}%</span>
                        </div>
                        <button
                            type="button"
                            className="btn x"
                            onClick={() => {
                                cancelOcrModelDownload();
                                setOcrDl(null);
                                setOcrStatus(getOcrModelStatus());
                            }}
                        >
                            {t('btn.cancel')}
                        </button>
                    </div>
                ) : ocrStatus.installed ? (
                    <button
                        type="button"
                        className="btn danger-wide"
                        onClick={() => {
                            showDialog('confirm', t('settings.ocr.delete_confirm'), () => {
                                deleteOcrModels();
                                setOcrStatus(getOcrModelStatus());
                            });
                        }}
                    >
                        <Icon icon={Trash2} size={20} />
                        {t('settings.ocr.delete_btn')}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="btn"
                        onClick={() => {
                            setOcrError(null);
                            startOcrModelDownload();
                            setOcrStatus(getOcrModelStatus());
                        }}
                    >
                        <Icon icon={Download} size={18} />
                        {t('settings.ocr.download_btn')}
                    </button>
                )}
            </div>
        );
    };

    // ── Third level: advanced gel modeling ───────────────────────────────────
    const renderGelPanel = (): React.ReactNode => (
        <div className="d-col" style={{ gap: 12 }}>
            <SegmentedList label={t('settings.gel_advanced.title')}>
                <SegmentedListItem
                    icon={Droplet}
                    title={t('settings.gel_advanced.title')}
                    subtitle={t('settings.gel_advanced.desc')}
                    trailing={
                        <Switch
                            checked={gelAdvanced}
                            onChange={setGelAdvanced}
                            label={t('settings.gel_advanced.title')}
                        />
                    }
                />
            </SegmentedList>

            <div className={`m3e-collapse${gelAdvanced ? ' open' : ''}`} aria-hidden={!gelAdvanced}>
                <div className="m3e-collapse-inner">
                    <div className="d-col" style={{ gap: 10 }}>
                        <div className="lab">{t('settings.gel_advanced.factors_title')}</div>
                        <div
                            style={{
                                padding: '14px 16px',
                                borderRadius: 22,
                                background: 'var(--sch)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 8,
                                fontSize: 13,
                                lineHeight: 1.55,
                                color: 'var(--var)',
                            }}
                        >
                            {(['f1', 'f2', 'f3', 'f4'] as const).map(key => (
                                <div key={key} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                                    <span style={{ color: 'var(--pri)', flexShrink: 0, lineHeight: 1.55 }}>•</span>
                                    <span>{t(`settings.gel_advanced.${key}`)}</span>
                                </div>
                            ))}
                        </div>

                        {customGels.length > 0 && (
                            <>
                                <div className="lab">{t('settings.gel_advanced.custom_title')}</div>
                                <SegmentedList label={t('settings.gel_advanced.custom_title')}>
                                    {customGels.map(product => (
                                        <SegmentedListItem
                                            key={product.id}
                                            icon={Droplet}
                                            title={product.name}
                                            subtitle={`${product.concentrationMGmL} mg/mL · ${product.defaultAreaCM2} cm²`}
                                            trailing={
                                                <button
                                                    type="button"
                                                    className="icon-btn"
                                                    aria-label={t('btn.delete')}
                                                    onClick={() => writeGelProducts(customGels.filter(p => p.id !== product.id))}
                                                    style={{ color: 'var(--err)' }}
                                                >
                                                    <Icon icon={Trash2} size={18} />
                                                </button>
                                            }
                                        />
                                    ))}
                                </SegmentedList>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );

    // ── Third level: calibration ──────────────────────────────────────────────
    // The preview is the point of this panel: changing the estimator or the
    // history window re-draws the fitted curve above the choices, so the
    // difference between EKF and OU-Kalman is seen rather than read.
    const renderCalibPanel = (): React.ReactNode => (
        <div className="flex flex-col gap-4">
            {/* The animation is per-algorithm, and "关闭" has nothing to draw: no
                estimator means no fitted curve, so the card is not rendered at all.
                The key carries the history mode too, so flipping 前向/回顾 replays
                the sweep instead of silently leaving the old picture up. */}
            {calibrationMethod !== 'off' && (
                <CalibrationAnimation
                    key={`${calibrationReplay}:${calibrationHistoryMode}`}
                    method={calibrationMethod}
                    history={calibrationHistoryMode}
                />
            )}

            <ConnectedButtonGroup
                options={CALIBRATION_METHODS.map(m => ({ value: m, label: t(`cal.${m}`) }))}
                value={calibrationMethod}
                onChange={(next) => {
                    setCalibrationMethod(next);
                    setCalibrationReplay(n => n + 1);
                }}
                label={t('cal.method')}
            />

            {calibrationMethod !== 'off' && (
                <div className="flex flex-col gap-2">
                    <p className="lab" style={{ margin: '2px 4px 0' }}>{t('cal.history')}</p>
                    <ConnectedButtonGroup
                        options={CALIBRATION_HISTORY_MODES.map(m => ({ value: m, label: t(`cal.${m}`) }))}
                        value={calibrationHistoryMode}
                        onChange={(next) => {
                            setCalibrationHistoryMode(next);
                            setCalibrationReplay(n => n + 1);
                        }}
                        label={t('cal.history')}
                    />
                </div>
            )}

            {calibrationMethod !== 'off' && mode === 'transfem' && (
                <SegmentedList>
                    <div className="li" style={{ cursor: 'pointer' }} onClick={() => handleToggleRouteIsolation(!routeIsoUi)}>
                        <span className="ic p" aria-hidden="true">
                            <Icon icon={TestTube2} size={20} />
                        </span>
                        <div className="t">
                            <b>{t('cal.route_isolation')}</b>
                            <span className="s" style={{ whiteSpace: 'normal' }}>{t('cal.route_isolation_desc')}</span>
                        </div>
                        <div onClick={(e) => e.stopPropagation()}>
                            <Switch
                                checked={routeIsoUi}
                                onChange={handleToggleRouteIsolation}
                                label={t('cal.route_isolation')}
                            />
                        </div>
                    </div>
                </SegmentedList>
            )}

            {calibrationMethod === 'off' ? (
                <SegmentedList>
                    <div className="li no-hover" style={{ cursor: 'default' }}>
                        <span className="ic" aria-hidden="true">
                            <Icon icon={CircleOff} size={20} />
                        </span>
                        <div className="t">
                            <b>{t('cal.current')}</b>
                            <span className="s">{t('cal.off')}</span>
                        </div>
                    </div>
                </SegmentedList>
            ) : (
                <>
                    <div className="hero" style={{ borderRadius: 28, minHeight: 112, padding: '18px 20px' }}>
                        <CookiePolygon size={130} n={8} radius={58} className="deco" style={{ overflow: 'visible' }} />
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, position: 'relative' }}>
                            <span className="l">{t('cal.current')}</span>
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
                                {t(`cal.${calibrationMethod}`)}
                            </span>
                        </div>
                        <div className="row2" style={{ alignItems: 'flex-end', marginTop: 6 }}>
                            <div className="n" style={{ fontSize: 42 }}>
                                ×{calibration.scale.toFixed(2)}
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
                                {calibration.kMul !== 1 && (
                                    <div>
                                        <div style={{ fontSize: 11.5, opacity: 0.78 }}>k</div>
                                        <div style={{ fontSize: 17, fontWeight: 800, lineHeight: 1.2 }}>{calibration.kMul.toFixed(2)}×</div>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>

                    {(() => {
                        const candidateRoutes = (calibration.routes && calibration.routes.length > 0
                            ? calibration.routes
                            : lastCalRoutesRef.current
                        )?.filter(r => r.calibrated || calibration.uncalibratedRoutes?.includes(r.route)) ?? [];
                        const showRouteBreakdown = routeIsoUi && calibration.n > 0 && candidateRoutes.length > 0;
                        return (
                            <div
                                aria-hidden={!showRouteBreakdown}
                                style={{
                                    display: 'grid',
                                    gridTemplateRows: showRouteBreakdown ? '1fr' : '0fr',
                                    opacity: showRouteBreakdown ? 1 : 0,
                                    marginTop: showRouteBreakdown ? 0 : -16,
                                    transition: 'grid-template-rows .28s var(--spring-settled), opacity .2s var(--spring-effects), margin-top .28s var(--spring-settled)',
                                    pointerEvents: showRouteBreakdown ? 'auto' : 'none',
                                }}
                            >
                                <div style={{ overflow: 'hidden', minHeight: 0 }}>
                                    <div className="flex flex-col gap-2" style={{ paddingTop: 2 }}>
                                        <p className="lab" style={{ margin: '2px 4px 0' }}>{t('cal.by_route')}</p>
                                        <SegmentedList label={t('cal.by_route')}>
                                            {candidateRoutes.map((r) => {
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
                                    </div>
                                </div>
                            </div>
                        );
                    })()}
                </>
            )}

            {/* `关闭` is already one of the four methods above, so the wide danger
                button that repeated it has gone. */}
        </div>
    );

    // ── Plans ─────────────────────────────────────────────────────────────────
    // HRT mode sits above the plan: which mode the app is in is what the plan is
    // a plan *for*, so the choice belongs with the schedule.
    const renderPlans = (): React.ReactNode => (
        <div>
            <div className="mb-6">
                <p className="section-title">{t('settings.hrt_mode')}</p>
                <div className="mt-3">
                    <ConnectedButtonGroup
                        options={[
                            { value: 'transfem' as const, label: t('mode.transfem') },
                            { value: 'transmasc' as const, label: t('mode.transmasc') },
                        ]}
                        value={mode}
                        onChange={setMode}
                        label={t('settings.hrt_mode')}
                    />
                </div>
            </div>
            <MedPlanSettings muted="muted" on="text-m3e-on" doseTemplates={doseTemplates} events={events} />
        </div>
    );

    // ── Reminders ─────────────────────────────────────────────────────────────
    /** Whether any interval has drifted from the app default — what turns the
     *  reset row on. Same comparison `logic.ts` uses to label a custom interval. */
    const recheckIntervalsCustomized = (intervals: RecheckIntervals): boolean =>
        (Object.keys(DEFAULT_RECHECK_INTERVALS) as (keyof RecheckIntervals)[])
            .some(key => intervals[key] !== DEFAULT_RECHECK_INTERVALS[key]);

    const intervalRow = (label: string, field: keyof RecheckIntervals) => (
        <RecheckIntervalRow
            label={label}
            value={recheckIntervals[field]}
            onCommit={months => setRecheckIntervals({ ...recheckIntervals, [field]: months })}
        />
    );

    const intervalGroup = (title: string, rows: React.ReactNode): React.ReactNode => (
        <div className="flex flex-col gap-2">
            <p className="section-title px-1">{title}</p>
            <SegmentedList>{rows}</SegmentedList>
        </div>
    );

    const recheckKindLabel = (kind: string): string =>
        kind === 'potassium_spiro'
            ? t('settings.reminders.potassium')
            : kind === 'estradiol'
                ? t('settings.reminders.estradiol')
                : t('settings.reminders.liver');

    const renderReminders = (): React.ReactNode => {
        const isFtm = mode === 'transmasc';
        // The app's own schedule, which is also what the Lab page reminds from.
        // getRecheckReminders returns the boundaries already reached, so the
        // earliest one is the re-check to act on next. Masculinising therapy has
        // no estradiol/spironolactone schedule; showing those controls would be
        // advice for drugs the person is not taking.
        const due = visibleRecheckReminders(
            getRecheckReminders(events, Date.now() / 3_600_000, recheckIntervals, labResults),
            dismissedRechecks,
        ).filter(reminder => !isFtm || (reminder.kind !== 'estradiol' && reminder.kind !== 'potassium_spiro'));
        const next = [...due].sort(
            (a, b) => (a.startH + a.intervalMonths * HOURS_PER_RECHECK_MONTH)
                - (b.startH + b.intervalMonths * HOURS_PER_RECHECK_MONTH),
        )[0];
        const anchorDate = next
            ? new Date(next.startH * 3_600_000).toLocaleDateString(lang, { year: 'numeric', month: 'short', day: 'numeric' })
            : '';

        return (
            <div className="flex flex-col gap-6">
                {/* Leaf tile: the one suggestion on this page that is a state, not
                    a control, so it keeps the press shape without a click target. */}
                {/* The tile is a *state* — the next re-check that is due. With
                    nothing due there is no state to draw, so it is omitted rather
                    than filled with the help text the paragraph below already says. */}
                {next ? (
                <div className="tile b" style={{ cursor: 'default', minHeight: 104, position: 'relative' }}>
                    <button
                        type="button"
                        className="icon-del"
                        onClick={() => onDismissRecheck(next.kind, recheckDueKey(next))}
                        aria-label={t('monitor.recheck.dismiss')}
                        style={{ position: 'absolute', top: 8, right: 8, color: 'inherit' }}
                    >
                        <SpriteIcon id="x" />
                    </button>
                    <span className="l">{t('settings.group.reminders')}</span>
                    <span style={{ fontSize: 15, fontWeight: 700 }}>{recheckKindLabel(next.kind)}</span>
                    <span className="l" style={{ whiteSpace: 'normal', lineHeight: 1.5 }}>
                        {t(next.basis === 'last_check' ? 'monitor.recheck.basis_check' : 'monitor.recheck.basis')
                            .replace('{drug}', t(`ester.${next.ester}`))
                            .replace('{date}', anchorDate)}
                    </span>
                    <span className="chip" style={{ alignSelf: 'flex-start', background: 'rgba(255,255,255,.16)', color: 'inherit' }}>
                        {t('monitor.recheck.title')}
                    </span>
                </div>
                ) : null}

                {isFtm && (
                    <div className="card" style={{ background: 'var(--terc)', color: 'var(--onterc)' }}>
                        <b style={{ fontSize: 15 }}>{t('settings.reminders.ftm_title')}</b>
                        <p style={{ margin: '6px 0 0', fontSize: 12.5, lineHeight: 1.55 }}>{t('settings.reminders.ftm_desc')}</p>
                    </div>
                )}

                {intervalGroup(t(isFtm ? 'settings.reminders.liver_ftm' : 'settings.reminders.liver'), (
                    <>
                        {intervalRow(t('settings.reminders.phase'), 'liverFirstPhaseMonths')}
                        {intervalRow(t('settings.reminders.early'), 'liverEarlyMonths')}
                        {intervalRow(t('settings.reminders.after'), 'liverMonths')}
                    </>
                ))}
                {!isFtm && intervalGroup(t('settings.reminders.potassium'), (
                    <>
                        {intervalRow(t('settings.reminders.phase'), 'potassiumFirstPhaseMonths')}
                        {intervalRow(t('settings.reminders.early'), 'potassiumEarlyMonths')}
                        {intervalRow(t('settings.reminders.after'), 'potassiumMonths')}
                    </>
                ))}
                {!isFtm && intervalGroup(t('settings.reminders.estradiol'), (
                    intervalRow(t('settings.reminders.interval'), 'estradiolMonths')
                ))}

                {/* Reset, as a row in its own list so it reads as one of this
                    page's controls rather than a floating button. Disabled while
                    every interval already matches the default — the same
                    nothing-to-do state the data group's clear button uses. */}
                <SegmentedList>
                    <SegmentedListItem
                        icon={RotateCcw}
                        title={t('settings.reminders.reset')}
                        subtitle={t('settings.reminders.reset_desc')}
                        disabled={!recheckIntervalsCustomized(recheckIntervals)}
                        onClick={() => setRecheckIntervals({ ...DEFAULT_RECHECK_INTERVALS })}
                    />
                </SegmentedList>
            </div>
        );
    };

    // ── Storage Management ────────────────────────────────────────────────────
    const renderStoragePanel = (): React.ReactNode => {
        const ownerDisplayName = (entry: LocalStorageOwnerSummary): string => {
            if (currentUser && entry.owner === currentUser.userId) {
                return t('settings.storage.current_account').replace('{name}', currentUser.username);
            }
            if (entry.owner === 'local') {
                return t('settings.storage.guest_local');
            }
            const remembered = getOwnerUsername(entry.owner);
            if (remembered) {
                return remembered;
            }
            return t('settings.storage.other_account').replace('{id}', entry.owner.slice(0, 8));
        };

        const confirmClearOwner = () => {
            if (!pendingClearOwner || storageBusy) return;
            const target = pendingClearOwner;
            setStorageBusy(true);
            void clearOwnerLocalData(target.owner)
                .finally(() => {
                    setPendingClearOwner(null);
                    setStorageSummary(getLocalStorageSummary(activeStorageOwner));
                    setStorageBusy(false);
                    if (target.owner === activeStorageOwner && typeof window !== 'undefined') {
                        window.location.reload();
                    }
                });
        };

        const confirmClearCache = () => {
            if (storageBusy) return;
            setStorageBusy(true);
            void clearLocalCache()
                .finally(() => {
                    setStorageConfirmKind(null);
                    setStorageSummary(getLocalStorageSummary(activeStorageOwner));
                    setStorageBusy(false);
                });
        };

        const confirmWipeDevice = () => {
            if (!onWipeDeviceData || storageBusy) return;
            setStorageBusy(true);
            void onWipeDeviceData()
                .finally(() => {
                    setStorageConfirmKind(null);
                    setStorageSummary(getLocalStorageSummary(activeStorageOwner));
                    setStorageBusy(false);
                });
        };

        return (
            <div className="flex flex-col gap-6">
                <SegmentedList label={t('settings.storage.overview')}>
                    {storageSummary.owners.map(entry => {
                        const isActive = entry.owner === activeStorageOwner;
                        const hasData = entry.keyCount > 0 || entry.doseCount > 0 || entry.labCount > 0;
                        return (
                            <SegmentedListItem
                                key={entry.owner}
                                icon={entry.owner === 'local' ? Database : UserCircle}
                                leadingTone={isActive ? 'primary' : 'default'}
                                title={ownerDisplayName(entry)}
                                subtitle={t('settings.storage.records_desc')
                                    .replace('{doses}', String(entry.doseCount))
                                    .replace('{labs}', String(entry.labCount))}
                                trailing={<span className="tabular-nums">{formatStorageSize(entry.bytes)}</span>}
                                disabled={storageBusy || !hasData}
                                onClick={() => setPendingClearOwner(entry)}
                            />
                        );
                    })}
                    <div className="li" style={{ cursor: 'default' }}>
                        <span className="ic"><Icon icon={HardDrive} size={20} /></span>
                        <div className="t">
                            <b>{t('settings.storage.cache')}</b>
                            <span className="s">{t('settings.storage.cache_desc')}</span>
                        </div>
                        <span className="r tabular-nums">{formatStorageSize(storageSummary.cacheBytes)}</span>
                    </div>
                    {ocrStatus.supported && (
                        <SegmentedListItem
                            icon={Scan}
                            title={t('settings.ocr.title')}
                            subtitle={ocrStatus.installed
                                ? `${t('settings.ocr.installed')} · ${formatBytesMb(ocrStatus.installedBytes)}`
                                : t('settings.ocr.not_installed')}
                            trailing={chevron}
                            onClick={() => {
                                setOcrStatus(getOcrModelStatus());
                                openSub('ocr');
                            }}
                        />
                    )}
                </SegmentedList>

                <AdaptiveSheet
                    open={pendingClearOwner !== null}
                    onClose={() => { if (!storageBusy) setPendingClearOwner(null); }}
                    title={pendingClearOwner ? ownerDisplayName(pendingClearOwner) : ''}
                    closeLabel={t('btn.cancel')}
                    footer={
                        <button
                            type="button"
                            className="btn"
                            disabled={storageBusy}
                            onClick={confirmClearOwner}
                            style={{
                                width: '100%',
                                height: 48,
                                borderRadius: 24,
                                background: 'var(--errc)',
                                color: 'var(--err)',
                                opacity: storageBusy ? 0.55 : 1,
                            }}
                        >
                            <Icon icon={Trash2} size={18} />
                            {t('btn.delete')}
                        </button>
                    }
                >
                    {pendingClearOwner && (
                        <div className="flex flex-col gap-4">
                            <SegmentedList label={ownerDisplayName(pendingClearOwner)}>
                                <div className="li" style={{ cursor: 'default' }}>
                                    <span className={`ic${pendingClearOwner.owner === activeStorageOwner ? ' p' : ''}`}>
                                        <Icon icon={pendingClearOwner.owner === 'local' ? Database : UserCircle} size={20} />
                                    </span>
                                    <div className="t">
                                        <b>{ownerDisplayName(pendingClearOwner)}</b>
                                        <span className="s">
                                            {t('settings.storage.records_desc')
                                                .replace('{doses}', String(pendingClearOwner.doseCount))
                                                .replace('{labs}', String(pendingClearOwner.labCount))}
                                        </span>
                                    </div>
                                    <span className="r tabular-nums">{formatStorageSize(pendingClearOwner.bytes)}</span>
                                </div>
                            </SegmentedList>
                            <p className="text-sm leading-relaxed" style={{ margin: 0, color: 'var(--var)' }}>
                                {t('settings.storage.clear_owner_confirm').replace('{name}', ownerDisplayName(pendingClearOwner))}
                            </p>
                        </div>
                    )}
                </AdaptiveSheet>

                <SegmentedList label={t('settings.storage.actions')}>
                    <SegmentedListItem
                        icon={RefreshCw}
                        title={t('settings.storage.clear_cache')}
                        subtitle={t('settings.storage.clear_cache_desc')}
                        disabled={storageBusy || storageSummary.cacheKeyCount === 0}
                        onClick={() => setStorageConfirmKind('cache')}
                    />
                    <SegmentedListItem
                        icon={Trash2}
                        title={t('drawer.clear')}
                        subtitle={t('settings.storage.clear_events_desc')}
                        disabled={storageBusy || !events.length}
                        onClick={onClearAllEvents}
                    />
                </SegmentedList>

                {onWipeDeviceData && (
                    <button
                        type="button"
                        onClick={() => setStorageConfirmKind('wipe')}
                        disabled={storageBusy || storageSummary.totalBytes === 0}
                        className="btn danger-wide"
                        style={{ opacity: !storageBusy && storageSummary.totalBytes > 0 ? 1 : .45 }}
                    >
                        <Icon icon={Trash2} size={20} />
                        {t('settings.storage.wipe_device')}
                    </button>
                )}

                <AdaptiveSheet
                    open={storageConfirmKind !== null}
                    onClose={() => { if (!storageBusy) setStorageConfirmKind(null); }}
                    title={storageConfirmKind === 'wipe' ? t('settings.storage.wipe_device') : t('settings.storage.clear_cache')}
                    closeLabel={t('btn.cancel')}
                    footer={
                        storageConfirmKind === 'wipe' ? (
                            <button
                                type="button"
                                className="btn"
                                disabled={storageBusy}
                                onClick={confirmWipeDevice}
                                style={{
                                    width: '100%',
                                    height: 48,
                                    borderRadius: 24,
                                    background: 'var(--errc)',
                                    color: 'var(--err)',
                                    opacity: storageBusy ? 0.55 : 1,
                                }}
                            >
                                <Icon icon={Trash2} size={18} />
                                {t('settings.storage.wipe_device')}
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="btn"
                                disabled={storageBusy}
                                onClick={confirmClearCache}
                                style={{
                                    width: '100%',
                                    height: 48,
                                    borderRadius: 24,
                                    opacity: storageBusy ? 0.55 : 1,
                                }}
                            >
                                <Icon icon={RefreshCw} size={18} />
                                {t('settings.storage.clear_cache')}
                            </button>
                        )
                    }
                >
                    {storageConfirmKind === 'wipe' ? (
                        <div className="flex flex-col gap-3">
                            <p className="text-sm leading-relaxed" style={{ margin: 0, color: 'var(--var)' }}>
                                {t('settings.storage.wipe_device_confirm')}
                            </p>
                            <p className="text-sm leading-relaxed" style={{ margin: 0, color: 'var(--err)' }}>
                                {t('settings.storage.wipe_device_confirm_2')}
                            </p>
                        </div>
                    ) : storageConfirmKind === 'cache' ? (
                        <p className="text-sm leading-relaxed" style={{ margin: 0, color: 'var(--var)' }}>
                            {t('settings.storage.clear_cache_confirm')}
                        </p>
                    ) : null}
                </AdaptiveSheet>
            </div>
        );
    };

    // ── Data ──────────────────────────────────────────────────────────────────
    const renderData = (): React.ReactNode => (
        <div className="flex flex-col gap-6">
            <SegmentedList label={t('settings.group.data')}>
                <SegmentedListItem
                    icon={Download}
                    title={t('export.title')}
                    trailing={chevron}
                    onClick={() => navTo(onNavigateToExport, 'data')}
                />
                <SegmentedListItem
                    icon={Upload}
                    title={t('import.title')}
                    trailing={chevron}
                    onClick={() => navTo(onNavigateToImport, 'data')}
                />
                <SegmentedListItem
                    icon={HardDrive}
                    title={t('settings.storage.title')}
                    trailing={chevron}
                    onClick={() => openSub('storage')}
                />
            </SegmentedList>
        </div>
    );

    // ── About ─────────────────────────────────────────────────────────────────
    const renderAbout = (): React.ReactNode => (
        <div className="d-col">
            {selfHostUpdate && !selfHostUpdateDismissed ? (
                <div
                    className="card"
                    role="status"
                    style={{
                        background: 'var(--warnc)',
                        color: 'var(--onterc)',
                        padding: '10px 12px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                    }}
                >
                    <p className="sub" style={{ margin: 0, color: 'inherit', lineHeight: 1.45 }}>
                        {`${selfHostUpdate.version} → ${selfHostUpdate.latest} · `}
                        <code>sh hrt.sh update</code>
                        {' / '}
                        <code>./hrt.ps1 update</code>
                    </p>
                    <button
                        type="button"
                        className="icon-del"
                        onClick={() => setSelfHostUpdateDismissed(true)}
                        aria-label={t('btn.close')}
                        style={{ color: 'inherit', width: 32, height: 32 }}
                    >
                        <SpriteIcon id="x" />
                    </button>
                </div>
            ) : null}
        <SegmentedList label={t('settings.group.about')}>
            <div className="li" style={{ cursor: 'default' }}>
                <div className="t">
                    <b>{t('settings.version')}</b>
                </div>
                <span className="r tabular-nums">{APP_VERSION.replace(/^v/, '')}</span>
            </div>

            {onOpenDonate && (
                <SegmentedListItem
                    icon={Coffee}
                    title={t('settings.donate')}
                    subtitle={t('settings.donate_desc')}
                    trailing={chevron}
                    onClick={onOpenDonate}
                />
            )}

            {/* The update item is the Android self-updater's entry point. A channel
                that does not self-update (F-Droid) has no business offering it —
                the store owns that job, and a hidden entry point would still be one. */}
            {isNativeApp() && SELF_UPDATE_ENABLED && (
                <SegmentedListItem
                    icon={RefreshCw}
                    title={t('settings.check_updates.title')}
                    subtitle={t('settings.check_updates.version').replace('{version}', APP_VERSION.replace(/^v/, ''))}
                    trailing={chevron}
                    onClick={() => {
                        void checkNativeUpdate().then(update => {
                            if (!update) {
                                showDialog('alert', `${t('settings.check_updates.latest')} (${APP_VERSION.replace(/^v/, '')})`);
                                return;
                            }
                            // The same M3E sheet the background notice opens. Answering with
                            // a text dialog would start a download whose progress is drawn
                            // somewhere else — which is exactly what this used to do, and
                            // why "确定" looked like it did nothing.
                            openUpdateSheet(update);
                        }).catch(() => showDialog('alert', t('settings.check_updates.error')));
                    }}
                />
            )}

            {/* The Android app, for a web visitor: a direct link to the signed APK.
                Not shown inside the native app (which updates itself), so the two
                are mutually exclusive. The URL comes from the update manifest. */}
            {!isNativeApp() && (
                <SegmentedListItem
                    icon={MonitorSmartphone}
                    title={t('settings.download_android')}
                    subtitle={t('settings.download_android_desc')}
                    trailing={chevron}
                    onClick={async () => void openExternalUrl(await fetchLatestApkUrl())}
                />
            )}

            {/* Algorithm attribution. Required by the upstream project's README,
                and it is the honest thing regardless: the model is not our work. */}
            <SegmentedListItem
                icon={TestTube2}
                title={t('drawer.algorithm_credits')}
                subtitle={t('drawer.algorithm_credits_desc')}
                trailing={chevron}
                onClick={() => showDialog('confirm', t('drawer.algorithm_confirm'), () => void openExternalUrl('https://github.com/LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test'))}
            />

            {/* This project's own repository — distinct from the algorithm row. */}
            <SegmentedListItem
                icon={CodeFile}
                title={t('drawer.github')}
                subtitle={t('drawer.github_desc')}
                trailing={chevron}
                onClick={() => showDialog('confirm', t('drawer.github_confirm'), () => void openExternalUrl('https://github.com/xingqimiao/Kira-HRT-Tracker'))}
            />

            <SegmentedListItem
                icon={TriangleWarning}
                title={t('drawer.disclaimer')}
                subtitle={t('drawer.disclaimer_desc')}
                trailing={chevron}
                onClick={() => setIsDisclaimerOpen(true)}
            />

            <SegmentedListItem
                icon={Shield}
                title={t('settings.privacy')}
                subtitle={t('settings.privacy_desc')}
                trailing={chevron}
                onClick={() => showDialog('confirm', t('settings.privacy_confirm'), () => void openExternalUrl('https://kiramyao.com/privacy'))}
            />

            {onOpenLicences && (
                <SegmentedListItem
                    icon={ShieldCheck}
                    title={t('licence.title')}
                    subtitle={t('licence.row_desc')}
                    trailing={chevron}
                    onClick={onOpenLicences}
                />
            )}

            {/* The intro only ever shows itself once, so this is the only way back. */}
            <SegmentedListItem
                icon={Rewind}
                title={t('settings.show_intro')}
                trailing={chevron}
                onClick={onShowIntro}
            />
        </SegmentedList>
        </div>
    );

    // ── Pane ──────────────────────────────────────────────────────────────────
    const aaPane = sub === 'aa' && aaAvailable;
    const gelPane = sub === 'gel' && aaAvailable;
    const paneTitle = aaPane
        ? t('settings.aa_display')
        : sub === 'dose_day'
            ? t('settings.dose_day.title')
            : gelPane
            ? t('settings.gel_advanced.title')
            : sub === 'calib'
                ? t('cal.settings')
                : sub === 'ocr'
                    ? t('settings.ocr.title')
                    : sub === 'storage'
                        ? t('settings.storage.title')
                        : cats.find(c => c.id === cat)?.label ?? t('nav.settings');

    const paneBody: React.ReactNode = aaPane
        ? renderAaPanel()
        : sub === 'dose_day'
            ? renderDoseDayPanel()
            : gelPane
            ? renderGelPanel()
            : sub === 'calib'
                ? renderCalibPanel()
                : sub === 'ocr'
                    ? renderOcrPanel()
                    : sub === 'storage'
                        ? renderStoragePanel()
                        : cat === 'general'
                ? renderGeneral()
                : cat === 'algo'
                ? renderAlgo()
                : cat === 'plans'
                    ? renderPlans()
                    : cat === 'reminders'
                        ? renderReminders()
                        : cat === 'data'
                            ? renderData()
                            : renderAbout();

    return (
        <div className="pg on" id="p3">
            <div className="d-split">
                <nav
                    id="hub"
                    aria-label={t('nav.settings')}
                    className="d-col"
                    style={isDesktop || mobileView === 'list' ? undefined : { display: 'none' }}
                >
                    <h1 style={{ margin: '2px 6px 4px' }}>{t('nav.settings')}</h1>
                    <SegmentedList bigIcons label={t('nav.settings')}>
                        {cats.map(({ id, label, icon, hint }) => (
                            <SegmentedListItem
                                key={id}
                                icon={icon}
                                title={label}
                                subtitle={hint}
                                active={isDesktop && cat === id}
                                trailing={isDesktop ? undefined : <Icon icon={ChevronRight} size={18} />}
                                onClick={() => (isDesktop ? selectCat(id) : enterMobileCat(id))}
                            />
                        ))}
                    </SegmentedList>
                </nav>

                <section
                    id="sd"
                    aria-label={paneTitle}
                    className="d-col detail-pane"
                    style={isDesktop || mobileView !== 'list' ? undefined : { display: 'none' }}
                >
                    <HeaderBack
                        title={paneTitle}
                        showArrow={!isDesktop || sub !== null}
                        onBack={sub !== null ? closeSub : exitMobileCat}
                        backLabel={t('core.back')}
                    />
                    <div key={`${cat}:${sub ?? 'root'}`} className="d-col m3e-rise">
                        {paneBody}
                    </div>
                </section>
            </div>
        </div>
    );
};
export default Settings;











