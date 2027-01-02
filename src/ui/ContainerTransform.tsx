import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './SvgDefs';
import { useEscape } from '../hooks/useEscape';
import { useBackHandler } from '../utils/native/nativeBack';
import { useBackPose } from '../utils/backPose';

/**
 * M3E Container Transform (docs/m3e-prototype.html `openFull` / `closeFull`).
 *
 * The trigger's own box becomes the overlay's clip-path and closing runs the
 * same geometry backwards. The overlay must stay mounted through the return, so
 * the caller's `open` prop is only an intent — this component owns presence.
 *
 * Both phone and desktop end at the viewport edges. The add-dose prototype's
 * desktop stage is wide enough for its two-column grid, so a 520px dialog would
 * squeeze the drug selector and the dose hero into unreadable columns.
 */

type Snapshot = {
    left: number;
    top: number;
    width: number;
    height: number;
    radius: number;
    background: string;
    color: string;
};

// The shell's FAB / speed-dial item records itself here on click. A module
// variable rather than context because the trigger and the surface can sit in
// completely different React trees (App shell vs. page), and the value is
// consumed once, synchronously, on the next render.
//
// The *geometry* is recorded here too, not re-measured when the overlay mounts.
// By then the caller has already changed the state the click implied: tapping a
// speed-dial item closes the dial, so its own CSS parks the item at 62% and 18px
// lower before the overlay's first layout effect runs. Measuring then would
// expand the surface out of a shrunken, displaced copy of the button. At click
// time the item is still where the finger left it.
type Source = {
    el: HTMLElement;
    left: number;
    top: number;
    width: number;
    height: number;
    radius: number;
    background: string;
    color: string;
    at: number;
};

let source: Source | null = null;

function resolveOpaqueBg(el: HTMLElement, cs: CSSStyleDeclaration): string {
    const isTransparent = (v: string | null | undefined) =>
        !v || v === 'transparent' || v === 'rgba(0, 0, 0, 0)';
    if (!isTransparent(cs.backgroundColor)) return cs.backgroundColor;
    let cur = el.parentElement;
    while (cur && cur !== document.body) {
        const pbg = getComputedStyle(cur).backgroundColor;
        if (!isTransparent(pbg)) return pbg;
        cur = cur.parentElement;
    }
    return 'var(--sch)';
}

export function rememberTransformSource(el: HTMLElement | null): void {
    if (!el || !el.isConnected) {
        source = null;
        return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
        source = null;
        return;
    }
    const cs = getComputedStyle(el);
    source = {
        el,
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        radius: parseFloat(cs.borderRadius) || Math.min(28, r.height / 2),
        background: resolveOpaqueBg(el, cs),
        color: cs.color || 'var(--onpric)',
        at: performance.now(),
    };
}

/**
 * The element's box with its own transform taken back out.
 *
 * `getBoundingClientRect` includes the element's transform, and the trigger is
 * usually transformed at the moment we would measure it: the shell FAB carries
 * the press squash (`scale(.96)`) and a speed-dial item is parked at
 * `scale(.85)` with a translate once its menu closes. Expanding from that pose
 * is right — that is what the finger is touching — but *returning* to it left
 * the surface stopping short of the button it was landing on. The layout size is
 * unaffected by the transform and the computed matrix says how far the
 * transformed box was displaced, so both can be inverted from what we have.
 */
function restRect(el: HTMLElement, rect: DOMRect): DOMRect {
    const matrix = getComputedStyle(el).transform;
    if (!matrix || matrix === 'none') return rect;
    const values = /matrix(3d)?\(([^)]+)\)/.exec(matrix)?.[2]?.split(',').map(Number);
    if (!values || values.length < 6) return rect;
    const is3d = matrix.startsWith('matrix3d');
    const scaleX = values[0] || 1;
    const scaleY = is3d ? values[5] : values[3];
    const tx = is3d ? values[12] : values[4];
    const ty = is3d ? values[13] : values[5];
    if (!Number.isFinite(scaleY) || scaleY === 0) return rect;
    const width = rect.width / scaleX;
    const height = rect.height / scaleY;
    return new DOMRect(
        rect.left - tx + (rect.width - width) / 2,
        rect.top - ty + (rect.height - height) / 2,
        width,
        height,
    );
}

