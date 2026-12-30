import React, { useEffect, useState } from 'react';
import { M3LoadingIndicator } from '@alerix/m3-loading-indicator/react';

/**
 * Material 3 Expressive morphing loading indicator.
 *
 * `@alerix/m3-loading-indicator` paints on a 2D `<canvas>`, which does not
 * resolve `var(--...)` or `currentColor`. Reading the live CSS token from
 * `document.documentElement` keeps it synced with light/dark mode and
 * Material You seed colours.
 */
export const M3ELoading: React.FC<{
    /** Indicator glyph size in px. */
    size?: number;
    /** Wrap in an M3E tonal circular container (`--pric` / `--onpric`). */
    contained?: boolean;
    /** Optional label rendered beneath or beside the indicator. */
    label?: React.ReactNode;
}> = ({ size = 28, contained = true, label }) => {
    const token = contained ? '--onpric' : '--pri';
    const [color, setColor] = useState(() => {
        if (typeof window === 'undefined') return '#ff79b0';
        return getComputedStyle(document.documentElement).getPropertyValue(token).trim() || '#ff79b0';
    });

    useEffect(() => {
        const sync = () => {
            const raw = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
            if (raw) setColor(raw);
        };
        sync();
        const mo = new MutationObserver(sync);
        mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
        return () => mo.disconnect();
    }, [token]);

    const boxSize = Math.round(size * 1.6);
    const glyph = contained ? (
        <span
            aria-hidden="true"
            style={{
                width: boxSize,
                height: boxSize,
                borderRadius: 999,
                background: 'var(--pric)',
                display: 'inline-grid',
                placeItems: 'center',
                flex: 'none',
            }}
        >
            <M3LoadingIndicator size={size} color={color} />
        </span>
    ) : (
        <M3LoadingIndicator size={size} color={color} />
    );

    if (!label) return glyph;
    return (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
            {glyph}
            <span className="sub" style={{ margin: 0 }}>{label}</span>
        </div>
    );
};

export default M3ELoading;
