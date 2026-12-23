import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
    CANVAS,
    INTERIOR,
    glassRects,
    liquidBodyRect,
    liquidFillOffset,
    type VialMode,
    type VialRect,
} from '../utils/vialLevel';

const TARGET_FILL = 0.98;
const FILL_MS = 400;
/** Start cross-fading at 80% so the dissolve overlaps the tail of the fill. */
const EXIT_START_PROGRESS = 0.80;
const EXIT_MS = 200;
const VIAL_WIDTH_PX = 90;
const VIAL_HEIGHT_PX = 210;

const FILL: Record<VialRect['role'], string> = {
    liquid: 'var(--color-m3-vial-liquid)',
    surface: 'var(--color-m3-vial-liquid-surface)',
    glass: 'var(--color-m3-outline)',
    sheen: 'var(--color-m3-vial-sheen)',
    spec: 'var(--color-m3-vial-spec)',
};

interface SplashScreenProps {
    mode?: VialMode;
    /** Fired when the splash starts fading out so the screen underneath can animate simultaneously. */
    onReveal?: () => void;
    /** Fired after the fade-out finishes so the overlay can unmount. */
    onDone: () => void;
}

/**
 * Fallback WebView launch screen: matches the native splash geometry (90×210 px)
 * and fills linearly over 550ms when the native `HrtSplashOverlay` is absent.
 */
const SplashScreen: React.FC<SplashScreenProps> = ({ onReveal, onDone }) => {
    const clipId = `splash-vial-${useId().replace(/:/g, '')}`;
    const [fraction, setFraction] = useState(0);
    const [leaving, setLeaving] = useState(false);

    // Keep callback refs so parent re-renders never cancel the hold/exit timers.
    const onRevealRef = useRef(onReveal);
    onRevealRef.current = onReveal;
    const onDoneRef = useRef(onDone);
    onDoneRef.current = onDone;

    // Drop the static HTML pre-boot vial only once this live overlay has mounted above it.
    useLayoutEffect(() => {
        document.getElementById('boot-splash')?.remove();
    }, []);

    useEffect(() => {
        const reduced = typeof window !== 'undefined'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            setFraction(TARGET_FILL);
            onRevealRef.current?.();
            onDoneRef.current();
            return;
        }

        const started = performance.now();
        let raf = 0;
        let exitTriggered = false;
        const tick = (now: number) => {
            const t = Math.min(1, (now - started) / FILL_MS);
            const eased = (Math.cos((t + 1) * Math.PI) / 2) + 0.5;
            setFraction(TARGET_FILL * eased);
            if (!exitTriggered && TARGET_FILL * eased >= EXIT_START_PROGRESS) {
                exitTriggered = true;
                setLeaving(true);
                onRevealRef.current?.();
            }
            if (t < 1) {
                raf = requestAnimationFrame(tick);
            }
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, []);

    useEffect(() => {
        if (!leaving) return;
        const exitTimer = window.setTimeout(() => onDoneRef.current(), EXIT_MS);
        return () => window.clearTimeout(exitTimer);
    }, [leaving]);

    const body = liquidBodyRect();
    const offset = liquidFillOffset(fraction);

    return (
        <div
            className="fixed inset-0 z-[100] flex items-center justify-center"
            style={{
                backgroundColor: 'var(--bg, var(--color-m3-surface))',
                opacity: leaving ? 0 : 1,
                transform: leaving ? 'scale(1.03)' : 'scale(1)',
                pointerEvents: leaving ? 'none' : 'auto',
                transition: `opacity ${EXIT_MS}ms cubic-bezier(0.2, 0, 0, 1), transform ${EXIT_MS}ms cubic-bezier(0.2, 0, 0, 1)`,
                willChange: 'opacity, transform',
            }}
        >
            <svg
                viewBox={`0 0 ${CANVAS.W} ${CANVAS.H}`}
                width={VIAL_WIDTH_PX}
                height={VIAL_HEIGHT_PX}
                shapeRendering="crispEdges"
                role="img"
                aria-hidden="true"
                className="block"
            >
                <defs>
                    <clipPath id={clipId}>
                        {INTERIOR.map(([x, w], i) => (
                            <rect
                                key={i}
                                x={x + CANVAS.TUBE_X}
                                y={i + 1 + CANVAS.RIM_Y}
                                width={w}
                                height={1}
                            />
                        ))}
                    </clipPath>
                </defs>
                <g clipPath={`url(#${clipId})`}>
                    <g style={{ transform: `translateY(${offset}px)` }}>
                        <rect x={body.x} y={body.y} width={body.w} height={body.h} fill={FILL.liquid} />
                        <rect x={body.x} y={body.y} width={body.w} height={1} fill={FILL.surface} />
                    </g>
                </g>
                {glassRects().map((r) => (
                    <rect key={r.key} x={r.x} y={r.y} width={r.w} height={r.h} fill={FILL.glass} />
                ))}
                <rect x={CANVAS.TUBE_X + 2} y={CANVAS.RIM_Y + 2} width={1} height={5} fill={FILL.spec} />
                <rect x={CANVAS.TUBE_X + 2} y={CANVAS.RIM_Y + 11} width={1} height={9} fill={FILL.sheen} opacity={0.55} />
                <rect x={CANVAS.TUBE_X + 2} y={CANVAS.RIM_Y + 23} width={1} height={3} fill={FILL.sheen} opacity={0.35} />
                <rect x={CANVAS.TUBE_X} y={CANVAS.RIM_Y} width={4} height={1} fill={FILL.spec} opacity={0.6} />
            </svg>
        </div>
    );
};

export default SplashScreen;
