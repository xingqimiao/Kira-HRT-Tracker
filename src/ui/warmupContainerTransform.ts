import { LOCALE_MAP } from '../utils/helpers';
import type { Lang } from '../i18n/types';

let warmed = false;

const WARMUP_ICON_IDS = [
    'tongue', 'gel', 'syr', 'pill', 'patch', 'peel', 'pellet', 'nasal',
    'bolt', 'clock', 'x', 'chev', 'mark',
];

/**
 * Warm up the Android WebView / Chromium GPU `clip-path` compositor shader,
 * Skia glyph/SVG atlas for the dose hero & route grid, and V8's `Intl`
 * date/time formatter during idle time after first paint.
 *
 * Without this, the very first tap on "+ 新增用药记录" or "+ 添加用药方案" pays
 * cold shader compilation + atlas rasterization on the opening animation frame
 * while every subsequent open is smooth. The probe stays at `opacity: 0.001`
 * behind the app (`z-index: -1`, `pointer-events: none`) for ~120ms and then
 * removes itself completely.
 */
export function scheduleContainerTransformWarmup(lang: Lang): () => void {
    if (warmed || typeof window === 'undefined' || typeof document === 'undefined') {
        return () => {};
    }
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        warmed = true;
        return () => {};
    }

    let cancelled = false;
    let cleanupTimer: number | undefined;
    let raf1: number | undefined;
    let raf2: number | undefined;
    let probe: HTMLDivElement | null = null;

    const cleanup = () => {
        if (raf1 !== undefined) cancelAnimationFrame(raf1);
        if (raf2 !== undefined) cancelAnimationFrame(raf2);
        if (cleanupTimer !== undefined) window.clearTimeout(cleanupTimer);
        if (probe && probe.isConnected) probe.remove();
        probe = null;
    };

    const run = () => {
        if (cancelled || warmed || !document.body) return;
        warmed = true;

        // 1. Prime V8 ICU DateTimeFormat cache used by DoseForm & MedPlanSettings.
        try {
            const locale = LOCALE_MAP[lang] || 'en-US';
            const now = new Date();
            now.toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' });
            now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
        } catch {
            // Non-fatal: older runtimes without full ICU data.
        }

        // 2. Mount a 1-shot off-layer probe to compile the rounded-rect clip-path
        //    shader and upload DoseForm's large digit glyphs & route SVG icons to Skia.
        const el = document.createElement('div');
        probe = el;
        el.setAttribute('aria-hidden', 'true');
        el.style.cssText = [
            'position:fixed',
            'inset:0',
            'z-index:-1',
            'pointer-events:none',
            'contain:layout style paint',
            'opacity:0.001',
            'background:var(--bg)',
            'color:var(--on)',
            'clip-path:inset(40% 40% 40% 40% round 22px)',
            'transform:translate3d(0,0,0)',
            'will-change:clip-path,transform',
            'transition:clip-path 32ms cubic-bezier(.05,.7,.1,1)',
        ].join(';');

        const digits = document.createElement('span');
        digits.style.cssText = 'font-size:44px;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:-1px';
        digits.textContent = '0123456789.mgµ/d';
        el.appendChild(digits);

        const svgNS = 'http://www.w3.org/2000/svg';
        for (const id of WARMUP_ICON_IDS) {
            const svg = document.createElementNS(svgNS, 'svg');
            svg.setAttribute('width', '20');
            svg.setAttribute('height', '20');
            svg.setAttribute('viewBox', '0 0 24 24');
            const use = document.createElementNS(svgNS, 'use');
            use.setAttribute('href', `#i-${id}`);
            svg.appendChild(use);
            el.appendChild(svg);
        }

        document.body.appendChild(el);
        raf1 = requestAnimationFrame(() => {
            if (cancelled || !probe) return;
            raf2 = requestAnimationFrame(() => {
                if (cancelled || !probe) return;
                probe.style.clipPath = 'inset(0px 0px 0px 0px round 0px)';
                cleanupTimer = window.setTimeout(cleanup, 120);
            });
        });
    };

    const ric = (window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
    }).requestIdleCallback;
    const cic = (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;

    let idleHandle: number | undefined;
    let fallbackTimer: number | undefined;
    if (typeof ric === 'function') {
        idleHandle = ric(run, { timeout: 2200 });
    } else {
        fallbackTimer = window.setTimeout(run, 900);
    }

    return () => {
        cancelled = true;
        if (idleHandle !== undefined && typeof cic === 'function') cic(idleHandle);
        if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
        cleanup();
    };
}
