import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import DoseForm, { type DoseTemplate } from '../components/DoseForm';

const noop = () => {};
const EMPTY_TEMPLATES: DoseTemplate[] = [];

// Module-level guard so prewarm runs at most once per page session even if
// AppContent remounts.
let prewarmDone = false;

interface DoseFormPrewarmProps {
    /** True while any real DoseForm is open; aborts prewarm immediately to avoid duplicate element IDs. */
    blocked: boolean;
}

/**
 * Real idle pre-mount of `<DoseForm>` inside `.m3e-ct.open.bare > .m3e-ct-inner`.
 *
 * Eliminates the first-open jank on Android WebView / mid-range devices by
 * letting V8 compile DoseForm, React build its fiber tree, Blink resolve its
 * CSS rules, and Skia rasterize its glyphs/SVG sprites during post-launch idle
 * time instead of during the first FAB container-transform opening frames.
 *
 * Unmounts permanently after 2 rAF + 300ms (zero resident DOM or memory cost).
 */
export const DoseFormPrewarm: React.FC<DoseFormPrewarmProps> = ({ blocked }) => {
    const [phase, setPhase] = useState<'idle' | 'mounted' | 'done'>(() => {
        if (prewarmDone || typeof window === 'undefined') return 'done';
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            prewarmDone = true;
            return 'done';
        }
        return 'idle';
    });

    // If the user opens the real form before or during prewarm, abort immediately
    // so there are never duplicate fixed IDs (#doseHero, #doseInput) in the DOM
    // and we don't waste work after the real form has already warmed everything.
    useEffect(() => {
        if (blocked && phase !== 'done') {
            prewarmDone = true;
            setPhase('done');
        }
    }, [blocked, phase]);

    // Schedule the mount during browser idle time after initial paint.
    useEffect(() => {
        if (phase !== 'idle' || blocked) return;
        let cancelled = false;
        const start = () => {
            if (!cancelled && !prewarmDone) setPhase('mounted');
        };
        const ric = (window as unknown as {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
            cancelIdleCallback?: (id: number) => void;
        }).requestIdleCallback;
        const cic = (window as unknown as {
            cancelIdleCallback?: (id: number) => void;
        }).cancelIdleCallback;

        if (typeof ric === 'function') {
            const id = ric(start, { timeout: 1000 });
            return () => {
                cancelled = true;
                cic?.(id);
            };
        }
        const timer = window.setTimeout(start, 600);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [phase, blocked]);

    // Keep mounted for 2 rAF + 300ms so layout, font rasterization, SVG sprite
    // decoding, and compositor upload all finish, then unmount permanently.
    useEffect(() => {
        if (phase !== 'mounted') return;
        let raf1 = 0;
        let raf2 = 0;
        let timer = 0;
        raf1 = requestAnimationFrame(() => {
            raf2 = requestAnimationFrame(() => {
                timer = window.setTimeout(() => {
                    prewarmDone = true;
                    setPhase('done');
                }, 300);
            });
        });
        return () => {
            cancelAnimationFrame(raf1);
            cancelAnimationFrame(raf2);
            window.clearTimeout(timer);
        };
    }, [phase]);

    if (phase !== 'mounted' || blocked || typeof document === 'undefined') return null;

    return createPortal(
        <div
            aria-hidden="true"
            inert
            className="m3e-ct open bare"
            style={{
                opacity: 0.001,
                pointerEvents: 'none',
                zIndex: -1,
                clipPath: 'none',
            }}
        >
            <div className="m3e-ct-inner" style={{ opacity: 1 }}>
                <DoseForm
                    eventToEdit={null}
                    onSave={noop}
                    onCancel={noop}
                    onDelete={noop}
                    templates={EMPTY_TEMPLATES}
                    onSaveTemplate={noop}
                    onDeleteTemplate={noop}
                />
            </div>
        </div>,
        document.body
    );
};
