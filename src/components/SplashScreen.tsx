import React, { useEffect, useState } from 'react';
import BloodVial from './BloodVial';
import { vialLevelForFill, type VialMode } from '../utils/vialLevel';

const TARGET_FILL = 0.98;
/**
 * How long the full tube is held before the splash leaves.
 *
 * The fill itself is driven by the vial's own clock and the hand-off waits for that to
 * *actually* finish (see `onFillDone`), so this is a deliberate beat, not a stand-in for
 * the animation's length. Without it the screen changed the instant the last pixel of
 * liquid landed, which read as the splash being cut off mid-motion.
 */
const HOLD_MS = 350;
const EXIT_MS = 320;

interface SplashScreenProps {
    mode: VialMode;
    /** Fired when the splash starts fading out so the screen underneath can fade in simultaneously. */
    onReveal?: () => void;
    /** Fired after the fade-out finishes so the overlay can unmount. */
    onDone: () => void;
}

/**
 * Short Android launch screen: the same illustrative vial used by onboarding.
 *
 * An overlay, not a gate — the app mounts underneath while the fill plays (see
 * App.tsx), and when the fill settles both cross-fade smoothly into the live
 * screen without snapping to an empty background frame.
 */
const SplashScreen: React.FC<SplashScreenProps> = ({ mode, onReveal, onDone }) => {
    // BloodVial owns the easing; passing an already eased value would animate twice.
    const level = vialLevelForFill(TARGET_FILL, mode);
    const [fillDone, setFillDone] = useState(false);
    const [leaving, setLeaving] = useState(false);
    const handleFillDone = React.useCallback(() => setFillDone(true), []);

    useEffect(() => {
        if (!fillDone) return;
        const reduced = typeof window !== 'undefined'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            onReveal?.();
            onDone();
            return;
        }
        const holdTimer = window.setTimeout(() => {
            setLeaving(true);
            onReveal?.();
        }, HOLD_MS);
        return () => window.clearTimeout(holdTimer);
    }, [fillDone, onReveal, onDone]);

    useEffect(() => {
        if (!leaving) return;
        const exitTimer = window.setTimeout(onDone, EXIT_MS);
        return () => window.clearTimeout(exitTimer);
    }, [leaving, onDone]);

    return (
        <div
            className="fixed inset-0 z-[100] flex items-center justify-center"
            style={{
                backgroundColor: 'var(--color-m3-surface)',
                opacity: leaving ? 0 : 1,
                transform: leaving ? 'scale(0.985)' : 'scale(1)',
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
