import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import { useTranslation } from '../contexts/LanguageContext';
import { formatDate, formatTime } from '../utils/helpers';
import {
    SimulationResult, DoseEvent, LabResult, HRTMode,
    interpolateConcentration_E2, interpolateConcentration_CPA, interpolateConcentration_T,
    convertToPgMl, convertToNgDl, isTestosteroneLab, isEstradiolLab, T_ESTERS,
} from '../../logic';
import { Activity, ChevronDown } from '../icons';
import { ConnectedButtonGroup } from '../ui/proto';
import { useHRTMode } from '../contexts/HRTModeContext';
import { useElementSize } from '../hooks/useElementSize';
import { buildCandles, resolveCandleIntervalH, type CandleBaseH } from '../utils/candles';
import type { ChartStyle } from '../constants';

const HOUR = 3600000;
const DAY = 24 * HOUR;

type RangeKey = '3d' | '30d' | 'all';

/** How long a bounded range shows, in ms. */
const RANGE_SPAN_MS: Record<Exclude<RangeKey, 'all'>, number> = {
    '3d': 3 * DAY,
    '30d': 30 * DAY,
};

/** How far in a pinch may go. Below this the plot is all one candle. */
const ZOOM_MIN_SPAN_MS = 12 * HOUR;

/** The vertical display scale a reader can set on the left axis. Session-only:
 *  it lives in a module variable so it survives the chart remounting as the tabs
 *  change, and resets to the default when the app or the page is reopened. */
const Y_SCALE_MIN = 0.5;
const Y_SCALE_MAX = 4;
const clampYScale = (v: number) => Math.min(Y_SCALE_MAX, Math.max(Y_SCALE_MIN, v));
let sessionYScale = 1;

const useSessionYScale = (): [number, React.Dispatch<React.SetStateAction<number>>] => {
    const [scale, setScale] = useState(sessionYScale);
    const update: React.Dispatch<React.SetStateAction<number>> = (value) => {
        setScale(prev => {
            const next = typeof value === 'function' ? (value as (p: number) => number)(prev) : value;
            sessionYScale = next;
            return next;
        });
    };
    return [scale, update];
};

// Pick a "nice" rounding step (1/2/5 × 10^n) near the requested magnitude.
const niceStep = (raw: number): number => {
    if (!(raw > 0)) return 1;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    const nice = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
    return nice * mag;
};

// Build a padded, tick-friendly [min, max] domain from observed values.
const buildYDomain = (min: number, max: number): [number, number] => {
    if (!Number.isFinite(min) || !Number.isFinite(max) || max <= 0) return [0, 1];
    if (max === min) max = max + (max * 0.15 || 1);
    const pad = (max - min) * 0.12;
    const step = niceStep((max - min + 2 * pad) / 4);
    const lo = Math.max(0, Math.floor((min - pad) / step) * step);
    let hi = Math.ceil((max + pad) / step) * step;
    if (hi <= lo) hi = lo + step;
    return [lo, hi];
};

const ticksFor = ([lo, hi]: [number, number]): number[] => {
    const step = niceStep((hi - lo) / 4);
    const out: number[] = [];
    for (let v = lo; v <= hi + step * 0.5; v += step) out.push(Math.round(v / step) * step);
    return out;
};

type SeriesPoint = { t: number; p: number; s: number | null };

/** Min/max decimation: keeps the peaks and troughs of each time bucket, so a
 *  multi-year "all" window draws a few thousand points instead of every
 *  simulation sample, without inventing a curve smoother than the data. */
const decimateSeries = (pts: SeriesPoint[], budget: number, key: 'p' | 's'): SeriesPoint[] => {
    if (budget <= 0 || pts.length <= budget) return pts;
    const out: SeriesPoint[] = [];
    const step = pts.length / budget;
    let i = 0;
    while (i < pts.length) {
        const end = Math.min(pts.length, Math.max(i + 1, Math.ceil(i + step)));
        let lo = -1, hi = -1, loV = Infinity, hiV = -Infinity;
        for (let j = i; j < end; j++) {
            const v = pts[j][key];
            if (v == null || !Number.isFinite(v)) continue;
            if (v < loV) { loV = v; lo = j; }
            if (v > hiV) { hiV = v; hi = j; }
        }
        if (lo < 0) {
            // A gap: keep one point so the line still breaks where the series is absent.
            out.push(pts[i]);
        } else {
            const a = Math.min(lo, hi), b = Math.max(lo, hi);
            out.push(pts[a]);
            if (b !== a) out.push(pts[b]);
        }
        i = end;
    }
    return out;
};

const prefersReducedMotion = () =>
    typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** Eases a [lo, hi] pair toward its target, so a change of scale glides under
 *  the curve instead of snapping to it. This is the axis behaviour from the
 *  product film. `instant` bypasses it, which is what a live drag needs: the
 *  window has to track the finger, not lag behind it. */
const useEasedPair = (target: [number, number], instant: boolean): [number, number] => {
    const [shown, setShown] = useState<[number, number]>(target);
    const shownRef = useRef<[number, number]>(target);
    const targetRef = useRef<[number, number]>(target);
    const rafRef = useRef(0);
    const lastRef = useRef(0);
    targetRef.current = target;

    // The loop lives across renders rather than inside one. It reads the target
    // through a ref, so a target that keeps moving (the window tracks "now", and
    // the y domain follows the slice the ease itself is widening) just steers the
    // animation already in flight. Tearing the effect down and rebuilding it on
    // every target change instead cancelled the pending frame before it could
    // run, and the ease then never advanced at all: switching 30d/all back to 7d
    // left the drawn window stuck on the old one, squeezing the whole visible
    // range into a hairline at the right-hand edge.
    useEffect(() => {
        if (instant || prefersReducedMotion()) {
            if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0; }
            shownRef.current = targetRef.current;
            setShown(targetRef.current);
            return;
        }
        if (rafRef.current) return;                     // already easing — let it keep going
        lastRef.current = performance.now();
        const step = (now: number) => {
            const dt = Math.min(64, now - lastRef.current);
            lastRef.current = now;
            const [tl, th] = targetRef.current;
            const [cl, ch] = shownRef.current;
            const k = 1 - Math.exp(-dt / 95);            // ~95 ms time constant
            const nl = cl + (tl - cl) * k;
            const nh = ch + (th - ch) * k;
            const span = Math.abs(th - tl) || 1;
            const done = Math.abs(nl - tl) / span < 1e-4 && Math.abs(nh - th) / span < 1e-4;
            shownRef.current = done ? [tl, th] : [nl, nh];
            setShown(shownRef.current);
            rafRef.current = done ? 0 : requestAnimationFrame(step);
        };
        rafRef.current = requestAnimationFrame(step);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [target[0], target[1], instant]);

    // The cancelled frame's id is zeroed, not just cancelled: a stale non-zero
    // id is indistinguishable from a loop still in flight, and the guard above
    // would then never let a new loop start. React StrictMode's double mount
    // hits exactly this — unmount cancels the pending frame, remount sees the
    // dead id, and the ease freezes on its first target for the component's
    // whole life.
    useEffect(() => () => {
        if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0; }
    }, []);

    return shown;
};

/** Holds the outgoing label set on screen alongside the incoming one, so axis
 *  labels dissolve between scales rather than popping in and out. */