/** The trigger's resting box, measured now. Used for the return. */
function restingSnapshot(el: HTMLElement): Snapshot | null {
    if (!el.isConnected) return null;
    const measured = el.getBoundingClientRect();
    if (measured.width <= 0 || measured.height <= 0) return null;
    const r = restRect(el, measured);
    const cs = getComputedStyle(el);
    const radius = parseFloat(cs.borderRadius) || Math.min(28, r.height / 2);
    return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        radius,
        background: resolveOpaqueBg(el, cs),
        color: cs.color || 'var(--onpric)',
    };
}

const EXIT_MS = 340;
/** How long before the end the trigger fades back in under the surfacing frame. */
const EXIT_FADE_AT = 130;
/** The shorter exit when there is no trigger to return into — a fade, not a morph. */
const FADE_MS = 240;

export interface ContainerTransformProps {
    open: boolean;
    onClose: () => void;
    /**
     * Reverse a close that is already running.
     *
     * The caller owns `open`, so only it can put the surface back; this is what
     * a second tap on the trigger, Escape and system back call while the surface
     * is still animating out. Omitted by callers with no state to restore.
     */
    onReopen?: () => void;
    title: string;
    children: ReactNode;
    /** Let the child own its header/body chrome. */
    bare?: boolean;
    className?: string;
}

