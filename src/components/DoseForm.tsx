import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useTranslation } from '../contexts/LanguageContext';
import { useDialog } from '../contexts/DialogContext';
import { useHRTMode } from '../contexts/HRTModeContext';
import {
    DoseEvent,
    Ester,
    ExtraKey,
    GEL_COAPPLICATION_DEFAULT_INDEX,
    GEL_COAPPLICATION_OPTIONS,
    GEL_COVERAGE_DEFAULT_INDEX,
    GEL_COVERAGE_OPTIONS,
    GEL_DEFAULT_PRODUCT_ID,
    GEL_PRODUCT_OPTIONS,
    GEL_SITE_ORDER,
    Route,
    SL_TIER_ORDER,
    SublingualTierParams,
    VehicleType,
    getDoseAdvisory,
    getToE2Factor,
    isTestosteroneEster,
} from '../../logic';
import { hasAdvancedGelExtras } from '../../shared/gelModel';
import { GEL_PRODUCTS_EVENT, readGelProducts, type GelProduct } from '../utils/gelProducts';
import GelDoseReference from './dose_form/GelDoseReference';
import { activePatches } from '../utils/medPlan/medPlan';
import { LOCALE_MAP } from '../utils/helpers';
import { Icon } from '../ui/SvgDefs';
import { useMediaQuery } from '../ui/proto';
import { TimePage } from './TimePage';
import { cookie } from '../ui/cookie';
import type { QuickDose } from './dose_form/QuickDoseButtons';
import {
    CATEGORIES,
    DRUGS,
    categoriesOf,
    categoryForEster,
    drugShortName,
    drugTitle,
    drugsFor,
    findDrug,
    firstDrugOf,
    matchDrug,
    modeOf,
    routesFor,
    type CatId,
    type DoseMode,
    type DrugDef,
} from './dose_form/catalog';
import './dose_form/m3e-add-dose.css';

export interface DoseTemplate {
    id: string;
    name: string;
    /** Full capsule label. Older templates have no label and are recomputed. */
    label?: string;
    /** The UI drug this template was saved from, when known. */
    drugId?: string;
    /** Which panel mode owns the template. Legacy templates have no field. */
    mode?: DoseMode;
    route: Route;
    ester: Ester;
    doseMG: number;
    extras: Partial<Record<ExtraKey, number>>;
    createdAt: number;
}

interface DoseFormProps {
    eventToEdit: DoseEvent | null;
    onSave: (event: DoseEvent) => void;
    onCancel: () => void;
    onDelete: (id: string) => void;
    templates: DoseTemplate[];
    onSaveTemplate: (template: DoseTemplate) => void;
    onDeleteTemplate: (id: string) => void;
    hideHeader?: boolean;
    accentSubmit?: boolean;
    hideTime?: boolean;
    hideTemplates?: boolean;
    addMode?: boolean;
    quickDoses?: QuickDose[];
    onAddQuickDose?: (dose: QuickDose) => void;
    onDeleteQuickDose?: (id: string) => void;
    events?: DoseEvent[];
    /** Opt-in advanced gel modeling controls (product, coverage, co-application, wash-off). */
    gelAdvanced?: boolean;
}

type PatchMode = 'rate' | 'total';

const COOKIE_D = cookie(0, 0, 72, 9, 0.09).d;

const trimNumber = (value: number): string => {
    if (!Number.isFinite(value)) return '0';
    const fixed = value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
    return fixed === '' || fixed === '-' ? '0' : fixed;
};

const decimalsOf = (step: number): number => {
    const text = String(step);
    const dot = text.indexOf('.');
    return dot < 0 ? 0 : text.length - dot - 1;
};

const roundToStep = (value: number, step: number): number => {
    if (!Number.isFinite(value)) return 0;
    const decimals = Math.max(decimalsOf(step), 3);
    return Number(value.toFixed(decimals));
};

/**
 * Map a legacy custom theta (a record saved before the custom control was
 * removed) to the nearest defined tier, so editing it does not silently change
 * the curve to the default standard tier.
 */
const tierForTheta = (theta: number): number => {
    const points = SL_TIER_ORDER.map((key, idx) => ({ idx, theta: SublingualTierParams[key].theta }));
    let best = points[0];
    for (const p of points) {
        if (Math.abs(p.theta - theta) < Math.abs(best.theta - theta)) best = p;
    }
    return best.idx;
};

/**
 * The add/edit dose panel.
 *
 * Geometry and motion come from docs/m3e-add-dose-prototype.html. The catalogue
 * lives in `catalog.ts`, and every value written back is still a `DoseEvent`:
 * the panel is a recorder, not a second data model.
 *
 * Two things the prototype does not show but the app must keep: editing an
 * existing record (prefill + delete), and the safety advisory / injection guide.
 * They are rendered as ordinary `.li` rows so the segmented list's first/last
 * radii stay intact.
 */