function useFadingSet<T>(items: T[], sig: string, instant = false): { prev: T[]; next: T[]; u: number } {
    const last = useRef({ items, sig });
    const [fade, setFade] = useState<{ prev: T[]; u: number }>({ prev: [], u: 1 });

    useEffect(() => {
        if (sig === last.current.sig) return;
        const outgoing = last.current.items;
        last.current = { items, sig };
        // Dates change on every frame of a drag; dissolving each one just
        // reads as flicker, so during a drag they simply swap.
        if (instant || prefersReducedMotion()) { setFade({ prev: [], u: 1 }); return; }
        setFade({ prev: outgoing, u: 0 });
        let raf = 0;
        const start = performance.now();
        const step = (now: number) => {
            const u = Math.min(1, (now - start) / 280);
            setFade(f => ({ prev: f.prev, u }));
            if (u < 1) raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
        return () => cancelAnimationFrame(raf);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sig, instant]);

    if (sig === last.current.sig) last.current.items = items;
    return { prev: fade.prev, next: items, u: fade.u };
}

const fmtAxis = (v: number) => (v >= 100 || v % 1 === 0 ? String(Math.round(v)) : v < 1 ? v.toFixed(2) : v.toFixed(1));

const ResultChart = ({
    sim,
    events,
    labResults = [],
    calibrationFn = (_t: number) => 1,
    calibrationOffsetFn,
    onCalFactorClick,
    hasRouteCalibration = false,
    onPointClick,
    isDarkMode = false,
    mode,
    title,
    timeZone,
    chartStyle = 'line',
    tall = false,
}: {
    sim: SimulationResult | null;
    events: DoseEvent[];
    labResults?: LabResult[];
    calibrationFn?: (timeH: number) => number;
    /** Additive endogenous baseline in pg/mL; see CalibrationResult.offsetFn. */
    calibrationOffsetFn?: (timeH: number) => number;
    /** Tap handler for the current calibration multiplier chip (opens detail sheet). */
    onCalFactorClick?: () => void;
    /** Keep the multiplier chip visible even at ×1.00 when per-route calibration is active. */
    hasRouteCalibration?: boolean;
    onPointClick?: (e: DoseEvent) => void;
    isDarkMode?: boolean;
    mode?: HRTMode;
    title?: string;
    timeZone?: string;
    /** Line or candle view for the primary series — the personalization setting. */
    chartStyle?: ChartStyle;
    /**
     * Draw the plot taller. The overview passes this when the dose grid is off,
     * so the chart takes the height the grid would have left it — the pane is
     * not simply emptier, it is filled.
     */
    tall?: boolean;
}) => {
    const { t, lang } = useTranslation();
    const { isTransmasc: contextIsTransmasc } = useHRTMode();
    const isTransmasc = mode ? mode === 'transmasc' : contextIsTransmasc;
    const clipId = useId().replace(/:/g, '');

    const [plotEl, setPlotEl] = useState<HTMLDivElement | null>(null);
    const { width, height } = useElementSize(plotEl);

    const [range, setRange] = useState<RangeKey>('3d');
    // A pinch or Ctrl+wheel sets this; null means "follow the range preset", which
    // is the untouched behaviour. Picking a range button clears it, so the presets
    // stay reachable after any amount of zooming.
    const [zoomSpan, setZoomSpan] = useState<number | null>(null);
    const [yScale, setYScale] = useSessionYScale();
    const [hover, setHover] = useState<number | null>(null);
    const [panOffset, setPanOffset] = useState(0); // ms the window is dragged from its centered base
    const [dragging, setDragging] = useState(false);
    const dragRef = useRef<{ startX: number; startY: number; startOffset: number; moved: boolean; pointerId: number } | null>(null);
    // A finger on the plot scrubs the readout; the axis gutter, the time-label
    // strip under the plot, and a mouse drag are the pan targets, so a press on
    // the curve never moves it.
    const scrubRef = useRef<{ startX: number; startY: number; active: boolean } | null>(null);
    const yDragRef = useRef<{ startY: number; startScale: number; pointerId: number } | null>(null);
    // Two fingers on the plot are the x-axis zoom. Keyed by pointer id, so a finger
    // lifting mid-pinch leaves the other one still tracking.
    const pinchRef = useRef<Map<number, { x: number; y: number }>>(new Map());
    const zoomGestureRef = useRef<{ dist: number } | null>(null);
    // The window as the last gesture saw it. React state lands a render later, and
    // a pinch fires several pointermoves per frame; reading state would zoom against
    // a span that has already moved on beneath the fingers.
    const viewRef = useRef<{ t0: number; t1: number }>({ t0: 0, t1: 0 });
    /** A drag that started on the x-axis label strip: fine panning, no readout. */
    const axisDragRef = useRef<{ startX: number; startOffset: number; pointerId: number } | null>(null);
    // Where the current press went down, pan or no pan, so lifting can tell a tap
    // from a swipe.
    const pressRef = useRef<{ x: number; y: number } | null>(null);

    const selectRange = (r: RangeKey) => { setRange(r); setPanOffset(0); setZoomSpan(null); };

    // The pan is a one-off nudge, not a stored position: choosing another view
    // starts from that view's own window again.
    useEffect(() => { setPanOffset(0); }, [chartStyle]);

    /**
     * The plotted colours, read from the app's role tokens.
     *
     * Read rather than imported so the chart follows whichever theme and key colour are
     * active with no prop threading — the tokens resolve on `<html>`, and the rest of the
     * interface already works this way.
     *
     * It previously carried a terracotta palette of its own, inherited from upstream and
     * never migrated: a warm salmon curve on a pink-and-blue interface. `isDarkMode` stays
     * a dependency so a theme switch re-reads, since reading a custom property does not
     * re-render on its own.
     */
    const c = useMemo(() => {
        const cs = getComputedStyle(document.documentElement);
        const role = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
        return {
            primary: role('--color-m3-chart-series-1', '#2C6E8F'),
            second: role('--color-m3-chart-series-2', '#7A4E92'),
            grid: role('--color-m3-chart-grid', '#E4E5EA'),
            axis: role('--color-m3-chart-axis', '#6A6D78'),
            faint: role('--color-m3-chart-faint', '#B4B7C0'),
            dot: role('--color-m3-chart-marker', '#FFFFFF'),
            lab: role('--color-m3-chart-lab', '#A16207'),
            // Candle direction colours, the convention the reader asked for:
            // rising = green, falling = red (红跌绿涨). The theme's own success
            // and error roles, so dark mode carries them with everything else.
            up: role('--color-m3-success', '#2E7D32'),
            down: role('--color-m3-error', '#C62828'),
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isDarkMode]);

    // Which series are relevant for the current mode / logged doses.
    const hasE2 = isTransmasc ? false : events.some(e => e.ester !== 'CPA' && !T_ESTERS.has(e.ester));
    const hasCPA = !isTransmasc && events.some(e => e.ester === 'CPA');
    const primaryIsCPA = !isTransmasc && !hasE2 && hasCPA;
    const hasSecondary = hasE2 && hasCPA; // CPA shown on its own right-hand axis

    const primaryMeta = isTransmasc
        ? { label: t('label.total_t'), unit: 'ng/dl', decimals: 0 }
        : primaryIsCPA
            ? { label: t('label.cpa_chart'), unit: 'ng/ml', decimals: 2 }
            : { label: t('label.e2'), unit: 'pg/ml', decimals: 1 };

    // Typical target band for the primary series, matching the reference ranges the
    // app uses for its status labels (see useAppData currentStatus): transmasc total-T
    // sits in the ~350–1000 ng/dL male range; transfem E2 in the 100–250 pg/mL band (or
    // 100–400 pg/mL for injections to cover mid-cycle physiologic peaks).
    // CPA has no target range, so it gets none. Shown as a quiet shaded region only.
    const isInjectionRegimen = useMemo(() => {
        const nowH = Date.now() / HOUR;
        const sorted = [...events]
            .filter(e => e.route !== 'patchRemove' && (!isTransmasc ? e.ester !== 'CPA' && !T_ESTERS.has(e.ester) : T_ESTERS.has(e.ester)))
            .sort((a, b) => b.timeH - a.timeH);
        if (sorted.length === 0) return false;
        if (sorted[0].route === 'injection') return true;
        const getEsterLifespanH = (ester: string): number => {
            if (ester === 'EB') return 24 * 5;
            if (ester === 'EV') return 24 * 12;
            if (ester === 'EC' || ester === 'EN' || ester === 'TC' || ester === 'TE') return 24 * 21;
            if (ester === 'EU') return 24 * 60;
            if (ester === 'TU') return 24 * 84;
            return 24 * 14;
        };
        return sorted.some(e => e.route === 'injection' && (nowH - e.timeH) <= getEsterLifespanH(e.ester));
    }, [events, isTransmasc]);

    const primaryTarget = useMemo<{ low: number; high: number } | null>(() => {
        if (isTransmasc) return { low: 350, high: 1000 };
        if (primaryIsCPA) return null;
        return isInjectionRegimen ? { low: 100, high: 400 } : { low: 100, high: 250 };
    }, [isTransmasc, primaryIsCPA, isInjectionRegimen]);

    // Resample the simulation into the (time, primary, secondary) shape we plot.
    const data = useMemo(() => {
        if (!sim || sim.timeH.length === 0) return [] as { t: number; p: number; s: number | null }[];
        return sim.timeH.map((h, i) => {
            const time = h * HOUR;
            if (isTransmasc) return { t: time, p: sim.concNGdL_T?.[i] ?? 0, s: null };
            const e2 = sim.concPGmL_E2[i] * calibrationFn(h) + (calibrationOffsetFn?.(h) ?? 0);
            const cpa = sim.concPGmL_CPA[i];
            return { t: time, p: primaryIsCPA ? cpa : e2, s: hasSecondary ? cpa : null };
        });
    }, [sim, calibrationFn, calibrationOffsetFn, isTransmasc, primaryIsCPA, hasSecondary]);

    // A clock that ticks, not one that is read on every render. `now` anchors the
    // visible window, the "now" marker and the calibration read-off; taking it
    // from Date.now() inline made every one of those a fresh value on each of the
    // ~60 renders a second an animation produces, so nothing downstream of it
    // could ever settle. A minute is finer than this chart resolves, and it is
    // the cadence the readings above it already refresh on.
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 60000);
        return () => clearInterval(id);
    }, []);

    const fullMin = data.length ? data[0].t : now;
    const fullMax = data.length ? data[data.length - 1].t : now;

    // ── Candle (K线) view ──────────────────────────────────────────────────
    // The primary series read as OHLC buckets — see utils/candles.ts. The
    // interval follows the range: 7d draws 4-hour candles, and a longer window
    // draws daily (or weekly past 120 days). The header chip discloses what
    // actually ran rather than silently drawing something else.
    const isCandle = chartStyle !== 'line';
    // The span the window will show, before any future cap — enough to pick the
    // interval without depending on the window we are about to compute from it.
    // A pinch overrides the preset's own width; null keeps the preset's.
    const presetSpanMs = range === 'all' ? Math.max(DAY, fullMax - fullMin) : RANGE_SPAN_MS[range];
    const spanMs = zoomSpan ?? presetSpanMs;
    const candleBaseH: CandleBaseH = spanMs <= 3.5 * DAY ? 4 : 24;
    const candleSpanMs = spanMs;
    const candleIntervalH = isCandle ? resolveCandleIntervalH(candleBaseH, candleSpanMs) : 24;
    // Candle view never shows more than two candles of empty future. The
    // simulation runs on past "now" (to the last dose plus its lifetime), so
    // without this the plot is mostly candles that have not happened yet.
    const futureCap = now + 2 * candleIntervalH * HOUR;

    // The line view runs one day past "now": the curve keeps being drawn there
    // (the simulation covers the last dose's lifetime), and the forward window is
    // what the reader asked for — the point of the chart is seeing where the level
    // is heading, not only where it has been. The header's number is still the
    // reading at "now", and the "现在" marker sits on the curve at that moment.
    const lineFutureCap = now + DAY;

    // The window a given span produces, anchored the way the presets anchor it.
    // A function rather than only a memo: a pinch has to know what window the span
    // it is heading for would produce, so it can put the pan back under the
    // fingers in the same update instead of drifting away from them.
    const windowForSpan = (span: number): [number, number] => {
        // Anchor the right edge then walk back one span. In candle view the right
        // edge stops two candles past now; in line view one day past now. Only the
        // candle view is clamped back to the last datum — the line view is allowed
        // to end in empty future, which is the one-day forward window.
        const center = Math.min(Math.max(now, fullMin), fullMax);
        let hi = isCandle
            ? Math.min(futureCap, fullMax)
            : Math.min(center + span / 2, lineFutureCap);
        let lo = hi - span;
        if (lo < fullMin) {
            lo = fullMin;
            hi = isCandle ? Math.min(fullMax, lo + span) : Math.min(lineFutureCap, lo + span);
        }
        return [lo, hi];
    };

    // Base window (before drag) — centered on "now" for 3d/30d, full span for "all".
    const baseWindow = useMemo<[number, number]>(() => {
        if (data.length === 0) return [fullMin, fullMax];
        // A zoomed window is by definition narrower than everything, so the "all"
        // preset's full-extent special case does not apply to it.
        if (zoomSpan != null) return windowForSpan(zoomSpan);
        if (range === 'all') {
            const hi = isCandle ? Math.min(fullMax, futureCap) : Math.min(fullMax, lineFutureCap);
            return [fullMin, Math.max(fullMin, hi)];
        }
        return windowForSpan(RANGE_SPAN_MS[range]);
    }, [zoomSpan, range, data.length, fullMin, fullMax, now, isCandle, futureCap, lineFutureCap]);

    // How far the window can be dragged in each direction without leaving the data.
    const [minOffset, maxOffset] = useMemo<[number, number]>(() => {
        const a = fullMin - baseWindow[0]; // shifts t0 down to fullMin
        const b = fullMax - baseWindow[1]; // shifts t1 up to fullMax
        return [Math.min(a, b), Math.max(a, b)];
    }, [baseWindow, fullMin, fullMax]);

    // Visible window with the (clamped) drag offset applied.
    const [t0, t1] = useMemo<[number, number]>(() => {
        const off = Math.max(minOffset, Math.min(maxOffset, panOffset));
        return [baseWindow[0] + off, baseWindow[1] + off];
    }, [baseWindow, panOffset, minOffset, maxOffset]);
    const canPan = maxOffset - minOffset > DAY;

    useEffect(() => { viewRef.current = { t0, t1 }; }, [t0, t1]);

    // The window actually on screen. It eases toward the target so a change of
    // range glides, but a live drag is exempt: the plot has to track the finger.
    const [vt0, vt1] = useEasedPair([t0, t1], dragging);

    // Only the slice we draw (plus one neighbour each side so lines reach the
    // edges). It spans the union of the target window and the one currently
    // drawn: mid-ease those differ, and slicing to the target alone leaves the
    // rest of the plot with no data to draw, which is what made 30d to 7d snap
    // rather than stretch.
    const slice = useMemo(() => {
        if (data.length === 0) return [];
        const lo0 = Math.min(t0, vt0), hi0 = Math.max(t1, vt1);
        let lo = 0, hi = data.length - 1;
        while (lo < data.length - 1 && data[lo + 1].t < lo0) lo++;
        while (hi > 0 && data[hi - 1].t > hi0) hi--;
        return data.slice(Math.max(0, lo), Math.min(data.length, hi + 1));
    }, [data, t0, t1, vt0, vt1]);

    const labPoints = useMemo(() => {
        if (!labResults.length) return [];
        return labResults
            .filter(l => (isTransmasc ? isTestosteroneLab(l) : isEstradiolLab(l)))
            .map(l => ({
                t: l.timeH * HOUR,
                v: isTransmasc ? convertToNgDl(l.concValue, l.unit) : convertToPgMl(l.concValue, l.unit),
                raw: l.concValue, unit: l.unit, id: l.id,
            }))
            .filter(l => l.t >= t0 && l.t <= t1);
    }, [labResults, isTransmasc, t0, t1]);

    // Dose markers sit on whichever axis their compound belongs to. They are a
    // 3-day-range affordance: on 30 days and "all" a dot per dose is dense enough
    // to read as noise, and the curve already says when the levels moved.
    const showDoseMarkers = spanMs <= 3.5 * DAY;
    const markers = useMemo(() => {
        if (!sim || !showDoseMarkers) return [];
        return events.map(e => {
            const isT = T_ESTERS.has(e.ester);
            const isCPA = e.ester === 'CPA';
            if (isTransmasc ? !isT : isT) return null;
            let value: number | null, axis: 'p' | 's';
            if (isTransmasc) { value = interpolateConcentration_T(sim, e.timeH); axis = 'p'; }
            else if (isCPA) { value = interpolateConcentration_CPA(sim, e.timeH); axis = hasSecondary ? 's' : 'p'; }
            else { const v = interpolateConcentration_E2(sim, e.timeH); value = v == null ? null : v * calibrationFn(e.timeH) + (calibrationOffsetFn?.(e.timeH) ?? 0); axis = 'p'; }
            const v = value != null && Number.isFinite(value) ? value : 0;
            return { t: e.timeH * HOUR, v, axis, event: e };
        }).filter((m): m is { t: number; v: number; axis: 'p' | 's'; event: DoseEvent } => !!m && m.t >= t0 && m.t <= t1);
    }, [sim, events, isTransmasc, hasSecondary, calibrationFn, calibrationOffsetFn, showDoseMarkers, t0, t1]);

    // Candles are built from the drawn slice by resolveCandleIntervalH's choice
    // of interval (computed above, with the window).
    const candles = useMemo(
        () => (isCandle ? buildCandles(slice.map(d => ({ t: d.t, v: d.p })), candleIntervalH) : []),
        [isCandle, slice, candleIntervalH],
    );

    // Y domains scale to what's visible in the current window.
    const yPrimary = useMemo(() => {
        let mx = -Infinity;
        for (const d of slice) if (d.p > mx) mx = d.p;
        for (const l of labPoints) if (l.v > mx) mx = l.v;
        for (const m of markers) if (m.axis === 'p' && m.v > mx) mx = m.v;
        // Keep the target band's lower edge on-screen so "below target" reads clearly,
        // without forcing the whole (often much higher) band into view.
        if (primaryTarget) mx = Math.max(mx, primaryTarget.low * 1.05);
        // The left axis is also the reader's zoom control: they can widen or
        // tighten the visible concentration window for finer or coarser readings.
        return buildYDomain(0, mx * yScale);
    }, [slice, labPoints, markers, primaryTarget, yScale]);

    const ySecondary = useMemo(() => {
        if (!hasSecondary) return [0, 1] as [number, number];
        let mx = -Infinity;
        for (const d of slice) if (d.s != null && d.s > mx) mx = d.s;
        for (const m of markers) if (m.axis === 's' && m.v > mx) mx = m.v;
        return buildYDomain(0, mx);
    }, [slice, markers, hasSecondary]);

    // Layout. The plot is drawn in raw SVG units, so unlike the rest of the UI
    // it does not follow the root font size. Reading that size back keeps the
    // axis type and the gutters it sits in proportional when the desktop scale
    // steps up. Recomputed with the measured size, which is what a breakpoint
    // change triggers.
    const ui = useMemo(() => {
        if (typeof window === 'undefined') return 1;
        const px = parseFloat(getComputedStyle(document.documentElement).fontSize);
        return Number.isFinite(px) && px > 0 ? px / 16 : 1;
    }, [width, height]);
    const axisFont = 10 * ui;

    const mL = 32 * ui;
    const mR = (hasSecondary ? 32 : 26) * ui;
    const mT = 14 * ui;
    const mB = 26 * ui;
    const plotW = Math.max(0, width - mL - mR);
    const plotH = Math.max(0, height - mT - mB);

    // Candle body width, from how many candles the *target* window holds — not
    // from the drawn array, which spans the eased union and would pulse the
    // widths mid-glide. Capped so a two-candle window does not paint planks.
    const candleW = Math.max(1, Math.min(14, ((plotW * candleIntervalH * HOUR) / Math.max(1, t1 - t0)) * 0.66));

    // Entrance timing. A marker at x is delayed by however long the sweep takes
    // to reach it, so it lands with the line rather than ahead of it.
    const SWEEP_MS = 900;
    const sweepDelay = (x: number) =>
        plotW > 0 ? `${Math.round(Math.max(0, Math.min(1, (x - mL) / plotW)) * SWEEP_MS)}ms` : '0ms';

    // The vertical axes ease too. Targets stay exact, so hit-testing and the
    // window maths are unaffected; only what is drawn glides.
    const [vy0, vy1] = useEasedPair(yPrimary, false);
    const [vs0, vs1] = useEasedPair(ySecondary, false);

    const X = (time: number) => mL + (vt1 === vt0 ? 0 : ((time - vt0) / (vt1 - vt0)) * plotW);
    const YP = (v: number) => mT + plotH - ((v - vy0) / (vy1 - vy0)) * plotH;
    const YS = (v: number) => mT + plotH - ((v - vs0) / (vs1 - vs0)) * plotH;

    // Monotone cubic Hermite interpolation (Fritsch–Carlson), the same curve
    // family as d3's curveMonotoneX: smoothly connects the sample points
    // without ever overshooting past a local min/max, so a peak never renders
    // higher than the data and a trough never dips below it. Straight `L`
    // segments would always look faceted at the scale a PK curve is viewed at,
    // no matter how dense the underlying simulation grid is.
    const monotonePath = (xs: number[], ys: number[]): string => {
        const n = xs.length;
        if (n === 0) return '';
        if (n === 1) return `M${xs[0].toFixed(1)} ${ys[0].toFixed(1)}`;

        const d: number[] = [];
        for (let i = 0; i < n - 1; i++) {
            const h = xs[i + 1] - xs[i];
            d.push(h !== 0 ? (ys[i + 1] - ys[i]) / h : 0);
        }

        const m: number[] = new Array(n);
        m[0] = d[0];
        m[n - 1] = d[n - 2];
        for (let i = 1; i < n - 1; i++) {
            m[i] = (d[i - 1] === 0 || d[i] === 0 || (d[i - 1] < 0) !== (d[i] < 0))
                ? 0
                : (d[i - 1] + d[i]) / 2;
        }
        for (let i = 0; i < n - 1; i++) {
            if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
            const a = m[i] / d[i];
            const b = m[i + 1] / d[i];
            const s = a * a + b * b;
            if (s > 9) {
                const t = 3 / Math.sqrt(s);
                m[i] *= t;
                m[i + 1] *= t;
            }
        }

        let out = `M${xs[0].toFixed(1)} ${ys[0].toFixed(1)}`;
        for (let i = 0; i < n - 1; i++) {
            const dx = (xs[i + 1] - xs[i]) / 3;
            const c1x = xs[i] + dx;
            const c1y = ys[i] + m[i] * dx;
            const c2x = xs[i + 1] - dx;
            const c2y = ys[i + 1] - m[i + 1] * dx;
            out += `C${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${xs[i + 1].toFixed(1)} ${ys[i + 1].toFixed(1)}`;
        }
        return out;
    };

    // The drawn series, decimated to about two points per pixel: a multi-year
    // "all" window is tens of thousands of samples, and rebuilding their path on
    // every pointer move is what made tapping that range stutter. Min/max
    // decimation keeps each bucket's extremes, so peaks survive the reduction.
    const drawBudget = Math.max(160, Math.round(plotW));
    const drawPointsP = useMemo(
        () => (isCandle ? [] : decimateSeries(slice, drawBudget, 'p')),
        [isCandle, slice, drawBudget],
    );
    const drawPointsS = useMemo(
        () => (isCandle || !hasSecondary ? [] : decimateSeries(slice, drawBudget, 's')),
        [isCandle, hasSecondary, slice, drawBudget],
    );

    // Path strings are memoized separately from the render: a hover only moves
    // the crosshair, and it should not pay for the curve again. The part past
    // "now" is a projection, so it is split off and drawn dashed; a bridged point
    // at "now" keeps the two segments meeting without a gap.
    const linePaths = useMemo(() => {
        const build = (pts: SeriesPoint[], key: 'p' | 's') => {
            const xy = (pt: SeriesPoint) => ({
                t: pt.t,
                x: X(pt.t),
                y: key === 'p' ? YP(pt.p) : YS(pt.s as number),
            });
            const valid = pts.filter(pt => {
                const v = key === 'p' ? pt.p : pt.s;
                return v != null && Number.isFinite(v);
            });
            const past = valid.filter(pt => pt.t <= now).map(xy);
            const future = valid.filter(pt => pt.t >= now).map(xy);
            if (past.length && future.length) {
                const a = past[past.length - 1];
                const b = future[0];
                if (a.t < now && b.t > now) {
                    const u = (now - a.t) / (b.t - a.t);
                    const bridge = { t: now, x: X(now), y: a.y + (b.y - a.y) * u };
                    past.push(bridge);
                    future.unshift(bridge);
                }
            }
            const toPath = (seg: { x: number; y: number }[]) =>
                seg.length ? monotonePath(seg.map(v => v.x), seg.map(v => v.y)) : '';
            return { solid: toPath(past), dashed: toPath(future) };
        };
        return { p: build(drawPointsP, 'p'), s: build(drawPointsS, 's') };
        // X/YP/YS are rebuilt each render; their inputs are listed instead.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [drawPointsP, drawPointsS, now, vt0, vt1, vy0, vy1, vs0, vs1, mL, mT, plotW, plotH]);

    const xTicks = useMemo(() => {
        if (plotW <= 0) return [];
        const count = Math.max(2, Math.min(6, Math.floor(plotW / (90 * ui))));
        const seen = new Set<string>();
        const out: { time: number; label: string }[] = [];
        for (let i = 0; i <= count; i++) {
            const time = t0 + ((t1 - t0) * i) / count;
            const label = formatDate(new Date(time), lang, timeZone);
            if (seen.has(label)) continue;
            seen.add(label);
            out.push({ time, label });
        }
        return out;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [t0, t1, plotW, lang, timeZone, mL, ui]);

    // Label sets for both axes, each carrying whatever it is replacing.
    const yTickVals = useMemo(() => ticksFor(yPrimary), [yPrimary]);
    const ysTickVals = useMemo(() => ticksFor(ySecondary), [ySecondary]);
    const yFade = useFadingSet(yTickVals, yTickVals.join(','));
    const ysFade = useFadingSet(ysTickVals, ysTickVals.join(','));
    const xFade = useFadingSet(xTicks, xTicks.map(t => t.label).join('|'), dragging);

    // Mid-rescale an incoming set can be crushed together. Its rules still
    // read; the numbers wait until there is room to hold them.
    const roomFor = (vals: number[]) =>
        vals.length < 2 || Math.abs(YP(vals[0]) - YP(vals[1])) >= 26 * ui;

    // "Now" position on the primary curve.
    const nowVal = useMemo(() => {
        if (!sim) return null;
        const h = now / HOUR;
        const v = isTransmasc
            ? interpolateConcentration_T(sim, h)
            : primaryIsCPA
                ? interpolateConcentration_CPA(sim, h)
                : (() => { const e = interpolateConcentration_E2(sim, h); return e == null ? null : e * calibrationFn(h) + (calibrationOffsetFn?.(h) ?? 0); })();
        return v != null && Number.isFinite(v) ? v : null;
    }, [sim, now, isTransmasc, primaryIsCPA, calibrationFn, calibrationOffsetFn]);

    // "Now" position on the secondary (CPA) curve.
    const nowValS = useMemo(() => {
        if (!sim || !hasSecondary) return null;
        const v = interpolateConcentration_CPA(sim, now / HOUR);
        return v != null && Number.isFinite(v) ? v : null;
    }, [sim, now, hasSecondary]);

    // Hover lookup — nearest sample to the pointer. The grid is ordered, so this
    // is a binary search: a linear scan over a multi-year series was the other
    // half of the "all" range's tap lag.
    const updateHover = (clientX: number) => {
        if (!plotEl || data.length === 0) return;
        const rect = plotEl.getBoundingClientRect();
        const px = clientX - rect.left;
        if (px < mL || px > mL + plotW) { setHover(null); return; }
        const time = t0 + ((px - mL) / plotW) * (t1 - t0);
        let lo = 0, hi = data.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (data[mid].t < time) lo = mid + 1;
            else hi = mid;
        }
        if (lo > 0 && Math.abs(data[lo - 1].t - time) <= Math.abs(data[lo].t - time)) lo--;
        setHover(lo);
    };

    /** How far the window may still be dragged once it sits at `bw`. */
    const offsetsFor = (bw: [number, number]): [number, number] => {
        const a = fullMin - bw[0];
        const b = fullMax - bw[1];
        return [Math.min(a, b), Math.max(a, b)];
    };
    // Zooming out past the data would only show empty plot, so the full extent is
    // the outer limit and half a day of buckets is the inner one.
    const spanMaxMs = Math.max(7 * DAY, fullMax - fullMin);

    /**
     * Widen or narrow the window while keeping the time under `anchorX` put.
     * `factor` is a per-event ratio rather than a total, so a long pinch does not
     * compound its own error the way scaling from the gesture's first frame would.
     */
    const applyZoom = (factor: number, anchorX: number) => {
        if (plotW <= 0) return;
        const { t0: a, t1: b } = viewRef.current;
        const cur = b - a;
        if (cur <= 0) return;
        const next = Math.min(spanMaxMs, Math.max(ZOOM_MIN_SPAN_MS, cur * factor));
        if (Math.abs(next - cur) < 1) return;
        const f = Math.max(0, Math.min(1, (anchorX - mL) / plotW));
        const anchorT = a + f * cur;
        const bw = windowForSpan(next);
        const [lo, hi] = offsetsFor(bw);
        const off = Math.max(lo, Math.min(hi, anchorT - f * next - bw[0]));
        // Written straight back, so the next pointermove inside the same frame
        // measures against this window and not the one React has not drawn yet.
        viewRef.current = { t0: bw[0] + off, t1: bw[0] + off + next };
        setZoomSpan(next);
        setPanOffset(off);
    };
    // The wheel listener is bound once and cannot see a re-created closure, so the
    // handler reaches the current one through here.
    const applyZoomRef = useRef(applyZoom);
    applyZoomRef.current = applyZoom;

    const onPointerDown = (e: React.PointerEvent) => {
        const rect = plotEl?.getBoundingClientRect();
        pinchRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pinchRef.current.size >= 2) {
            const [p, q] = [...pinchRef.current.values()];
            zoomGestureRef.current = { dist: Math.hypot(p.x - q.x, p.y - q.y) || 1 };
            // A second finger means "resize the window", so whatever the first one
            // was doing stops where it stands: no half-finished pan, no scrub, no
            // readout chasing a finger that is no longer the point of the gesture.
            axisDragRef.current = null;
            yDragRef.current = null;
            dragRef.current = null;
            scrubRef.current = null;
            pressRef.current = null;
            setHover(null);
            // The pinch is a direct-manipulation gesture, so it must not lag behind
            // the fingers: `dragging` is what exempts the window from the easing, and
            // it also mutes the tick fade and the readout, both of which would be
            // churning under a resizing window anyway.
            setDragging(true);
            return;
        }
        // The time-label strip under the plot is the pan surface. There is no
        // slider: dragging the labels is the touch way to move the window, and it
        // is deliberately slow so a finger can settle on a trough.
        if (rect && canPan && e.clientX - rect.left > mL && e.clientY - rect.top >= mT + plotH - 6) {
            axisDragRef.current = { startX: e.clientX, startOffset: panOffset, pointerId: e.pointerId };
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
            setHover(null);
            return;
        }
        // The left gutter is the y-axis control, not a drag surface for the curve.
        if (rect && e.clientX - rect.left <= mL) {
            yDragRef.current = { startY: e.clientY, startScale: yScale, pointerId: e.pointerId };
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
            setHover(null);
            return;
        }
        pressRef.current = { x: e.clientX, y: e.clientY };
        // A finger scrubs the readout; moving the window is the time slider's job
        // below the plot, so a drag on the curve never pans it.
        if (e.pointerType !== 'mouse') {
            scrubRef.current = { startX: e.clientX, startY: e.clientY, active: false };
            return;
        }
        if (!canPan) return;
        dragRef.current = { startX: e.clientX, startY: e.clientY, startOffset: panOffset, moved: false, pointerId: e.pointerId };
    };

    const onPointerMove = (e: React.PointerEvent) => {
        const tracked = pinchRef.current.get(e.pointerId);
        if (tracked) { tracked.x = e.clientX; tracked.y = e.clientY; }
        const zg = zoomGestureRef.current;
        if (zg && pinchRef.current.size >= 2) {
            const [p, q] = [...pinchRef.current.values()];
            const dist = Math.hypot(p.x - q.x, p.y - q.y);
            // Fingers apart narrows the window — that is zooming in, not out.
            const rectLeft = plotEl?.getBoundingClientRect().left ?? 0;
            if (dist > 4 && zg.dist > 0) applyZoomRef.current(zg.dist / dist, (p.x + q.x) / 2 - rectLeft);
            zg.dist = dist;
            return;
        }
        const axis = axisDragRef.current;
        if (axis) {
            const span = baseWindow[1] - baseWindow[0];
            // A full-width drag covers about a third of the window — fine control,
            // not a throw.
            const next = axis.startOffset - ((e.clientX - axis.startX) / Math.max(1, plotW)) * span * 0.35;
            setPanOffset(Math.max(minOffset, Math.min(maxOffset, next)));
            return;
        }
        const yd = yDragRef.current;
        if (yd) {
            // Down widens the window (coarser), up tightens it (finer).
            setYScale(clampYScale(yd.startScale * Math.exp((e.clientY - yd.startY) / 180)));
            return;
        }
        const drag = dragRef.current;
        if (drag) {
            const dx = e.clientX - drag.startX;
            const dy = e.clientY - drag.startY;
            if (!drag.moved) {
                // Decide intent from the first decisive movement: horizontal pans
                // the chart, vertical (or a tap) is left to the page scroller.
                if (Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy)) {
                    drag.moved = true;
                    setDragging(true);
                    setHover(null);
                    // Capture so the pan keeps tracking even if the finger leaves the SVG.
                    try { e.currentTarget.setPointerCapture(drag.pointerId); } catch { /* ignore */ }
                } else if (Math.abs(dy) > 6) {
                    dragRef.current = null; // vertical scroll — bail out of the drag
                    return;
                }
            }
            if (drag.moved && plotW > 0) {
                const span = baseWindow[1] - baseWindow[0];
                const next = drag.startOffset - (dx / plotW) * span; // drag right → see earlier time
                setPanOffset(Math.max(minOffset, Math.min(maxOffset, next)));
            }
            return;
        }
        const scrub = scrubRef.current;
        if (scrub) {
            const dx = e.clientX - scrub.startX;
            const dy = e.clientY - scrub.startY;
            if (!scrub.active) {
                // A mostly-vertical gesture belongs to the page scroller, not the
                // readout; a mostly-horizontal one locks into scrubbing.
                if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) { scrubRef.current = null; return; }
                if (Math.abs(dx) < 4) return;
                scrub.active = true;
            }
            updateHover(e.clientX);
            return;
        }
        updateHover(e.clientX);
    };

    const endDrag = (e?: React.PointerEvent) => {
        const drag = dragRef.current;
        const yd = yDragRef.current;
        const axis = axisDragRef.current;
        const pointerId = drag?.pointerId ?? yd?.pointerId ?? axis?.pointerId;
        if (pointerId != null && e) { try { e.currentTarget.releasePointerCapture(pointerId); } catch { /* ignore */ } }
        dragRef.current = null;
        yDragRef.current = null;
        axisDragRef.current = null;
        scrubRef.current = null;
        if (e) pinchRef.current.delete(e.pointerId);
        // Drop below two fingers and the pinch is over; the finger still down goes
        // back to being a single pointer rather than starting a new pinch.
        if (pinchRef.current.size < 2) zoomGestureRef.current = null;
        if (dragging) setDragging(false);
    };

    const onPointerLeave = (e: React.PointerEvent) => {
        endDrag(e);
        scrubRef.current = null;
        // Only a mouse leaving means "done looking". A finger fires leave when it
        // lifts, and clearing on that was what kept a tapped readout from ever
        // staying on screen.
        if (e.pointerType === 'mouse') setHover(null);
    };

    /**
     * A finger has no hover, so a touch screen could only look at the chart: a
     * press either turned into a pan or produced no pointermove at all, and the
     * leave on lift cleared whatever was left. A press now scrubs the readout as
     * it moves, and a plain tap puts it where it landed; both stay until the next
     * press outside the plot. Moving the window is the time slider's job. A tap on
     * a dose marker still only opens that dose.
     */
    const onPointerUp = (e: React.PointerEvent) => {
        const press = pressRef.current;
        const panned = !!dragRef.current?.moved;
        const scrubbed = !!scrubRef.current?.active;
        endDrag(e);
        pressRef.current = null;
        scrubRef.current = null;
        if (e.pointerType === 'mouse' || !press || panned) return;
        if (scrubbed) return; // the last scrub position is already the readout
        if (Math.abs(e.clientX - press.x) > 10 || Math.abs(e.clientY - press.y) > 10) return;
        if ((e.target as Element).closest?.('[data-dose-marker]')) { setHover(null); return; }
        updateHover(e.clientX);
    };

    // Dismiss a tapped readout on the next press anywhere outside the plot.
    // Capture phase, so a press on the plot itself is seen here first and left
    // alone for the tap above to move the readout.
    const hovering = hover != null;
    useEffect(() => {
        if (!hovering || !plotEl) return;
        const dismiss = (e: PointerEvent) => {
            if (!plotEl.contains(e.target as Node)) setHover(null);
        };
        window.addEventListener('pointerdown', dismiss, true);
        return () => window.removeEventListener('pointerdown', dismiss, true);
    }, [hovering, plotEl]);

    // The wheel over the left gutter adjusts the same display scale the drag
    // does. A native non-passive listener is required: React's synthetic wheel
    // handler cannot preventDefault, so the page would scroll while the axis zooms.
    useEffect(() => {
        if (!plotEl) return;
        const onWheel = (ev: WheelEvent) => {
            const rect = plotEl.getBoundingClientRect();
            const x = ev.clientX - rect.left;
            const y = ev.clientY - rect.top;
            const overPlot = y >= mT && y <= mT + plotH && x >= 0 && x <= mL + plotW;
            // Ctrl/Cmd+wheel resizes the window wherever the plot is, anchored on the
            // pointer. A plain wheel keeps doing what it always did — the gutter's
            // y-axis scale — so neither gesture steals the other's habit.
            if (ev.ctrlKey || ev.metaKey) {
                if (!overPlot) return;
                ev.preventDefault();
                applyZoomRef.current(ev.deltaY > 0 ? 1 / 1.1 : 1.1, x);
                return;
            }
            if (x > mL || y < mT || y > mT + plotH) return;
            ev.preventDefault();
            setYScale(s => clampYScale(s * (ev.deltaY > 0 ? 1.08 : 1 / 1.08)));
        };
        plotEl.addEventListener('wheel', onWheel, { passive: false });
        return () => plotEl.removeEventListener('wheel', onWheel);
    }, [plotEl, mL, mT, plotH, plotW]);

    const hoverPt = hover != null ? data[hover] : null;
    // In candle view the unit of reading is the candle, not the sample: the
    // crosshair and the tooltip both report the bucket the pointer is over — its
    // open, high, low and close — rather than an interpolated point, which is
    // the "show the whole candle, not the middle value" the reader asked for.
    const hoverCandle = isCandle && hoverPt != null
        ? candles.find(cd => hoverPt.t >= cd.t0 && hoverPt.t < cd.t1) ?? null
        : null;
    const showHover = !dragging && hoverPt != null && hoverPt.t >= t0 && hoverPt.t <= t1 && plotW > 0;
    const showCandleHover = isCandle && hoverCandle != null && hoverCandle.t0 + candleIntervalH * HOUR >= t0 && hoverCandle.t0 <= t1;
    const calFactor = calibrationFn(now / HOUR);

    const rangeOpts: { key: RangeKey; label: string }[] = [
        { key: '3d', label: t('chart.range_3d') },
        { key: '30d', label: t('chart.range_30d') },
        { key: 'all', label: t('chart.range_all') },
    ];

    // The header chip's name for the interval actually drawn: 4小时K (the 3-day
    // default), 日K, or 周K (and whole multiples of a week once weekly runs out).
    const kIntervalLabel = !isCandle ? '' : candleIntervalH < 24
        ? t('chart.k.hour4')
        : candleIntervalH === 24
            ? t('chart.k.day')
            : candleIntervalH % 168 === 0
                ? (candleIntervalH === 168 ? t('chart.k.week') : t('chart.k.weeks').replace('{n}', String(candleIntervalH / 168)))
                : t('chart.k.days').replace('{n}', String(candleIntervalH / 24));

    if (!sim || sim.timeH.length === 0) {
        return (
            <div className="h-72 md:h-96 flex flex-col items-center justify-center text-[var(--color-m3-on-surface-variant)] ">
                <Icon icon={Activity} className="w-10 h-10 mb-3 opacity-25" strokeWidth={1.25} />
                <p className="text-sm">{t('timeline.empty')}</p>
            </div>
        );
    }

    return (
        <div className="w-full">
            {/* M3E header: the subject and its key on the left, the window as a
                connected button group on the right. The curve-style switch lives in
                设置 → 外观, so it is not repeated here. */}
            <div className="flex items-start justify-between gap-3 mb-3">
                <div className="min-w-0">
                    <h2 className="text-m3-title-small text-[var(--color-m3-on-surface)]" style={{ fontWeight: 800 }}>
                        {title ?? t('chart.title')}
                    </h2>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1.5 m3-text-2xs text-[var(--color-m3-on-surface-variant)]">
                        <span className="flex items-center gap-1.5">
                            {isCandle ? (
                                <>
                                    <span className="w-[3px] h-3 rounded-sm" style={{ background: c.up }} />
                                    <span className="w-[3px] h-3 rounded-sm" style={{ background: c.down }} />
                                </>
                            ) : (
                                <span className="w-3.5 h-[3px] rounded-full" style={{ background: c.primary }} />
                            )}
                            {primaryMeta.label}
                        </span>
                        {hasSecondary && (
                            <span className="flex items-center gap-1.5">
                                <span className="w-3.5 h-[2px] rounded-full" style={{ background: c.second }} />
                                {t('label.cpa_chart')}
                            </span>
                        )}
                        {isCandle && <span className="tabular-nums opacity-70">{kIntervalLabel}</span>}
                        {(Math.abs(calFactor - 1) > 0.001 || hasRouteCalibration) && (
                            onCalFactorClick ? (
                                <button
                                    type="button"
                                    className="chip tap"
                                    onClick={onCalFactorClick}
                                    aria-label={t('cal.current')}
                                    style={{
                                        background: 'var(--pric)',
                                        color: 'var(--onpric)',
                                        borderRadius: 999,
                                        padding: '3px 7px 3px 9px',
                                        gap: 3,
                                        border: 0,
                                        cursor: 'pointer',
                                        font: 'inherit',
                                        fontWeight: 700,
                                        fontVariantNumeric: 'tabular-nums',
                                    }}
                                >
                                    <span>×{calFactor.toFixed(2)}</span>
                                    <Icon icon={ChevronDown} size={12} className="opacity-75" />
                                </button>
                            ) : (
                                <span
                                    className="chip"
                                    style={{
                                        background: 'var(--pric)',
                                        color: 'var(--onpric)',
                                        borderRadius: 999,
                                        padding: '3px 9px',
                                        fontVariantNumeric: 'tabular-nums',
                                    }}
                                >
                                    ×{calFactor.toFixed(2)}
                                </span>
                            )
                        )}
                    </div>
                </div>
                <ConnectedButtonGroup
                    options={rangeOpts.map(o => ({ value: o.key, label: o.label }))}
                    value={range}
                    onChange={selectRange}
                    label={t('chart.title')}
                    size="sm"
                />
            </div>

            {/* Plot */}
            <div ref={setPlotEl} className={`hrt-chart-plot relative -mx-3 md:-mx-4 select-none touch-pan-y ${tall ? 'h-[15rem] md:h-[18rem]' : 'h-64 md:h-72'}`}>


                {width > 0 && (
                    <svg
                        width={width}
                        height={height}
                        className="block"
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerCancel={endDrag}
                        onPointerLeave={onPointerLeave}
                        onDoubleClick={(e) => {
                            const rect = plotEl?.getBoundingClientRect();
                            if (rect && e.clientX - rect.left <= mL) setYScale(1);
                        }}
                        style={{ touchAction: 'pan-y', cursor: canPan ? (dragging ? 'grabbing' : 'grab') : 'default' }}
                    >
                        <defs>
                            <clipPath id={`sweep-${clipId}`}>
                                <rect className="chart-sweep" x={mL} y={0} width={plotW} height={height} />
                            </clipPath>
                            <clipPath id={`clip-${clipId}`}>
                                <rect x={mL} y={mT - 4} width={plotW} height={plotH + 8} />
                            </clipPath>
                        </defs>

                        {/* Target reference band — quiet wash marking the typical range */}
                        {primaryTarget && (() => {
                            const yHi = Math.max(mT, Math.min(mT + plotH, YP(primaryTarget.high)));
                            const yLo = Math.max(mT, Math.min(mT + plotH, YP(primaryTarget.low)));
                            if (yLo - yHi < 0.5) return null; // band entirely off-screen
                            const rawLo = YP(primaryTarget.low);
                            const rawHi = YP(primaryTarget.high);
                            const inView = (y: number) => y >= mT - 0.5 && y <= mT + plotH + 0.5;
                            return (
                                <g className="chart-appear" style={{ animationDelay: '120ms' }}>
                                    <rect x={mL} y={yHi} width={plotW} height={yLo - yHi} fill={c.primary} opacity={0.06} />
                                    {inView(rawLo) && <line x1={mL} y1={yLo} x2={mL + plotW} y2={yLo} stroke={c.faint} strokeWidth={1} strokeDasharray="2 4" opacity={0.6} />}
                                    {inView(rawHi) && <line x1={mL} y1={yHi} x2={mL + plotW} y2={yHi} stroke={c.faint} strokeWidth={1} strokeDasharray="2 4" opacity={0.6} />}
                                    <text x={mL + 4 * ui} y={Math.min(mT + plotH - 3 * ui, yHi + 11 * ui)} fontSize={9 * ui} fill={c.axis} opacity={0.75}>{t('chart.target')}</text>
                                </g>
                            );
                        })()}

                        {/* Horizontal grid + primary axis labels. The outgoing
                            set is kept alongside the incoming one and both are
                            positioned on the eased domain, so a rescale slides
                            and dissolves rather than jumping. */}
                        {([['out', yFade.prev, 1 - yFade.u], ['in', yFade.next, yFade.u]] as const).map(([tag, set, o]) =>
                            o <= 0.002 ? null : (
                                <g key={`yg-${tag}`} opacity={o}>
                                    {set.map((v, i) => {
                                        const y = YP(v);
                                        if (y < mT - 0.5 || y > mT + plotH + 0.5) return null;
                                        return (
                                            <g key={`yp-${i}`}
                                               className={tag === 'in' ? 'chart-appear' : undefined}
                                               style={tag === 'in' ? { animationDelay: `${i * 45}ms` } : undefined}>
                                                <line x1={mL} y1={y} x2={mL + plotW} y2={y} stroke={c.grid} strokeWidth={1} />
                                                {roomFor(set) && (
                                                    <text x={mL - 8 * ui} y={y + 3 * ui} textAnchor="end" fontSize={axisFont} fill={c.axis}>{fmtAxis(v)}</text>
                                                )}
                                            </g>
                                        );
                                    })}
                                </g>
                            )
                        )}

                        {/* Secondary (CPA) axis labels */}
                        {hasSecondary && ([['out', ysFade.prev, 1 - ysFade.u], ['in', ysFade.next, ysFade.u]] as const).map(([tag, set, o]) =>
                            o <= 0.002 ? null : (
                                <g key={`ysg-${tag}`} opacity={o}>
                                    {set.map((v, i) => {
                                        const y = YS(v);
                                        if (y < mT - 0.5 || y > mT + plotH + 0.5) return null;
                                        return (
                                            <text key={`ys-${i}`}
                                                  className={tag === 'in' ? 'chart-appear' : undefined}
                                                  style={tag === 'in' ? { animationDelay: `${i * 45}ms` } : undefined}
                                                  x={mL + plotW + 8 * ui} y={y + 3 * ui} textAnchor="start"
                                                  fontSize={axisFont} fill={c.faint}>{fmtAxis(v)}</text>
                                        );
                                    })}
                                </g>
                            )
                        )}

                        {/* X axis labels, on the same treatment */}
                        {([['out', xFade.prev, 1 - xFade.u], ['in', xFade.next, xFade.u]] as const).map(([tag, set, o]) =>
                            o <= 0.002 ? null : (
                                <g key={`xg-${tag}`} opacity={o}>
                                    {set.map((tk, i) => {
                                        const x = X(tk.time);
                                        if (x < mL - 40 || x > mL + plotW + 40) return null;
                                        return (
                                            <text key={`x-${i}`}
                                                  className={tag === 'in' ? 'chart-appear' : undefined}
                                                  style={tag === 'in' ? { animationDelay: sweepDelay(x) } : undefined}
                                                  x={x} y={mT + plotH + 16 * ui} textAnchor="middle"
                                                  fontSize={axisFont} fill={c.axis}>{tk.label}</text>
                                        );
                                    })}
                                </g>
                            )
                        )}

                        <g clipPath={`url(#clip-${clipId})`}>
                        <g clipPath={`url(#sweep-${clipId})`}>
                            {/* Primary series — the line, or OHLC candles when the
                                personalization setting asks for K线. Candles replace
                                the path entirely: drawing both would put the same
                                series on screen twice. */}
                            {isCandle ? (
                                <g strokeWidth={1}>
                                    {candles.map(cd => {
                                        const cx = X((cd.t0 + cd.t1) / 2);
                                        const yHigh = YP(cd.high);
                                        const yLow = YP(cd.low);
                                        const yTop = Math.min(YP(cd.open), YP(cd.close));
                                        const yBottom = Math.max(YP(cd.open), YP(cd.close));
                                        const up = cd.close >= cd.open;
                                        const col = up ? c.up : c.down;
                                        return (
                                            // 红跌绿涨: a day that ended higher than it
                                            // started draws green (solid body), lower
                                            // draws red (hollow) — the same convention
                                            // the reader set for this view.
                                            <g key={cd.t0} stroke={col} fill={up ? col : 'none'}>
                                                {/* Wick in two segments, so a hollow body has
                                                    nothing showing through it. */}
                                                {yTop > yHigh && <line x1={cx} y1={yHigh} x2={cx} y2={yTop} />}
                                                {yLow > yBottom && <line x1={cx} y1={yBottom} x2={cx} y2={yLow} />}
                                                <rect
                                                    x={cx - candleW / 2}
                                                    y={yTop}
                                                    width={candleW}
                                                    height={Math.max(1, yBottom - yTop)}
                                                />
                                            </g>
                                        );
                                    })}
                                </g>
                            ) : (
                                // "All" compresses years into one width — a thinner
                                // line keeps the peaks from fusing into a band. The
                                // dashed tail is the forward projection.
                                <>
                                    <path d={linePaths.p.solid} fill="none" stroke={c.primary} strokeWidth={range === 'all' ? 2.4 : 3} strokeLinejoin="round" strokeLinecap="round" />
                                    {linePaths.p.dashed && (
                                        <path d={linePaths.p.dashed} fill="none" stroke={c.primary} strokeWidth={range === 'all' ? 2.4 : 3} strokeLinejoin="round" strokeLinecap="round" strokeDasharray="6 5" />
                                    )}
                                </>
                            )}

                            {/* Secondary curve (CPA) — kept quiet so E2 stays the focus */}
                            {hasSecondary && (
                                <>
                                    <path d={linePaths.s.solid} fill="none" stroke={c.second} strokeWidth={2.4} strokeLinejoin="round" strokeLinecap="round" />
                                    {linePaths.s.dashed && (
                                        <path d={linePaths.s.dashed} fill="none" stroke={c.second} strokeWidth={2.4} strokeLinejoin="round" strokeLinecap="round" strokeDasharray="5 4" />
                                    )}
                                </>
                            )}
                        </g>

                            {/* "Now" line + dot. The dot is line-view only: in
                                candle view the vertical line alone marks "now",
                                and a circle on a candle reads as a selected point. */}
                            {now >= t0 && now <= t1 && (
                                <line className="chart-appear" style={{ animationDelay: sweepDelay(X(now)) }} x1={X(now)} y1={mT} x2={X(now)} y2={mT + plotH} stroke={c.primary} strokeWidth={1} strokeDasharray="3 4" opacity={0.5} />
                            )}
                            {!isCandle && nowValS != null && now >= t0 && now <= t1 && (
                                <circle className="chart-mark" style={{ animationDelay: sweepDelay(X(now)) }} cx={X(now)} cy={YS(nowValS)} r={4} fill={c.second} stroke={c.dot} strokeWidth={2} />
                            )}
                            {!isCandle && nowVal != null && now >= t0 && now <= t1 && (
                                <circle className="chart-mark" style={{ animationDelay: sweepDelay(X(now)) }} cx={X(now)} cy={YP(nowVal)} r={4} fill={c.primary} stroke={c.dot} strokeWidth={2} />
                            )}

                            {/* Dose markers (clickable). Candle mode leaves them out:
                                a dot per dose against daily candles reads as noise, and
                                the candle itself already tells that day's story — the
                                timeline keeps the tap-to-edit affordance. */}
                            {!isCandle && markers.map((m, i) => {
                                const cx = X(m.t);
                                const cy = m.axis === 'p' ? YP(m.v) : YS(m.v);
                                const col = m.axis === 's' ? c.second : c.primary;
                                return (
                                    <g
                                        key={`m-${i}`}
                                        data-dose-marker=""
                                        className={`chart-mark${onPointClick ? ' cursor-pointer' : ''}`}
                                        style={{ animationDelay: sweepDelay(cx) }}
                                        onClick={() => onPointClick?.(m.event)}
                                    >
                                        <circle cx={cx} cy={cy} r={9} fill="transparent" />
                                        <circle cx={cx} cy={cy} r={3} fill={c.dot} stroke={col} strokeWidth={1.5} />
                                    </g>
                                );
                            })}

                            {/* Lab results (measured) — hollow diamonds. Candle mode
                                leaves them out with the dose dots: the reader asked
                                for candles alone on this view. */}
                            {!isCandle && labPoints.map((l, i) => {
                                const cx = X(l.t);
                                const cy = YP(l.v);
                                return (
                                    <g key={`l-${i}`} className="chart-mark" style={{ animationDelay: sweepDelay(cx) }}>
                                        <rect
                                            x={cx - 4} y={cy - 4} width={8} height={8}
                                            transform={`rotate(45 ${cx} ${cy})`}
                                            fill={c.dot} stroke={c.lab} strokeWidth={1.75}
                                        />
                                    </g>
                                );
                            })}

                            {/* Hover crosshair. In candle view it snaps to the bucket:
                                a dashed cross — vertical at the candle's centre, horizontal
                                at its close — with no dot, the marker the reader set for
                                this view. Line view keeps its solid line and dot. */}
                            {isCandle ? (
                                showCandleHover && (() => {
                                    const cx = X((hoverCandle!.t0 + hoverCandle!.t1) / 2);
                                    const cy = YP(hoverCandle!.close);
                                    return (
                                        <>
                                            <line x1={cx} y1={mT} x2={cx} y2={mT + plotH} stroke={c.faint} strokeWidth={1} strokeDasharray="3 4" />
                                            <line x1={mL} y1={cy} x2={mL + plotW} y2={cy} stroke={c.faint} strokeWidth={1} strokeDasharray="3 4" />
                                        </>
                                    );
                                })()
                            ) : (
                                showHover && (
                                    <>
                                        <line x1={X(hoverPt!.t)} y1={mT} x2={X(hoverPt!.t)} y2={mT + plotH} stroke={c.faint} strokeWidth={1} />
                                        <circle cx={X(hoverPt!.t)} cy={YP(hoverPt!.p)} r={4} fill={c.primary} stroke={c.dot} strokeWidth={2} />
                                        {hasSecondary && hoverPt!.s != null && (
                                            <circle cx={X(hoverPt!.t)} cy={YS(hoverPt!.s)} r={3} fill={c.second} stroke={c.dot} strokeWidth={1.5} />
                                        )}
                                    </>
                                )
                            )}
                        </g>
                        {/* Last, so it sits above the tick labels it shares the
                            gutter with: the whole strip is the axis control. */}
                        <rect
                            x={0} y={mT} width={mL} height={plotH}
                            fill="transparent"
                            style={{ cursor: 'ns-resize', pointerEvents: 'all', touchAction: 'none' }}
                        />
                    </svg>
                )}

                {/* Hover tooltip. Line view reports the sample under the pointer;
                    candle view reports the whole bucket (开/高/低/收) and which way
                    it moved. */}
                {(isCandle ? showCandleHover : showHover) && (() => {
                    const cx = isCandle ? X((hoverCandle!.t0 + hoverCandle!.t1) / 2) : X(hoverPt!.t);
                    const top = isCandle ? YP(hoverCandle!.high) : YP(hoverPt!.p);
                    const dec = primaryMeta.decimals;
                    return (
                        <div
                            className="absolute z-20 pointer-events-none px-2.5 py-1.5 rounded-md bg-[var(--color-m3-surface-bright)]  border border-[var(--color-m3-outline-variant)] "
                            style={{
                                left: Math.min(Math.max(cx, mL + 4), mL + plotW - 4),
                                top: Math.max(top - 12, 8),
                                transform: `translate(${cx > mL + plotW * 0.6 ? '-100%' : '0'}, -100%)`,
                            }}
                        >
                            <div className="m3-text-note mb-0.5 whitespace-nowrap">
                                {isCandle
                                    // A 4-hour bucket is a time, not a day: give its span.
                                    ? (candleIntervalH < 24
                                        ? `${formatDate(new Date(hoverCandle!.t0), lang, timeZone)} ${formatTime(new Date(hoverCandle!.t0), timeZone)}–${formatTime(new Date(hoverCandle!.t1), timeZone)}`
                                        : formatDate(new Date(hoverCandle!.t0), lang, timeZone))
                                    : `${formatDate(new Date(hoverPt!.t), lang, timeZone)} · ${formatTime(new Date(hoverPt!.t), timeZone)}`}
                            </div>
                            {isCandle ? (
                                <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 m3-text-note tabular-nums">
                                    <span className="opacity-70">{t('chart.k.open')}</span>
                                    <span className="text-end">{hoverCandle!.open.toFixed(dec)}</span>
                                    <span className="opacity-70">{t('chart.k.high')}</span>
                                    <span className="text-end">{hoverCandle!.high.toFixed(dec)}</span>
                                    <span className="opacity-70">{t('chart.k.low')}</span>
                                    <span className="text-end">{hoverCandle!.low.toFixed(dec)}</span>
                                    <span className="opacity-70">{t('chart.k.close')}</span>
                                    <span className="text-end font-medium" style={{ color: hoverCandle!.close >= hoverCandle!.open ? c.up : c.down }}>
                                        {hoverCandle!.close.toFixed(dec)}
                                    </span>
                                </div>
                            ) : (
                                <>
                                    <div className="flex items-baseline gap-1 whitespace-nowrap">
                                        <span className="text-sm font-medium tabular-nums" style={{ color: c.primary }}>
                                            {hoverPt!.p.toFixed(dec)}
                                        </span>
                                        <span className="m3-text-note">{primaryMeta.unit}</span>
                                    </div>
                                    {hasSecondary && hoverPt!.s != null && (
                                        <div className="flex items-baseline gap-1 whitespace-nowrap">
                                            <span className="text-xs font-medium tabular-nums" style={{ color: c.second }}>
                                                {hoverPt!.s.toFixed(2)}
                                            </span>
                                            <span className="m3-text-note">ng/ml</span>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    );
                })()}
            </div>

            {/* No slider and no extra controls: the time axis is the pan surface,
                and it is part of the plot. */}
        </div>
    );
};

export default ResultChart;