export function ContainerTransform({
    open,
    onClose,
    onReopen,
    title,
    children,
    bare = false,
    className,
}: ContainerTransformProps) {
    const [mounted, setMounted] = useState(open);
    const [entered, setEntered] = useState(false);
    const [contentReady, setContentReady] = useState(open);
    const [leaving, setLeaving] = useState(false);
    const [snap, setSnap] = useState<Snapshot | null>(null);
    /** Exit by fading in place because the trigger no longer exists. */
    const [fadeExit, setFadeExit] = useState(false);

    /** The element this surface grew out of, held for the whole lifetime. */
    const triggerRef = useRef<HTMLElement | null>(null);
    /** The surface itself, for the predictive-back pose. */
    const panelRef = useRef<HTMLDivElement | null>(null);
    /** Whether that element was actually on screen when we hid it. */
    const triggerVisibleRef = useRef(false);
    const exitTimer = useRef<number | undefined>(undefined);
    const fadeTimer = useRef<number | undefined>(undefined);
    const lastInputBlurAt = useRef<number>(0);

    // Track when any input inside the panel loses focus: tapping a Save button
    // blurs the input on pointerdown *before* onClick closes the sheet, so by
    // the time `open` flips false `document.activeElement` is already the button
    // while Android's IME is still dismissing.
    useEffect(() => {
        if (!mounted) return;
        const el = panelRef.current;
        if (!el) return;
        const onFocusOut = (e: FocusEvent) => {
            const t = e.target as HTMLElement | null;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) {
                lastInputBlurAt.current = performance.now();
            }
        };
        el.addEventListener('focusout', onFocusOut, true);
        return () => el.removeEventListener('focusout', onFocusOut, true);
    }, [mounted]);
    const enterRaf = useRef<number | undefined>(undefined);
    const contentRaf = useRef<number | undefined>(undefined);
    const interrupted = useRef(false);

    /**
     * What the surface shows — not always what the caller currently passes.
     *
     * It stays mounted through the return, and it used to render the live
     * `children` the whole time, so a caller that clears its selection on close
     * animated the next surface out: the med-plan editor played an empty "add"
     * header while it shrank. Freezing the last open view keeps the exit showing
     * the thing that is leaving.
     */
    const currentView = { title, children };
    const lastView = useRef(currentView);
    if (open) lastView.current = currentView;
    const view = open ? currentView : lastView.current;

    useEscape(() => {
        if (!open) {
            onReopen?.();
            return;
        }
        onClose();
    }, mounted);

    /**
     * The overlay is a modal, so system back must close it rather than reach the
     * page underneath. Registered from `open`, not from `mounted`: the surface is
     * live from the frame it appears, and while it animates *out* (400ms after
     * `open` is already false) back must fall through to the page rather than be
     * swallowed by a surface that is on its way off screen.
     *
     * Reversing the exit is deliberately not offered here: it raced the close and
     * made the next back reopen the just-dismissed surface. `onReopen` stays for
     * Escape and the return-hit tap, where reversing is the point.
     */
    useBackHandler(open, () => {
        onClose();
        return true;
    }, 'overlay', true);

    // A full-screen panel answers the gesture the way the system's own pages do:
    // it scales into a rounded card leaning toward the finger's edge. Marked as a
    // gesture surface above, so the shell's page peek stands down while this is
    // the thing being dismissed.
    useBackPose(open, panelRef, 'card');

    // Capture before the first paint of the overlay, so the very first frame is
    // already clipped to the trigger rather than flashing full-screen. The
    // geometry comes from the click (see `rememberTransformSource`), not from a
    // measurement here, which would already see the post-click state.
    useLayoutEffect(() => {
        if (!open || mounted) return;
        const recorded = source && performance.now() - source.at < 1000 ? source : null;
        triggerRef.current = recorded?.el ?? null;
        // A fresh open starts a new cycle. Only an exit that is still running
        // leaves this set — this effect does not run for a mid-flight reopen,
        // because the surface is already mounted.
        interrupted.current = false;
        setSnap(recorded ? {
            left: recorded.left,
            top: recorded.top,
            width: recorded.width,
            height: recorded.height,
            radius: recorded.radius,
            background: recorded.background,
            color: recorded.color,
        } : null);
        setMounted(true);
        setContentReady(true);
        setLeaving(false);
    }, [open, mounted]);

    // Hide the real trigger only after the clone is on screen. Inline opacity in
    // a layout effect rather than a body class, because the return has to fade
    // the same element back in at the end instead of popping it in on unmount.
    useLayoutEffect(() => {
        if (!mounted) return;
        const el = triggerRef.current;
        if (!el) return;
        const cs = getComputedStyle(el);
        // Only a trigger that is actually on screen is worth restoring: a
        // speed-dial item is already transparent once its menu closes, and
        // fading it back would leave it floating over the page afterwards.
        triggerVisibleRef.current = parseFloat(cs.opacity) > 0 && cs.visibility !== 'hidden';
        el.style.opacity = '0';
        el.style.pointerEvents = 'none';
        return () => {
            if (!el.isConnected) return;
            el.style.removeProperty('opacity');
            el.style.removeProperty('pointer-events');
            el.style.removeProperty('transition');
        };
    }, [mounted]);

    useLayoutEffect(() => {
        if (!mounted) return;
        // On mobile `.phone` already clips scrolling, so only lock `document.body`
        // when it can actually scroll — avoiding a document-wide style recalc across
        // long virtualised lists (like History) on the opening frame.
        if (getComputedStyle(document.body).overflow === 'hidden') return;
        const previous = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            document.body.style.overflow = previous;
        };
    }, [mounted]);

    // Wait two frames after mount so heavy children (like DoseForm) finish
    // layout & layer rasterization while clipped to the trigger button, then
    // trigger the pure-GPU clip-path + opacity expansion with zero mid-flight
    // main-thread React mounts.
    useEffect(() => {
        if (!mounted || !open) return;
        enterRaf.current = requestAnimationFrame(() => {
            enterRaf.current = requestAnimationFrame(() => {
                setEntered(true);
            });
        });
        return () => {
            if (enterRaf.current) cancelAnimationFrame(enterRaf.current);
            if (contentRaf.current) cancelAnimationFrame(contentRaf.current);
        };
    }, [mounted, open]);

    // Layout, not passive: both directions have to take effect before the frame
    // that shows the new `open` is painted. A passive start left one frame in
    // which the surface was neither open nor on its way out — the clip had
    // snapped to the trigger while the content was still there.
    useLayoutEffect(() => {
        if (open) {
            if (interrupted.current) {
                interrupted.current = false;
                // Reverse from wherever the clip has reached. Letting the
                // double-rAF entrance drive this would park the surface on the
                // trigger pose for two frames first, which reads as a stutter.
                setEntered(true);
                setContentReady(true);
                const el = triggerRef.current;
                if (el?.isConnected) {
                    el.style.removeProperty('transition');
                    el.style.opacity = '0';
                }
            }
            setLeaving(false);
            setFadeExit(false);
            return;
        }
        if (!mounted) return;
        // If an input inside the surface was focused (Android/iOS soft keyboard
        // is up), blur it immediately and wait briefly for the keyboard to
        // finish dismissing so we can measure the FAB at its true full-viewport
        // resting rect and play the real ContainerTransform morph back into it.
        const active = document.activeElement as HTMLElement | null;
        const hadFocusedInput = Boolean(
            active
            && panelRef.current?.contains(active)
            && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
        );
        if (hadFocusedInput) active?.blur();
        const isMobile = !document.body.classList.contains('desktop');
        const initialH = window.innerHeight;
        const nativeIme = typeof window.HrtSafeArea?.ime === 'function' ? window.HrtSafeArea.ime() : 0;
        const recentlyBlurredInput = performance.now() - lastInputBlurAt.current < 450;
        const keyboardOpen = isMobile && (
            hadFocusedInput
            || recentlyBlurredInput
            || nativeIme > 0
            || (window.visualViewport != null && window.visualViewport.height < initialH * 0.85)
        );

        const trigger = triggerRef.current;
        if (!trigger || !trigger.isConnected) {
            setSnap(null);
            setFadeExit(true);
            exitTimer.current = window.setTimeout(() => {
                interrupted.current = false;
                setMounted(false);
                setLeaving(false);
                setFadeExit(false);
            }, FADE_MS);
            return () => {
                if (exitTimer.current) window.clearTimeout(exitTimer.current);
            };
        }

        const startMorphExit = () => {
            if (!trigger.isConnected) {
                setSnap(null);
                setFadeExit(true);
                exitTimer.current = window.setTimeout(() => {
                    interrupted.current = false;
                    setMounted(false);
                    setLeaving(false);
                    setFadeExit(false);
                }, FADE_MS);
                return;
            }
            setEntered(false);
            setLeaving(true);
            setFadeExit(false);
            const rest = restingSnapshot(trigger);
            if (rest) setSnap(rest);
            interrupted.current = true;
            if (triggerVisibleRef.current) {
                fadeTimer.current = window.setTimeout(() => {
                    if (!trigger.isConnected) return;
                    trigger.style.transition = 'opacity .16s ease';
                    trigger.style.opacity = '1';
                }, EXIT_MS - EXIT_FADE_AT);
            }
            exitTimer.current = window.setTimeout(() => {
                interrupted.current = false;
                setMounted(false);
                setLeaving(false);
            }, EXIT_MS);
        };

        if (keyboardOpen) {
            let started = false;
            let settleTimer: number | null = null;
            let maxTimer: number | null = null;
            const cleanupListeners = () => {
                window.removeEventListener('resize', onViewportChange);
                window.visualViewport?.removeEventListener('resize', onViewportChange);
                window.removeEventListener('hrt-ime-progress', onImeEvent);
                window.removeEventListener('hrt-safe-area-change', onImeEvent);
                if (settleTimer !== null) window.clearTimeout(settleTimer);
                if (maxTimer !== null) window.clearTimeout(maxTimer);
            };
            const launch = () => {
                if (started) return;
                started = true;
                cleanupListeners();
                // Wait two frames after the final viewport/IME settle so fixed FAB
                // layout has fully returned to the bottom of the screen.
                requestAnimationFrame(() => requestAnimationFrame(() => startMorphExit()));
            };
            const scheduleSettle = () => {
                if (settleTimer !== null) window.clearTimeout(settleTimer);
                settleTimer = window.setTimeout(launch, 60);
            };
            const onViewportChange = () => {
                const curIme = typeof window.HrtSafeArea?.ime === 'function' ? window.HrtSafeArea.ime() : 0;
                if (curIme <= 0) scheduleSettle();
            };
            const onImeEvent = (e: Event) => {
                const detail = (e as CustomEvent<number>).detail;
                const curIme = typeof detail === 'number'
                    ? detail
                    : (typeof window.HrtSafeArea?.ime === 'function' ? window.HrtSafeArea.ime() : 0);
                if (curIme <= 0) scheduleSettle();
            };
            window.addEventListener('resize', onViewportChange);
            window.visualViewport?.addEventListener('resize', onViewportChange);
            window.addEventListener('hrt-ime-progress', onImeEvent);
            window.addEventListener('hrt-safe-area-change', onImeEvent);
            // Fallback if the keyboard was already dismissed or doesn't resize the viewport.
            maxTimer = window.setTimeout(launch, 380);
            return () => {
                started = true;
                cleanupListeners();
                if (exitTimer.current) window.clearTimeout(exitTimer.current);
                if (fadeTimer.current) window.clearTimeout(fadeTimer.current);
            };
        }

        startMorphExit();
        return () => {
            if (exitTimer.current) window.clearTimeout(exitTimer.current);
            if (fadeTimer.current) window.clearTimeout(fadeTimer.current);
        };
    }, [open, mounted]);

    if (!mounted) return null;

    const style = {
        '--ct': snap
            ? `inset(${snap.top}px ${Math.max(0, window.innerWidth - snap.left - snap.width)}px ${Math.max(0, window.innerHeight - snap.top - snap.height)}px ${snap.left}px round ${snap.radius}px)`
            : 'inset(0px 0px 0px 0px round 0px)',
        '--ct-bg': snap?.background ?? 'var(--pric)',
        '--ct-fg': snap?.color ?? 'var(--onpric)',
    } as CSSProperties;

    return createPortal(
        <>
            <div
                className={`m3e-ct-scrim${entered ? ' on' : ''}`}
                onClick={onClose}
                aria-hidden="true"
            />
            <div
                ref={panelRef}
                className={`m3e-ct${entered ? ' open' : ''}${leaving ? ' out' : ''}${fadeExit ? ' fade' : ''}${bare ? ' bare' : ''}${className ? ` ${className}` : ''}`}
                role="dialog"
                aria-modal="true"
                aria-label={view.title}
                style={style}
                data-state={leaving ? 'closed' : 'open'}
            >
                <div className="m3e-ct-inner">
                    {contentReady ? (
                        bare ? (
                            view.children
                        ) : (
                            <>
                                <div className="ct-bar">
                                    <button
                                        type="button"
                                        className="ic-btn"
                                        onClick={onClose}
                                        aria-label={view.title}
                                    >
                                        <Icon id="chev" style={{ transform: 'rotate(180deg)' }} />
                                    </button>
                                    <b>{view.title}</b>
                                    <span className="sp" />
                                </div>
                                <div className="ct-body">{view.children}</div>
                            </>
                        )
                    ) : null}
                </div>
            </div>
            {/* The spot that opened this is covered by the shrinking frame until
                the last frame; a second tap there during the return cancels it. */}
            {leaving && onReopen && snap ? (
                <button
                    type="button"
                    className="m3e-ct-return-hit"
                    aria-hidden="true"
                    tabIndex={-1}
                    onClick={onReopen}
                    style={{
                        left: snap.left,
                        top: snap.top,
                        width: snap.width,
                        height: snap.height,
                        borderRadius: snap.radius,
                    }}
                />
            ) : null}
        </>,
        document.body,
    );
}