const DoseForm: React.FC<DoseFormProps> = ({
    eventToEdit,
    onSave,
    onCancel,
    onDelete,
    templates,
    onSaveTemplate,
    onDeleteTemplate,
    hideHeader = false,
    accentSubmit = false,
    hideTime = false,
    hideTemplates = false,
    addMode = false,
    quickDoses,
    onAddQuickDose,
    onDeleteQuickDose,
    events = [],
    gelAdvanced = false,
}) => {
    const { t, lang } = useTranslation();
    const { showDialog } = useDialog();
    const { isTransmasc } = useHRTMode();
    const mode: DoseMode = modeOf(isTransmasc);
    const locale = LOCALE_MAP[lang] || 'en-US';
    const isEditingExisting = !!eventToEdit && !addMode;
    const showGelAdvanced = mode === 'mtf' && (gelAdvanced || Boolean(eventToEdit && hasAdvancedGelExtras(eventToEdit.extras)));

    // ——— Initial state, derived from the record being edited (if any) ———
    const initialDrug = useMemo<DrugDef>(() => {
        if (eventToEdit) {
            return matchDrug(mode, eventToEdit.route, eventToEdit.ester) ?? DRUGS[mode][0];
        }
        return firstDrugOf(mode, 'hrt', routesFor(mode, 'hrt')[0].id);
        // Only the first mount is described here; a later record is hydrated by the effect.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const initialPatchMode: PatchMode = (() => {
        if (eventToEdit?.route !== Route.patchApply) return 'rate';
        const rate = eventToEdit.extras?.[ExtraKey.releaseRateUGPerDay];
        return typeof rate === 'number' ? 'rate' : 'total';
    })();

    const initialDose = (() => {
        if (!eventToEdit) return initialDrug.def;
        if (eventToEdit.route === Route.patchApply && initialPatchMode === 'rate') {
            return eventToEdit.extras?.[ExtraKey.releaseRateUGPerDay] ?? initialDrug.def;
        }
        return eventToEdit.doseMG;
    })();

    const initialTime = eventToEdit ? new Date(eventToEdit.timeH * 3600_000) : new Date();

    const [cat, setCat] = useState<CatId>(initialDrug.cat);
    const [route, setRoute] = useState<Route>(initialDrug.route);
    const [drugId, setDrugId] = useState<string>(initialDrug.id);
    const [patchMode, setPatchMode] = useState<PatchMode>(initialPatchMode);
    const [gelRefExpanded, setGelRefExpanded] = useState(false);
    const desktopWide = useMediaQuery('(min-width: 760px)');
    const [dose, setDose] = useState<number>(initialDose);
    const [doseText, setDoseText] = useState<string>(() => trimNumber(initialDose));

    const [time, setTime] = useState<Date>(initialTime);
    const [timeIsNow, setTimeIsNow] = useState<boolean>(!eventToEdit || addMode);
    const [showTimePage, setShowTimePage] = useState(false);

    const [gelSite, setGelSite] = useState(() => eventToEdit?.extras?.[ExtraKey.gelSite] ?? 0);
    const [gelProductId, setGelProductId] = useState(() => eventToEdit?.extras?.[ExtraKey.gelProductId] ?? GEL_DEFAULT_PRODUCT_ID);
    const [gelCoverage, setGelCoverage] = useState(() => eventToEdit?.extras?.[ExtraKey.gelCoverage] ?? GEL_COVERAGE_DEFAULT_INDEX);
    const [gelCoApplied, setGelCoApplied] = useState(() => eventToEdit?.extras?.[ExtraKey.gelCoApplied] ?? GEL_COAPPLICATION_DEFAULT_INDEX);
    const [gelWashHours, setGelWashHours] = useState(() => {
        const h = eventToEdit?.extras?.[ExtraKey.gelWashAfterH];
        return typeof h === 'number' && h > 0 ? Math.round(h) : 0;
    });

    const [slTier, setSlTier] = useState(() => {
        const idx = eventToEdit?.extras?.[ExtraKey.sublingualTier];
        if (typeof idx === 'number') return idx;
        const theta = eventToEdit?.extras?.[ExtraKey.sublingualTheta];
        return typeof theta === 'number' ? tierForTheta(theta) : 2;
    });

    // A record imported with an explicit theta keeps computing that theta, while the
    // pills above can only show the nearest tier. Surface the gap so the number on
    // screen is not mistaken for the tier's.
    const [slStoredTheta, setSlStoredTheta] = useState<number | null>(() => {
        const theta = eventToEdit?.extras?.[ExtraKey.sublingualTheta];
        return typeof theta === 'number' && Number.isFinite(theta) ? theta : null;
    });

    const [patchWearDays, setPatchWearDays] = useState(() => {
        const wearH = eventToEdit?.extras?.[ExtraKey.patchWearH];
        return typeof wearH === 'number' && wearH > 0 ? trimNumber(wearH / 24) : '';
    });
    const [selectedPatchId, setSelectedPatchId] = useState<string | null>(null);
    // EC injection vehicle: oil (default) or aqueous microcrystal. Persisted in
    // `extras[ExtraKey.vehicle]`; the PK engine reads it to pick the peak day.
    const [vehicle, setVehicle] = useState<VehicleType>(() =>
        eventToEdit?.extras?.[ExtraKey.vehicle] === VehicleType.aqueous ? VehicleType.aqueous : VehicleType.oil);

    const [animTick, setAnimTick] = useState(0);
    const [popKey, setPopKey] = useState(0);
    const [cookieDeg, setCookieDeg] = useState(0);
    const [activeTplId, setActiveTplId] = useState<string | null>(null);
    const [showTplSheet, setShowTplSheet] = useState(false);
    const [tplSheetMode, setTplSheetMode] = useState<'add' | 'edit'>('add');
    const [templateName, setTemplateName] = useState('');
    /** The form's values right after a template was applied, to tell an untouched
     *  template (delete) from one the user then edited (modify). */
    const [tplSnapPending, setTplSnapPending] = useState(false);
    const tplBaselineRef = useRef<string | null>(null);
    /** The form as it was before a template was applied, so tapping the same chip
     *  again can put everything back. */
    const preTplRef = useRef<{
        cat: CatId; route: Route; drugId: string; patchMode: PatchMode;
        dose: number; doseText: string;
        gelSite: number; gelProductId: number; gelCoverage: number; gelCoApplied: number; gelWashHours: number;
        slTier: number; patchWearDays: string; vehicle: VehicleType;
    } | null>(null);
    const [snack, setSnack] = useState('');
    const [showInjectionGuide, setShowInjectionGuide] = useState(false);
    const [customGels, setCustomGels] = useState<GelProduct[]>(() => readGelProducts());

    const snackTimer = useRef<number | null>(null);
    const isSavingRef = useRef(false);
    const stripRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef({ down: false, startX: 0, scrollLeft: 0 });
    const longPressTimer = useRef<number | null>(null);
    const suppressClick = useRef(false);

    const drug = findDrug(mode, drugId) ?? firstDrugOf(mode, cat, route);
    const catDef = CATEGORIES[mode].find(c => c.id === cat) ?? CATEGORIES[mode][0];
    const categoryRoutes = routesFor(mode, cat);
    const routeDrugs = drugsFor(mode, cat).filter(d => d.route === route);
    const isGnrh = !!drug.isGnrh;
    const isNoDose = isGnrh || !!drug.noDose;

    const toast = useCallback((message: string) => {
        setSnack(message);
        if (snackTimer.current) window.clearTimeout(snackTimer.current);
        snackTimer.current = window.setTimeout(() => setSnack(''), 2400);
    }, []);

    useEffect(() => () => {
        if (snackTimer.current) window.clearTimeout(snackTimer.current);
        if (longPressTimer.current) window.clearTimeout(longPressTimer.current);
    }, []);

    // Gel catalogue can change while the panel is open (another tab, sync).
    useEffect(() => {
        const refresh = () => setCustomGels(readGelProducts());
        window.addEventListener(GEL_PRODUCTS_EVENT, refresh);
        return () => window.removeEventListener(GEL_PRODUCTS_EVENT, refresh);
    }, []);

    const cookieMounted = useRef(false);
    useEffect(() => {
        if (!cookieMounted.current) {
            cookieMounted.current = true;
            return;
        }
        setCookieDeg(degrees => degrees + 40);
    }, [drugId]);

    const currentStep = (): number => {
        if (route === Route.patchApply) return patchMode === 'rate' ? 25 : 0.5;
        return drug.step || 1;
    };
    const currentPresets = (): number[] => {
        if (route === Route.patchApply) return patchMode === 'rate' ? [50, 100, 150, 200] : [1.5, 3, 5, 6];
        return drug.presets;
    };
    const currentUnit = (): string => {
        if (route === Route.patchApply) return patchMode === 'rate' ? t('m3e.unit.patch_rate') : 'mg';
        return 'mg';
    };

    const clampWith = useCallback((value: number, step: number, max?: number): number => {
        const ceiling = max ?? Number.POSITIVE_INFINITY;
        if (!Number.isFinite(value)) return step;
        // No floor above zero: the step is how far the +/- buttons travel, not the
        // smallest dose that may be typed. Writing 0 used to be rewritten to the
        // step on blur, which silently changed a value the user had entered.
        return Math.min(ceiling, Math.max(0, roundToStep(value, step)));
    }, []);

    /** Write a dose using the step/max of the *next* selection, not the old one. */
    const setDoseValue = useCallback((value: number, step: number, max?: number, pop = false) => {
        const next = clampWith(value, step, max);
        setDose(next);
        setDoseText(trimNumber(next));
        if (pop) setPopKey(k => k + 1);
    }, [clampWith]);

    const applyDose = useCallback((value: number, pop = false) => {
        const step = route === Route.patchApply ? (patchMode === 'rate' ? 25 : 0.5) : (drug.step || 1);
        setDoseValue(value, step, drug.max, pop);
    }, [drug.max, drug.step, patchMode, route, setDoseValue]);

    const stepFor = (d: DrugDef, nextRoute: Route, pm: PatchMode): number => {
        if (nextRoute === Route.patchApply) return pm === 'rate' ? 25 : 0.5;
        return d.step || 1;
    };

    const defaultDoseFor = (d: DrugDef, pm: PatchMode): number => {
        if (d.isGnrh || d.noDose) return 0;
        if (d.route === Route.patchApply) return pm === 'rate' ? 100 : 3;
        return d.def;
    };

    const selectCategory = (nextCat: CatId) => {
        const nextRoutes = routesFor(mode, nextCat);
        const nextRoute = nextRoutes[0].id;
        const nextDrug = firstDrugOf(mode, nextCat, nextRoute);
        setCat(nextCat);
        setRoute(nextRoute);
        setDrugId(nextDrug.id);
        setPatchMode('rate');
        setActiveTplId(null);
        setDoseValue(defaultDoseFor(nextDrug, 'rate'), stepFor(nextDrug, nextRoute, 'rate'), nextDrug.max, true);
        setAnimTick(k => k + 1);
    };

    const selectRoute = (nextRoute: Route) => {
        const nextDrug = firstDrugOf(mode, cat, nextRoute);
        const pm: PatchMode = 'rate';
        setRoute(nextRoute);
        setDrugId(nextDrug.id);
        if (nextRoute === Route.patchApply) setPatchMode('rate');
        setActiveTplId(null);
        setDoseValue(defaultDoseFor(nextDrug, pm), stepFor(nextDrug, nextRoute, pm), nextDrug.max, true);
        setAnimTick(k => k + 1);
    };

    const selectDrug = (nextDrug: DrugDef) => {
        const pm: PatchMode = nextDrug.route === Route.patchApply ? patchMode : 'rate';
        setDrugId(nextDrug.id);
        setActiveTplId(null);
        setDoseValue(defaultDoseFor(nextDrug, pm), stepFor(nextDrug, nextDrug.route, pm), nextDrug.max, true);
        setAnimTick(k => k + 1);
    };

    const selectPatchMode = (next: PatchMode) => {
        setPatchMode(next);
        const nextDose = next === 'rate' ? 100 : 3;
        setActiveTplId(null);
        setDoseValue(nextDose, next === 'rate' ? 25 : 0.5, drug.max, true);
        setAnimTick(k => k + 1);
    };

    const stepDose = (direction: number) => {
        applyDose((dose || 0) + direction * currentStep(), true);
    };
    const handleDoseText = (raw: string) => {
        if (!/^\d*[.,]?\d*$/.test(raw)) return;
        const clean = raw.replace(',', '.');
        setDoseText(clean);
        const parsed = parseFloat(clean);
        if (Number.isFinite(parsed)) setDose(parsed);
    };

    const handleDoseBlur = () => {
        if (isNoDose) return;
        const parsed = parseFloat(doseText);
        applyDose(Number.isFinite(parsed) ? parsed : currentStep());
    };

    // ——— Hydrate when the record being edited changes ———
    const hydrate = useCallback((record: DoseEvent | null, asCopy: boolean) => {
        const d = record
            ? (matchDrug(mode, record.route, record.ester) ?? DRUGS[mode][0])
            : firstDrugOf(mode, 'hrt', routesFor(mode, 'hrt')[0].id);
        const pm: PatchMode = record?.route === Route.patchApply
            ? (typeof record.extras?.[ExtraKey.releaseRateUGPerDay] === 'number' ? 'rate' : 'total')
            : 'rate';
        const value = record
            ? (record.route === Route.patchApply && pm === 'rate'
                ? (record.extras?.[ExtraKey.releaseRateUGPerDay] ?? 100)
                : record.doseMG)
            : defaultDoseFor(d, pm);

        setCat(d.cat);
        setRoute(d.route);
        setDrugId(d.id);
        setPatchMode(pm);
        setDose(value);
        setDoseText(trimNumber(value));
        setTime(record ? new Date(record.timeH * 3600_000) : new Date());
        setTimeIsNow(!record || asCopy);

        setGelSite(record?.extras?.[ExtraKey.gelSite] ?? 0);
        setGelProductId(record?.extras?.[ExtraKey.gelProductId] ?? GEL_DEFAULT_PRODUCT_ID);
        setGelCoverage(record?.extras?.[ExtraKey.gelCoverage] ?? GEL_COVERAGE_DEFAULT_INDEX);
        setGelCoApplied(record?.extras?.[ExtraKey.gelCoApplied] ?? GEL_COAPPLICATION_DEFAULT_INDEX);
        const wash = record?.extras?.[ExtraKey.gelWashAfterH];
        setGelWashHours(typeof wash === 'number' && wash > 0 ? Math.round(wash) : 0);

        const tier = record?.extras?.[ExtraKey.sublingualTier];
        const theta = record?.extras?.[ExtraKey.sublingualTheta];
        setSlTier(typeof tier === 'number' ? tier : typeof theta === 'number' ? tierForTheta(theta) : 2);
        setSlStoredTheta(typeof theta === 'number' && Number.isFinite(theta) ? theta : null);

        const wearH = record?.extras?.[ExtraKey.patchWearH];
        setPatchWearDays(typeof wearH === 'number' && wearH > 0 ? trimNumber(wearH / 24) : '');
        setVehicle(record?.extras?.[ExtraKey.vehicle] === VehicleType.aqueous ? VehicleType.aqueous : VehicleType.oil);
        setSelectedPatchId(null);
        setActiveTplId(null);
        preTplRef.current = null;
        setShowTimePage(false);
        setShowTplSheet(false);
        setTemplateName('');
        setAnimTick(k => k + 1);
        setPopKey(k => k + 1);
    }, [mode]);

    // First render already holds the right values; this catches a different row
    // being opened while the History page keeps the form mounted.
    const hydratedFor = useRef<string | null>(null);
    useEffect(() => {
        const key = `${mode}:${eventToEdit?.id ?? 'new'}:${addMode ? 'copy' : 'edit'}`;
        if (hydratedFor.current === key) return;
        hydratedFor.current = key;
        hydrate(eventToEdit, addMode);
    }, [addMode, eventToEdit, hydrate, mode]);

    // ——— Dates ———
    const formatDateTime = useCallback((date: Date): string => {
        try {
            return new Intl.DateTimeFormat(locale, {
                year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
            }).format(date);
        } catch {
            return date.toLocaleString();
        }
    }, [locale]);

    const openTimePage = () => {
        // The template sheet sits above the page; leaving it open covered the
        // time page's confirm button so only a pink strip was visible.
        setShowTplSheet(false);
        setShowTimePage(true);
    };

    const confirmTime = (picked: Date) => {
        setTime(picked);
        setTimeIsNow(false);
        setShowTimePage(false);
        setPopKey(k => k + 1);
    };

    const restoreNow = () => {
        setTime(new Date());
        setTimeIsNow(true);
        setShowTimePage(false);
        setPopKey(k => k + 1);
    };

    // ——— Templates ———
    const modeTemplates = useMemo(() => {
        const list = (templates ?? []).filter(tpl => {
            if (!tpl || !tpl.ester) return false;
            if (tpl.mode) return tpl.mode === mode;
            // Templates written before the mode field existed fall back to the
            // compound family, which was the only signal available then.
            if (tpl.ester === Ester.GNRH) return true;
            if (mode === 'ftm') {
                return isTestosteroneEster(tpl.ester) || tpl.ester === Ester.MPA || tpl.ester === Ester.NET;
            }
            return !isTestosteroneEster(tpl.ester) && tpl.ester !== Ester.MPA && tpl.ester !== Ester.NET;
        });
        return list.slice(0, 10);
    }, [mode, templates]);

    const templateAmount = (tpl: DoseTemplate): { value: number; unit: string } => {
        const rate = tpl.extras?.[ExtraKey.releaseRateUGPerDay];
        if (typeof rate === 'number') return { value: rate, unit: t('m3e.unit.patch_rate') };
        return { value: tpl.doseMG, unit: 'mg' };
    };

    const templateCaption = (tpl: DoseTemplate): string => {
        if (tpl.label) return tpl.label;
        if (tpl.ester === Ester.GNRH) return tpl.name || t('m3e.tpl.gnrh');
        if (tpl.route === Route.patchRemove) return tpl.name || t('m3e.drug.E2_PEEL');
        const amount = templateAmount(tpl);
        const matched = (tpl.drugId ? findDrug(mode, tpl.drugId) : undefined) ?? matchDrug(mode, tpl.route, tpl.ester);
        const name = (tpl.name || (matched ? drugShortName(matched, t) : String(tpl.ester))).trim();
        return `${name} · ${trimNumber(amount.value)} ${amount.unit}`;
    };

    const applyTemplate = (tpl: DoseTemplate) => {        const d = (tpl.drugId ? findDrug(mode, tpl.drugId) : undefined)
            ?? matchDrug(mode, tpl.route, tpl.ester)
            ?? DRUGS[mode][0];
        setCat(d.cat);
        setRoute(d.route);
        setDrugId(d.id);

        const rate = tpl.extras?.[ExtraKey.releaseRateUGPerDay];
        const pm: PatchMode = tpl.route === Route.patchApply
            ? (typeof rate === 'number' ? 'rate' : 'total')
            : 'rate';
        setPatchMode(pm);
        const value = d.isGnrh || d.noDose ? 0 : (pm === 'rate' && typeof rate === 'number' ? rate : tpl.doseMG);
        setDose(value);
        setDoseText(trimNumber(value));

        if (tpl.route === Route.gel) {
            setGelSite(tpl.extras?.[ExtraKey.gelSite] ?? 0);
            setGelProductId(tpl.extras?.[ExtraKey.gelProductId] ?? GEL_DEFAULT_PRODUCT_ID);
            setGelCoverage(tpl.extras?.[ExtraKey.gelCoverage] ?? GEL_COVERAGE_DEFAULT_INDEX);
            setGelCoApplied(tpl.extras?.[ExtraKey.gelCoApplied] ?? GEL_COAPPLICATION_DEFAULT_INDEX);
            const wash = tpl.extras?.[ExtraKey.gelWashAfterH];
            setGelWashHours(typeof wash === 'number' && wash > 0 ? Math.round(wash) : 0);
        }
        if (tpl.route === Route.sublingual) {
            const tier = tpl.extras?.[ExtraKey.sublingualTier];
            const theta = tpl.extras?.[ExtraKey.sublingualTheta];
            setSlTier(typeof tier === 'number' ? tier : typeof theta === 'number' ? tierForTheta(theta) : 2);
            // The template is written back as a tier, so no stored theta survives it.
            setSlStoredTheta(null);
        }
        const wearH = tpl.extras?.[ExtraKey.patchWearH];
        setPatchWearDays(typeof wearH === 'number' && wearH > 0 ? trimNumber(wearH / 24) : '');
        setVehicle(tpl.extras?.[ExtraKey.vehicle] === VehicleType.aqueous ? VehicleType.aqueous : VehicleType.oil);

        setActiveTplId(tpl.id);
        setTplSnapPending(true);
        setAnimTick(k => k + 1);
        setPopKey(k => k + 1);
        toast(t('template.loaded'));
    };

    /**
     * Put the form back the way it was before a template was applied.
     *
     * The snapshot is taken once, on the first chip press, so switching from one
     * template to another and then tapping again still returns to the form the
     * user actually opened rather than to the previous template.
     */
    const restorePreTemplate = () => {
        const snap = preTplRef.current;
        if (snap) {
            setCat(snap.cat);
            setRoute(snap.route);
            setDrugId(snap.drugId);
            setPatchMode(snap.patchMode);
            setDose(snap.dose);
            setDoseText(snap.doseText);
            setGelSite(snap.gelSite);
            setGelProductId(snap.gelProductId);
            setGelCoverage(snap.gelCoverage);
            setGelCoApplied(snap.gelCoApplied);
            setGelWashHours(snap.gelWashHours);
            setSlTier(snap.slTier);
            // The hint belongs to the record being edited, not to the template.
            const restoredTheta = eventToEdit?.extras?.[ExtraKey.sublingualTheta];
            setSlStoredTheta(typeof restoredTheta === 'number' && Number.isFinite(restoredTheta) ? restoredTheta : null);
            setPatchWearDays(snap.patchWearDays);
            setVehicle(snap.vehicle);
        }
        preTplRef.current = null;
        tplBaselineRef.current = null;
        setTplSnapPending(false);
        setActiveTplId(null);
        setAnimTick(k => k + 1);
        setPopKey(k => k + 1);
    };

    /** A chip selects its template; pressing the selected one again clears it. */
    const toggleTemplate = (tpl: DoseTemplate) => {
        if (activeTplId === tpl.id) {
            restorePreTemplate();
            return;
        }
        if (!preTplRef.current) {
            preTplRef.current = {
                cat, route, drugId, patchMode, dose, doseText,
                gelSite, gelProductId, gelCoverage, gelCoApplied, gelWashHours,
                slTier, patchWearDays, vehicle,
            };
        }
        applyTemplate(tpl);
    };

    // ——— Values written back ———
    const buildExtras = (): Partial<Record<ExtraKey, number>> => {
        const extras: Partial<Record<ExtraKey, number>> = {};
        if (route === Route.sublingual) {
            extras[ExtraKey.sublingualTier] = slTier;
        }
        if (route === Route.gel) {
            extras[ExtraKey.gelSite] = gelSite;
            if (showGelAdvanced) {
                extras[ExtraKey.gelProductId] = gelProductId;
                extras[ExtraKey.gelCoverage] = gelCoverage;
                extras[ExtraKey.gelCoApplied] = gelCoApplied;
                if (gelWashHours > 0) extras[ExtraKey.gelWashAfterH] = gelWashHours;
            }
        }
        if (route === Route.patchApply) {
            if (patchMode === 'rate') {
                extras[ExtraKey.releaseRateUGPerDay] = dose;
            }
            const wearDays = parseFloat(patchWearDays);
            if (Number.isFinite(wearDays) && wearDays > 0) extras[ExtraKey.patchWearH] = wearDays * 24;
        }
        if (route === Route.injection && drug.ester === Ester.EC) {
            extras[ExtraKey.vehicle] = vehicle;
        }
        return extras;
    };

    const saveRoute = (): Route => {
        if (route === Route.patchRemove) return Route.patchRemove;
        if (isGnrh) return Route.injection;
        return drug.route;
    };

    const selectedPatch = useMemo(
        () => activePatches(events, time.getTime() / 3600_000).find(p => p.id === selectedPatchId) ?? null,
        [events, selectedPatchId, time],
    );

    const saveEster = (): Ester => {
        if (route === Route.patchRemove) return selectedPatch?.ester ?? eventToEdit?.ester ?? Ester.E2;
        if (isGnrh) return Ester.GNRH;
        return drug.ester;
    };

    const saveDoseMG = (): number => {
        if (isNoDose) return 0;
        if (route === Route.patchApply && patchMode === 'rate') return 0;
        return dose;
    };

    /**
     * The form's values in the shape a template stores them, used only to tell an
     * untouched template (the button deletes it) from one the user then edited
     * (the button modifies it).
     */
    const formSignature = (): string => JSON.stringify({
        route: saveRoute(),
        ester: saveEster(),
        doseMG: saveDoseMG(),
        extras: buildExtras(),
    });

    // Snapshot the form once it has settled after `applyTemplate`. Without this,
    // any template picked from the strip would read as "already edited" because
    // the state updates land in the render after the click.
    useEffect(() => {
        if (!tplSnapPending) return;
        tplBaselineRef.current = formSignature();
        setTplSnapPending(false);
    });

    const activeTpl = activeTplId ? (modeTemplates.find(t => t.id === activeTplId) ?? null) : null;
    const tplDirty = !!activeTpl
        && !tplSnapPending
        && tplBaselineRef.current !== null
        && formSignature() !== tplBaselineRef.current;

    const handleSave = () => {
        if (isSavingRef.current) return;
        isSavingRef.current = true;
        const fail = (message: string) => {
            showDialog('alert', message);
            isSavingRef.current = false;
        };

        if (!isNoDose && !(dose > 0)) {
            fail(t('error.nonPositive'));
            return;
        }
        if (route === Route.patchRemove && !selectedPatch && !isEditingExisting) {
            toast(t('m3e.field.peel_empty'));
            isSavingRef.current = false;
            return;
        }
        const effectiveTime = timeIsNow && !hideTime ? new Date() : time;
        const timeH = hideTime ? Date.now() / 3600_000 : effectiveTime.getTime() / 3600_000;
        if (!Number.isFinite(timeH)) {
            fail(t('error.nonPositive'));
            return;
        }

        const extras: DoseEvent['extras'] = buildExtras();
        if (route === Route.patchRemove) {
            if (selectedPatch) {
                extras.patchRemovalFor = String(selectedPatch.extras?.patchInstanceId ?? selectedPatch.id);
            } else if (isEditingExisting && eventToEdit?.extras?.patchRemovalFor !== undefined) {
                // Editing a historical removal: keep the patch it was linked to.
                extras.patchRemovalFor = String(eventToEdit.extras.patchRemovalFor);
            }
        }

        const event: DoseEvent = {
            id: isEditingExisting ? eventToEdit!.id : uuidv4(),
            route: saveRoute(),
            ester: saveEster(),
            timeH,
            doseMG: saveDoseMG(),
            extras,
        };

        onSave(event);
        window.setTimeout(() => { isSavingRef.current = false; }, 800);
    };

    // ——— Save-as-template sheet ———
    const openTplSheet = () => {
        if (modeTemplates.length >= 10) {
            toast(t('m3e.tpl.limit'));
            return;
        }
        setTplSheetMode('add');
        setTemplateName('');
        setShowTplSheet(true);
    };

    /** The same sheet, seeded from the template the form came from. */
    const openTplEditSheet = () => {
        if (!activeTpl) return;
        setTplSheetMode('edit');
        setTemplateName(activeTpl.name ?? '');
        setShowTplSheet(true);
    };

    const closeTplSheet = () => setShowTplSheet(false);

    /** The template the form would save right now, for the add and edit paths. */
    const templateFromForm = (custom: string, base?: DoseTemplate): DoseTemplate => {
        const unit = currentUnit();
        let label: string;
        if (isGnrh) label = custom || t('m3e.tpl.gnrh');
        else if (drug.noDose) label = custom || t('m3e.drug.E2_PEEL');
        else label = `${custom || drugShortName(drug, t)} · ${trimNumber(dose)} ${unit}`;
        return {
            id: base?.id ?? uuidv4(),
            name: custom || drugShortName(drug, t),
            label,
            drugId: drug.id,
            mode,
            route: isGnrh ? Route.injection : drug.route,
            ester: isGnrh ? Ester.GNRH : drug.ester,
            doseMG: isNoDose || (drug.route === Route.patchApply && patchMode === 'rate') ? 0 : dose,
            extras: buildExtras(),
            createdAt: base?.createdAt ?? Date.now(),
        };
    };

    const confirmTplSheet = () => {
        const custom = templateName.trim();
        if (tplSheetMode === 'edit') {
            if (!activeTpl) return;
            onSaveTemplate(templateFromForm(custom, activeTpl));
            setShowTplSheet(false);
            setTemplateName('');
            // The form still matches the template it just rewrote.
            setTplSnapPending(true);
            toast(t('m3e.tpl.updated'));
            return;
        }
        if (modeTemplates.length >= 10) {
            toast(t('m3e.tpl.limit'));
            return;
        }
        const template = templateFromForm(custom);
        onSaveTemplate(template);
        setActiveTplId(template.id);
        setShowTplSheet(false);
        setTemplateName('');
        toast(t('m3e.tpl.added'));
    };

    // ——— Long press (delete a template / a quick dose) ———
    const beginLongPress = (action: () => void) => {
        suppressClick.current = false;
        if (longPressTimer.current) window.clearTimeout(longPressTimer.current);
        longPressTimer.current = window.setTimeout(() => {
            suppressClick.current = true;
            action();
        }, 620);
    };
    const endLongPress = () => {
        if (longPressTimer.current) {
            window.clearTimeout(longPressTimer.current);
            longPressTimer.current = null;
        }
    };
    const consumeSuppressedClick = (): boolean => {
        if (!suppressClick.current) return false;
        suppressClick.current = false;
        return true;
    };

    const deleteTemplate = (tpl: DoseTemplate) => {
        showDialog('confirm', t('template.delete_confirm'), () => {
            onDeleteTemplate(tpl.id);
            if (activeTplId === tpl.id) {
                setActiveTplId(null);
                tplBaselineRef.current = null;
            }
        });
    };

    // ——— Template strip drag (mouse; touch scrolls natively) ———
    const onStripPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.pointerType !== 'mouse' || !stripRef.current) return;
        dragRef.current = { down: true, startX: e.clientX, scrollLeft: stripRef.current.scrollLeft };
        stripRef.current.classList.add('dragging');
    };
    const onStripPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!dragRef.current.down || !stripRef.current) return;
        e.preventDefault();
        stripRef.current.scrollLeft = dragRef.current.scrollLeft - (e.clientX - dragRef.current.startX);
    };
    const stopStripDrag = () => {
        dragRef.current.down = false;
        stripRef.current?.classList.remove('dragging');
    };

    // ——— Derived display values ———
    const heroClass = `dose-hero${cat === 'aa' || cat === 'cycle' ? ' aux-mode' : cat === 'progest' ? ' progest-mode' : cat === 'hair' ? ' hair-mode' : ''}`;
    const equivalent = drug.equiv === 't'
        ? dose * getToE2Factor(drug.ester)
        : drug.equiv === 'e2'
            ? dose * getToE2Factor(drug.ester)
            : null;
    const equivalentDecimals = drug.equiv === 't' ? 1 : 2;
    const equivalentFactor = getToE2Factor(drug.ester);

    const advisory = useMemo(() => getDoseAdvisory(events), [events]);
    const gelProductName = (id: number): string => {
        const preset = GEL_PRODUCT_OPTIONS.find(p => p.id === id);
        if (preset) return t(preset.nameKey);
        return customGels.find(p => p.id === id)?.name ?? `#${id}`;
    };
    const gelSiteOptions = mode === 'mtf' ? [0, 1, 2, 3] : [0, 1, 3];
    const activeGelProducts = [
        ...GEL_PRODUCT_OPTIONS.map(p => ({ id: p.id, name: t(p.nameKey) })),
        ...customGels.map(p => ({ id: p.id, name: p.name })),
    ];
    const quickForDrug = (quickDoses ?? []).filter(q => q.route === route && q.ester === drug.ester);
    const applicablePatches = useMemo(
        () => activePatches(events, time.getTime() / 3600_000),
        [events, time],
    );

    const timeLabel = timeIsNow ? t('m3e.time.now') : formatDateTime(time);
    const timeSubLabel = timeIsNow ? t('m3e.time.now_sub') : t('m3e.time.custom_sub');

    const currentTplCount = Math.min(modeTemplates.length, 10);

    // ——— Segmented list. Every entry is a visible `.li` directly inside `.list`. ———
    type ListEntry = { key: string; node: React.ReactNode };
    const listEntries: ListEntry[] = [];

    if (!hideTime) {
        listEntries.push({
            key: 'time',
            node: (
                <div className="li tap" onClick={openTimePage} role="button" tabIndex={0}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') openTimePage(); }}>
                    <div className="ic p"><Icon id="clock" /></div>
                    <div className="tx">
                        <div className="t">{timeLabel}</div>
                        <div className="s">{timeSubLabel}</div>
                    </div>
                    <Icon id="chev" />
                </div>
            ),
        });
    }

    if (equivalent !== null) {
        listEntries.push({
            key: 'equiv',
            node: (
                <div className="li">
                    <div className="ic"><Icon id="spark" /></div>
                    <div className="tx">
                        <div className="t">{drug.equiv === 't' ? t('m3e.equiv.t') : t('m3e.equiv.e2')}</div>
                        <div className="s">{t('m3e.equiv.readonly').replace('{x}', equivalentFactor.toFixed(2))}</div>
                    </div>
                    <span className="ro-val">{equivalent.toFixed(equivalentDecimals)} mg</span>
                </div>
            ),
        });
    }

    if (route === Route.sublingual && cat === 'hrt') {
        listEntries.push({
            key: 'sublingual',
            node: (
                <div className="li col-li">
                    <div className="li-row">
                        <div className="ic p"><Icon id="tongue" /></div>
                        <div className="tx">
                            <div className="t">{t('m3e.field.sub_tier')}</div>
                            <div className="s">{t('m3e.field.sub_tier_desc')}</div>
                        </div>
                    </div>
                    <div className="cg-inner">
                        {SL_TIER_ORDER.map((key, idx) => (
                            <button
                                type="button"
                                key={key}
                                className={slTier === idx ? 'on' : ''}
                                onClick={() => setSlTier(idx)}
                            >
                                {t(`pill.tier.${key}`)} · {SublingualTierParams[key].hold}m
                            </button>
                        ))}
                    </div>
                    {slStoredTheta !== null && (
                        <span className="s" style={{ padding: '0 2px 2px' }}>
                            {t('m3e.field.sub_imported_theta').replace('{x}', slStoredTheta.toFixed(3))}
                        </span>
                    )}
                </div>
            ),
        });
    }

    if (route === Route.gel) {
        if (mode === 'mtf') listEntries.push({
            key: 'gel-reference',
            node: (
                <GelDoseReference
                    // A fine step here on purpose: the catalog's 0.75 mg step is right for
                    // the ± buttons (one pump at a time) but would round 0.5 mg — Estreva's
                    // and Sandrena's unit — up to 0.75. Picking a unit must land on that
                    // unit's own number.
                    onPick={(mg) => setDoseValue(mg, 0.001, drug.max, true)}
                    onExpandedChange={setGelRefExpanded}
                />
            ),
        });
        listEntries.push({
            key: 'gel-site',
            node: (
                <div className="li col-li">
                    <div className="li-row">
                        <div className="ic p"><Icon id="gel" /></div>
                        <div className="tx">
                            <div className="t">{t('field.gel_site')}</div>
                            <div className="s">{t('m3e.field.gel_site_desc')}</div>
                        </div>
                    </div>
                    <div className="cg-inner">
                        {gelSiteOptions.map(idx => (
                            <button
                                type="button"
                                key={GEL_SITE_ORDER[idx]}
                                className={gelSite === idx ? 'on' : ''}
                                onClick={() => setGelSite(idx)}
                            >
                                {t(`pill.site.${GEL_SITE_ORDER[idx]}`)}
                            </button>
                        ))}
                    </div>
                </div>
            ),
        });

        if (showGelAdvanced) {
            listEntries.push({
                key: 'gel-product',
                node: (
                    <div className="li col-li">
                        <div className="li-row">
                            <div className="ic"><Icon id="tune" /></div>
                            <div className="tx">
                                <div className="t">{t('field.gel_product')}</div>
                                <div className="s">{t('m3e.field.gel_product_desc')}</div>
                            </div>
                        </div>
                        <div className="cg-inner">
                            {activeGelProducts.map(product => (
                                <button
                                    type="button"
                                    key={product.id}
                                    data-m
                                    className={gelProductId === product.id ? 'on' : ''}
                                    onClick={() => setGelProductId(product.id)}
                                >
                                    {product.name}
                                </button>
                            ))}
                        </div>
                        {gelProductId === 5 ? (
                            <div className="gel-tip anim-in">{t('m3e.gel.tip')}</div>
                        ) : null}
                    </div>
                ),
            });

            listEntries.push({
                key: 'gel-area',
                node: (
                    <div className="li col-li">
                        <div className="li-row">
                            <div className="ic"><Icon id="patch" /></div>
                            <div className="tx">
                                <div className="t">{t('field.gel_coverage')}</div>
                                <div className="s">{t('m3e.field.gel_area_desc')}</div>
                            </div>
                        </div>
                        <div className="cg-inner">
                            {GEL_COVERAGE_OPTIONS.map((key, idx) => (
                                <button
                                    type="button"
                                    key={key}
                                    data-m
                                    className={gelCoverage === idx ? 'on' : ''}
                                    onClick={() => setGelCoverage(idx)}
                                >
                                    {t(`gel.coverage.${key}`)}
                                </button>
                            ))}
                        </div>
                    </div>
                ),
            });

            listEntries.push({
                key: 'gel-co',
                node: (
                    <div className="li col-li">
                        <div className="li-row">
                            <div className="ic"><Icon id="spark" /></div>
                            <div className="tx">
                                <div className="t">{t('field.gel_coapplied')}</div>
                                <div className="s">{t('m3e.field.gel_co_desc')}</div>
                            </div>
                        </div>
                        <div className="cg-inner">
                            {GEL_COAPPLICATION_OPTIONS.map((key, idx) => (
                                <button
                                    type="button"
                                    key={key}
                                    data-m
                                    className={gelCoApplied === idx ? 'on' : ''}
                                    onClick={() => setGelCoApplied(idx)}
                                >
                                    {t(`gel.coapplied.${key}`)}
                                </button>
                            ))}
                        </div>
                    </div>
                ),
            });

            listEntries.push({
                key: 'gel-wash',
                node: (
                    <div className="li">
                        <div className="ic"><Icon id="clock" /></div>
                        <div className="tx">
                            <div className="t">{t('m3e.field.gel_wash')}</div>
                            <div className="s">{gelWashHours === 0 ? t('m3e.field.gel_wash_none') : t('m3e.field.gel_wash_after').replace('{n}', String(gelWashHours))}</div>
                        </div>
                        <div className="m3e-num">
                            <button type="button" className="m3e-num-btn minus" aria-label="-1h" onClick={() => setGelWashHours(v => Math.max(0, v - 1))}>
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                                    <line x1="5" y1="12" x2="19" y2="12" />
                                </svg>
                            </button>
                            <span className="m3e-num-val">{gelWashHours === 0 ? '—' : `${gelWashHours}h`}</span>
                            <button type="button" className="m3e-num-btn plus" aria-label="+1h" onClick={() => setGelWashHours(v => Math.min(24, v + 1))}>
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                                    <line x1="12" y1="5" x2="12" y2="19" />
                                    <line x1="5" y1="12" x2="19" y2="12" />
                                </svg>
                            </button>
                        </div>
                    </div>
                ),
            });
        }
    }

    if (route === Route.patchApply) {
        listEntries.push({
            key: 'patch-mode',
            node: (
                <div className="li col-li">
                    <div className="li-row">
                        <div className="ic p"><Icon id="patch" /></div>
                        <div className="tx">
                            <div className="t">{t('m3e.field.patch_mode')}</div>
                            <div className="s">{t('m3e.field.patch_mode_desc')}</div>
                        </div>
                    </div>
                    <div className="cg-inner">
                        <button type="button" className={patchMode === 'rate' ? 'on' : ''} onClick={() => selectPatchMode('rate')}>
                            {t('m3e.field.patch_rate')}
                        </button>
                        <button type="button" className={patchMode === 'total' ? 'on' : ''} onClick={() => selectPatchMode('total')}>
                            {t('m3e.field.patch_total')}
                        </button>
                    </div>
                </div>
            ),
        });

        listEntries.push({
            key: 'patch-wear',
            node: (
                <div className="li col-li">
                    <div className="li-row">
                        <div className="ic"><Icon id="clock" /></div>
                        <div className="tx">
                            <div className="t">{t('m3e.field.patch_wear')}</div>
                            <div className="s">{t('m3e.field.patch_wear_desc')}</div>
                        </div>
                    </div>
                    <div className="cg-inner">
                        {['3.5', '7', ''].map(value => (
                            <button
                                type="button"
                                key={value || 'until'}
                                className={patchWearDays === value ? 'on' : ''}
                                onClick={() => setPatchWearDays(value)}
                            >
                                {value ? `${value} d` : t('m3e.field.patch_until')}
                            </button>
                        ))}
                    </div>
                </div>
            ),
        });
    }

    if (route === Route.patchRemove) {
        listEntries.push({
            key: 'peel',
            node: (
                <div className="li col-li">
                    <div className="li-row">
                        <div className="ic p"><Icon id="peel" /></div>
                        <div className="tx">
                            <div className="t">{t('m3e.field.peel')}</div>
                            <div className="s">{t('m3e.field.peel_desc')}</div>
                        </div>
                    </div>
                    <div className="cg-inner col">
                        {applicablePatches.length === 0 ? (
                            <button type="button" disabled>{t('m3e.field.peel_empty')}</button>
                        ) : applicablePatches.map(patch => {
                            const rate = patch.extras?.[ExtraKey.releaseRateUGPerDay];
                            const worn = Math.max(0, Math.floor(time.getTime() / 3600_000 - patch.timeH));
                            const what = typeof rate === 'number' ? `${trimNumber(rate)} µg/d` : `${trimNumber(patch.doseMG)} mg`;
                            return (
                                <button
                                    type="button"
                                    key={patch.id}
                                    className={selectedPatchId === patch.id ? 'on' : ''}
                                    onClick={() => setSelectedPatchId(patch.id)}
                                >
                                    {formatDateTime(new Date(patch.timeH * 3600_000))} · {what} · {worn}h
                                </button>
                            );
                        })}
                    </div>
                </div>
            ),
        });
    }

    if (advisory) {
        listEntries.push({
            key: 'advisory',
            node: (
                <div className="li">
                    <div className="ic am"><Icon id="warn" /></div>
                    <div className="tx">
                        <div className="t">{t('dose.guide.title')}</div>
                        <div className="s">{t(`advisory.${advisory.kind}.body`)}</div>
                    </div>
                </div>
            ),
        });
    }

    if (route === Route.injection && drug.ester === Ester.EC) {
        const hint = vehicle === VehicleType.aqueous ? t('m3e.vehicle.aqueous_hint') : t('m3e.vehicle.oil_hint');
        listEntries.push({
            key: 'vehicle',
            node: (
                <div className="li col-li">
                    <div className="tx">
                        <div className="t">{t('m3e.vehicle.title')}</div>
                        <div className="s">{hint}</div>
                    </div>
                    <div className="cg" role="radiogroup" aria-label={t('m3e.vehicle.title')} style={{ flexWrap: 'wrap', marginTop: 6 }}>
                        <button
                            type="button"
                            role="radio"
                            aria-checked={vehicle === VehicleType.oil}
                            className={vehicle === VehicleType.oil ? 'on' : ''}
                            onClick={() => setVehicle(VehicleType.oil)}
                        >
                            {t('m3e.vehicle.oil')}
                        </button>
                        <button
                            type="button"
                            role="radio"
                            aria-checked={vehicle === VehicleType.aqueous}
                            className={vehicle === VehicleType.aqueous ? 'on' : ''}
                            onClick={() => setVehicle(VehicleType.aqueous)}
                        >
                            {t('m3e.vehicle.aqueous')}
                        </button>
                    </div>
                </div>
            ),
        });
    }

    if (route === Route.injection && mode === 'mtf') {
        listEntries.push({
            key: 'injection-guide',
            node: (
                <div className="li col-li" style={{ gap: 0 }}>
                    <button
                        type="button"
                        className="li-row"
                        style={{ background: 'none', textAlign: 'left' }}
                        aria-expanded={showInjectionGuide}
                        onClick={() => setShowInjectionGuide(v => !v)}
                    >
                        <div className="ic am"><Icon id="syr" /></div>
                        <div className="tx">
                            <div className="t">{t('inj.guide.title')}</div>
                            <div className="s">{t('inj.guide.safety')}</div>
                        </div>
                        <Icon
                            id="down"
                            style={{
                                transform: showInjectionGuide ? 'rotate(180deg)' : 'rotate(0deg)',
                                transition: 'transform .28s var(--spring-settled)',
                            }}
                        />
                    </button>
                    <div className={`m3e-collapse${showInjectionGuide ? ' open' : ''}`} aria-hidden={!showInjectionGuide}>
                        <div className="m3e-collapse-inner">
                            <div className="injection-guide" style={{ marginTop: 11 }}>
                                <p className="ig-title">{t('inj.guide.dosage_title')}</p>
                                <ul>
                                    <li>{t('inj.guide.dosage_ev')}</li>
                                    <li>{t('inj.guide.dosage_ec')}</li>
                                </ul>
                                <p className="ig-title">{t('inj.guide.notes_title')}</p>
                                <ul>
                                    {[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => (
                                        <li key={n} className={n === 3 ? 'ig-danger' : n === 4 ? 'ig-warn' : ''}>
                                            {t(`inj.guide.note_${n}`)}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        </div>
                    </div>
                </div>
            ),
        });
    }

    // Quick doses are the older per-drug shortcuts; they live in the preset row so
    // the hero still has exactly one row of weight chips.
    const quickPills = quickForDrug.map(quick => (
        <button
            type="button"
            key={quick.id}
            className={`preset-pill${Math.abs(quick.value - dose) < 0.001 ? ' on' : ''}`}
            title={onDeleteQuickDose ? t('m3e.quick.remove') : undefined}
            onPointerDown={() => beginLongPress(() => {
                if (!onDeleteQuickDose) return;
                showDialog('confirm', t('m3e.quick.remove'), () => onDeleteQuickDose(quick.id));
            })}
            onPointerUp={endLongPress}
            onPointerLeave={endLongPress}
            onPointerCancel={endLongPress}
            onClick={() => {
                if (consumeSuppressedClick()) return;
                applyDose(quick.value, true);
            }}
        >
            {trimNumber(quick.value)} {currentUnit()}
        </button>
    ));

    // The gel settings that follow the converter move into the left column when the
    // converter is expanded on a wide screen. When advanced gel modeling is off, the
    // time row also flows left above the site selector to balance the columns; when
    // enabled, the extra product/coverage/wash options already fill that column.
    const flowLeft = desktopWide && route === Route.gel && gelRefExpanded;
    const flowLeftKeys = useMemo(() => {
        const keys = new Set(['gel-site', 'gel-product', 'gel-area', 'gel-co', 'gel-wash']);
        if (!showGelAdvanced) {
            keys.add('time');
        }
        return keys;
    }, [showGelAdvanced]);
    const leftEntries = flowLeft ? listEntries.filter(entry => flowLeftKeys.has(entry.key)) : [];
    const rightEntries = flowLeft ? listEntries.filter(entry => !flowLeftKeys.has(entry.key)) : listEntries;

    const renderEntry = (entry: ListEntry, idx: number) => (
        React.isValidElement(entry.node)
            ? React.cloneElement(entry.node as React.ReactElement<{ className?: string; style?: React.CSSProperties }>, {
                className: `${(entry.node as React.ReactElement<{ className?: string }>).props.className ?? ''} anim-in`,
                style: { ...(entry.node as React.ReactElement<{ style?: React.CSSProperties }>).props.style, animationDelay: `${idx * 40}ms` },
            })
            : entry.node
    );

    return (
        <div className="dose-panel">
            {!hideHeader && (
                <div className="hdr">
                    <div className="hdr-l">
                        <button type="button" className="ic-btn" data-m style={{ ['--mo' as string]: '12px' }} onClick={onCancel} aria-label={t('btn.cancel')}>
                            <Icon id="x" />
                        </button>
                        <span className="hdr-title">{isEditingExisting ? t('modal.dose.edit_title') : t('modal.dose.add_title')}</span>
                    </div>
                    <div className="hdr-r">
                        <span className="tpl-cnt">{t('m3e.tpl.count').replace('{n}', String(currentTplCount))}</span>
                        {isEditingExisting && (
                            <button
                                type="button"
                                className="del-btn"
                                aria-label={t('m3e.delete')}
                                title={t('m3e.delete')}
                                onClick={() => showDialog('confirm', t('m3e.delete_confirm'), () => { onDelete(eventToEdit!.id); onCancel(); })}
                            >
                                <Icon id="trash" />
                            </button>
                        )}
                    </div>
                </div>
            )}

            {!hideTemplates && modeTemplates.length > 0 && (
                <div
                    className="tpl-strip"
                    id="tplStrip"
                    ref={stripRef}
                    onPointerDown={onStripPointerDown}
                    onPointerMove={onStripPointerMove}
                    onPointerUp={stopStripDrag}
                    onPointerLeave={stopStripDrag}
                    onPointerCancel={stopStripDrag}
                >
                    {modeTemplates.map((tpl) => (
                        <button
                            type="button"
                            key={tpl.id}
                            className={`tpl-chip${activeTplId === tpl.id ? ' on' : ''}`}
                            style={{ ['--mo' as string]: '10px' }}
                            data-m
                            title={t('m3e.tpl.remove_hint')}
                            onPointerDown={() => beginLongPress(() => deleteTemplate(tpl))}
                            onPointerUp={endLongPress}
                            onPointerLeave={endLongPress}
                            onPointerCancel={endLongPress}
                            onClick={() => {
                                if (consumeSuppressedClick()) return;
                                toggleTemplate(tpl);
                            }}
                        >
                            <Icon id="bolt" />
                            {templateCaption(tpl)}
                        </button>
                    ))}
                </div>
            )}

            <div className="dose-body">
                <div className="cg" id="catStrip">
                    {categoriesOf(mode).map(category => (
                        <button
                            type="button"
                            key={category.id}
                            className={cat === category.id ? 'on' : ''}
                            data-m
                            style={{ ['--mo' as string]: '12px' }}
                            onClick={() => selectCategory(category.id)}
                        >
                            {t(category.nameKey)}
                        </button>
                    ))}
                </div>

                <div className="desk-grid">
                    <div>
                        <div className={`route-box${categoryRoutes.length <= 1 ? ' single' : ''}`} id="routeBox">
                            <div className="rg-strip" id="routeStrip">
                                {categoryRoutes.map(r => (
                                    <button
                                        type="button"
                                        key={r.id}
                                        className={`rt-item${route === r.id ? ' on' : ''}`}
                                        data-m
                                        style={{ ['--mo' as string]: '14px' }}
                                        onClick={() => selectRoute(r.id)}
                                    >
                                        <Icon id={r.icon} />
                                        {t(r.nameKey)}
                                    </button>
                                ))}
                            </div>
                            {(categoryRoutes.length <= 1 || routeDrugs.length > 1) && (
                                <div className="drug-sub" id="drugPills" key={`drugs-${cat}-${route}`}>
                                    {routeDrugs.map(d => (
                                        <button
                                            type="button"
                                            key={d.id}
                                            className={`drug-pill${drug.id === d.id ? ' on' : ''}`}
                                            style={{ ['--mo' as string]: '10px' }}
                                            data-m
                                            onClick={() => selectDrug(d)}
                                        >
                                            {drugTitle(d, t)}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>

                        {!isNoDose && (
                            <div className={heroClass} id="doseHero">
                                <svg className="hero-cookie" id="heroCookie" viewBox="-80 -80 160 160" style={{ transform: `rotate(${cookieDeg}deg)` }} aria-hidden="true">
                                    <path d={COOKIE_D} fill="currentColor" />
                                </svg>
                                <div className="dh-top">
                                    <div className="dh-drug" id="heroDrugName">{drugTitle(drug, t)}</div>
                                </div>
                                <div className="dh-main" id="heroMainBox" key={`pop-${popKey}`}>
                                    <button
                                        type="button"
                                        className="step-btn"
                                        data-m
                                        style={{ ['--mo' as string]: '26px 10px 26px 10px' }}
                                        onClick={() => stepDose(-1)}
                                        aria-label="-"
                                    >
                                        <svg className="step-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12" /></svg>
                                    </button>
                                    <div className="dh-val-wrap">
                                        <div className="dh-num-row">
                                            <span className="dh-input-wrap">
                                                <span className="dh-input-sizer" aria-hidden="true">{doseText || '0'}</span>
                                                <input
                                                    id="doseInput"
                                                    className="dh-input"
                                                    type="text"
                                                    size={1}
                                                    inputMode="decimal"
                                                    enterKeyHint="done"
                                                    value={doseText}
                                                    aria-label={t('m3e.field.dose')}
                                                    onChange={e => handleDoseText(e.target.value)}
                                                    onBlur={handleDoseBlur}
                                                    onKeyDown={e => {
                                                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                                            e.preventDefault();
                                                            e.currentTarget.blur();
                                                        }
                                                    }}
                                                />
                                            </span>
                                            <span className="dh-unit" id="doseUnit">{currentUnit()}</span>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        className="step-btn"
                                        data-m
                                        style={{ ['--mo' as string]: '10px 26px 10px 26px' }}
                                        onClick={() => stepDose(1)}
                                        aria-label="+"
                                    >
                                        <svg className="step-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v12M6 12h12" /></svg>
                                    </button>
                                </div>
                                <div className="preset-row" id="presetRow" key={`presets-${drugId}-${patchMode}`}>
                                    {currentPresets().map((value, idx) => (
                                        <button
                                            type="button"
                                            key={`${value}-${idx}`}
                                            className={`preset-pill${Math.abs(value - dose) < 0.001 ? ' on' : ''}`}
                                            style={{ ['--mo' as string]: '10px' }}
                                            data-m
                                            onClick={() => applyDose(value, true)}
                                        >
                                            {trimNumber(value)} {currentUnit()}
                                        </button>
                                    ))}
                                    {quickPills}
                                </div>
                                {drug.noCurveReasonKey && (
                                    <div className="hero-peak warn-only anim-in" id="peakBar">
                                        <span>{t(drug.noCurveReasonKey)}</span>
                                    </div>
                                )}
                            </div>
                        )}

                        {isGnrh && (
                            <div className="gnrh-card anim-in" id="gnrhCard">
                                <div className="ic"><Icon id="syr" /></div>
                                <div className="tx">
                                    <div className="t">{t('m3e.gnrh.title')}</div>
                                    <div className="s">{t('m3e.gnrh.desc')}</div>
                                </div>
                            </div>
                        )}

                        {/* Expanded converter: the settings that used to sit below it flow
                            into the empty half-column under the peak bar instead of
                            stretching the right column past the fold. */}
                        {leftEntries.length > 0 && (
                            <div className="list m3e-flowed">
                                {leftEntries.map((entry, idx) => (
                                    <React.Fragment key={`${animTick}-${entry.key}`}>
                                        {renderEntry(entry, idx)}
                                    </React.Fragment>
                                ))}
                            </div>
                        )}
                    </div>

                    <div>
                        <div className="list" id="detailList">
                            {rightEntries.map((entry, idx) => (
                                <React.Fragment key={`${animTick}-${entry.key}`}>
                                    {renderEntry(entry, idx)}
                                </React.Fragment>
                            ))}
                        </div>
                    </div>
                </div>
            </div>

            <div className="bot-bar">
                {isEditingExisting && hideHeader && (
                    <button
                        type="button"
                        className="del-btn"
                        aria-label={t('m3e.delete')}
                        title={t('m3e.delete')}
                        onClick={() => showDialog('confirm', t('m3e.delete_confirm'), () => { onDelete(eventToEdit!.id); onCancel(); })}
                    >
                        <Icon id="trash" />
                    </button>
                )}
                {!hideTemplates && (
                    activeTpl ? (
                        tplDirty ? (
                            <button type="button" className="tpl-toggle" data-m style={{ ['--mo' as string]: '14px' }} onClick={openTplEditSheet}>
                                <Icon id="mark" />{t('m3e.tpl.modify')}
                            </button>
                        ) : (
                            <button type="button" className="tpl-toggle" data-m style={{ ['--mo' as string]: '14px' }} onClick={() => deleteTemplate(activeTpl)}>
                                <Icon id="trash" />{t('m3e.tpl.delete')}
                            </button>
                        )
                    ) : (
                        <button type="button" className="tpl-toggle" data-m style={{ ['--mo' as string]: '14px' }} onClick={openTplSheet}>
                            <Icon id="mark" />{t('m3e.tpl.save')}
                        </button>
                    )
                )}
                <button type="button" className="save-btn" data-m style={{ ['--mo' as string]: '16px' }} onClick={handleSave}>
                    <Icon id="check" />{accentSubmit ? t('dose.add_submit') : t('m3e.save')}
                </button>
            </div>

            {/* Secondary page: the shared calendar + clock page. The dose panel used
                to carry its own copy, which drifted: its minute stepper moved in 5s
                and its digits were not editable. One implementation, one behaviour. */}
            <TimePage
                open={showTimePage}
                initialDate={timeIsNow ? new Date() : time}
                onClose={() => setShowTimePage(false)}
                onConfirm={confirmTime}
                onRestoreNow={restoreNow}
            />

            {/* Save-as-template sheet */}
            <div className={`scrim${showTplSheet ? ' open' : ''}`} onClick={closeTplSheet} />
            <div className={`sheet${showTplSheet ? ' open' : ''}`} id="tplSheet" inert={!showTplSheet} role="dialog" aria-modal="true" aria-label={t('m3e.tpl.sheet_title')}>
                <div className="sh-handle" />
                <div className="sh-title">{tplSheetMode === 'edit' ? t('m3e.tpl.edit_title') : t('m3e.tpl.sheet_title')}</div>
                <div className="sh-sub">{tplSheetMode === 'edit' ? t('m3e.tpl.edit_desc') : t('m3e.tpl.save_desc')}</div>
                <input
                    type="text"
                    className="fld"
                    id="tplNameInput"
                    value={templateName}
                    maxLength={18}
                    placeholder={t('m3e.tpl.name_placeholder')}
                    onChange={e => setTemplateName(e.target.value)}
                />
                <div className="sh-actions">
                    <button type="button" className="sh-btn cancel" onClick={closeTplSheet}>{t('btn.cancel')}</button>
                    <button type="button" className="sh-btn ok" onClick={confirmTplSheet}>{tplSheetMode === 'edit' ? t('m3e.tpl.save_changes') : t('m3e.tpl.add')}</button>
                </div>
            </div>

            <div className={`dose-snack${snack ? ' on' : ''}`}>{snack}</div>
        </div>
    );
};

export default DoseForm;
