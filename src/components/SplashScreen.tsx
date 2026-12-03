import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import BloodVial from './BloodVial';
import { vialLevelForFill, type VialMode } from '../utils/vialLevel';

const TARGET_FILL = 0.98;
const HOLD_MS = 350;
const EXIT_MS = 450;

interface SplashScreenProps {
    mode: VialMode;
    /** Fired when the splash starts fading out so the screen underneath can animate simultaneously. */
    onReveal?: () => void;
    /** Fired after the fade-out finishes so the overlay can unmount. */
    onDone: () => void;
}

/**
 * Short Android launch screen: the same illustrative vial used by onboarding.
 *
 * Replaces `#boot-splash` seamlessly on mount (same surface colour and vial geometry)
 * and fades out over the live app underneath so there is neither a cold-start flash
 * nor a hard cut at handover.
 */
const SplashScreen: React.FC<SplashScreenProps> = ({ mode, onReveal, onDone }) => {
    const level = vialLevelForFill(TARGET_FILL, mode);
    const [fillDone, setFillDone] = useState(false);
    const [leaving, setLeaving] = useState(false);
    const handleFillDone = React.useCallback(() => setFillDone(true), []);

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
        if (!fillDone) return;
        const reduced = typeof window !== 'undefined'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            onRevealRef.current?.();
            onDoneRef.current();
            return;
        }
        const holdTimer = window.setTimeout(() => {
            setLeaving(true);
            onRevealRef.current?.();
        }, HOLD_MS);
        return () => window.clearTimeout(holdTimer);
    }, [fillDone]);

    useEffect(() => {
        if (!leaving) return;
        const exitTimer = window.setTimeout(() => onDoneRef.current(), EXIT_MS);
        return () => window.clearTimeout(exitTimer);
    }, [leaving]);

    return (
        <div
            className="fixed inset-0 z-[100] flex items-center justify-center"
            style={{
                backgroundColor: 'var(--bg, var(--color-m3-surface))',
                opacity: leaving ? 0 : 1,
                transform: leaving ? 'scale(1.02)' : 'scale(1)',
                pointerEvents: leaving ? 'none' : 'auto',
                transition: `opacity ${EXIT_MS}ms cubic-bezier(0.2, 0, 0, 1), transform ${EXIT_MS}ms cubic-bezier(0.2, 0, 0, 1)`,
                willChange: 'opacity, transform',
            }}
        >
            <BloodVial level={level} mode={mode} size={140} onFillDone={handleFillDone} />
        </div>
    );
};

export default SplashScreen;
