import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Hct, argbFromHex, hexFromArgb } from '@material/material-color-utilities';
import { AdaptiveSheet } from '../ui/proto';
import { useTranslation } from '../contexts/LanguageContext';
import { getSwatchTriad } from '../utils/materialTheme';

interface ColorPickerSheetProps {
    open: boolean;
    initialHex: `#${string}`;
    isDark: boolean;
    /** Live-preview callback as the user drags sliders or picks a swatch. */
    onPreview: (hex: `#${string}`) => void;
    /** Confirmed colour when the user taps Apply. */
    onApply: (hex: `#${string}`) => void;
    /** Dismissed without applying — caller restores the previous colour. */
    onCancel: () => void;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** Curated extended seeds for one-tap picking inside the MD3E colour sheet. */
const EXTENDED_SEEDS: readonly `#${string}`[] = [
    '#e05288', '#c84b6b', '#d95d52', '#d48136',
    '#b89c28', '#569c52', '#26947a', '#2494a6',
    '#2b9bd4', '#4b6fd9', '#7e57c2', '#a855b5',
];

function hexToHct(hex: string): { hue: number; chroma: number; tone: number } {
    const safe = HEX_RE.test(hex) ? hex : '#d85a83';
    const hct = Hct.fromInt(argbFromHex(safe));
    return {
        hue: Math.round(hct.hue),
        chroma: Math.round(Math.max(12, Math.min(96, hct.chroma))),
        tone: Math.round(Math.max(35, Math.min(72, hct.tone))),
    };
}

const hctHexCache = new Map<number, `#${string}`>();

function hctToHex(hue: number, chroma: number): `#${string}` {
    const key = hue * 256 + chroma;
    const hit = hctHexCache.get(key);
    if (hit) return hit;
    // Fixed mid-tone 55 keeps seed colours rich and faithful to the chosen hue/chroma.
    const hct = Hct.from(hue, chroma, 55);
    const hex = hexFromArgb(hct.toInt()).toLowerCase() as `#${string}`;
    if (hctHexCache.size > 512) hctHexCache.clear();
    hctHexCache.set(key, hex);
    return hex;
}

/** Custom pointer-driven MD3E pill track slider (zero native range chrome). */
const PillSlider: React.FC<{
    value: number;
    min: number;
    max: number;
    background: string;
    thumbColor: string;
    ariaLabel: string;
    onChange: (next: number) => void;
}> = ({ value, min, max, background, thumbColor, ariaLabel, onChange }) => {
    const trackRef = useRef<HTMLDivElement>(null);

    const updateFromClientX = useCallback((clientX: number) => {
        const el = trackRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        onChange(Math.round(min + ratio * (max - min)));
    }, [min, max, onChange]);

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        updateFromClientX(e.clientX);
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        updateFromClientX(e.clientX);
    };

    const pct = ((value - min) / (max - min)) * 100;

    return (
        <div
            ref={trackRef}
            role="slider"
            tabIndex={0}
            aria-label={ariaLabel}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={value}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onKeyDown={e => {
                const step = Math.max(1, Math.round((max - min) / 36));
                if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    onChange(Math.max(min, value - step));
                } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    onChange(Math.min(max, value + step));
                }
            }}
            style={{
                position: 'relative',
                height: 28,
                borderRadius: 999,
                background,
                cursor: 'pointer',
                touchAction: 'none',
                boxShadow: 'inset 0 0 0 1px rgba(128,128,128,.22)',
                userSelect: 'none',
            }}
        >
            <div
                aria-hidden="true"
                style={{
                    position: 'absolute',
                    top: '50%',
                    left: `clamp(14px, ${pct}%, calc(100% - 14px))`,
                    transform: 'translate(-50%, -50%)',
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    background: thumbColor,
                    border: '3px solid #ffffff',
                    boxShadow: '0 2px 6px rgba(0,0,0,.35)',
                    pointerEvents: 'none',
                }}
            />
        </div>
    );
};

export const ColorPickerSheet: React.FC<ColorPickerSheetProps> = ({
    open,
    initialHex,
    isDark,
    onPreview,
    onApply,
    onCancel,
}) => {
    const { t } = useTranslation();
    const [hue, setHue] = useState(() => hexToHct(initialHex).hue);
    const [chroma, setChroma] = useState(() => hexToHct(initialHex).chroma);
    const [hexInput, setHexInput] = useState<string>(initialHex.toUpperCase());

    useEffect(() => {
        if (!open) return;
        const parsed = hexToHct(initialHex);
        const upper = initialHex.toUpperCase();
        setHue(prev => prev === parsed.hue ? prev : parsed.hue);
        setChroma(prev => prev === parsed.chroma ? prev : parsed.chroma);
        setHexInput(prev => prev === upper ? prev : upper);
    }, [open, initialHex]);

    const currentHex = useMemo<`#${string}`>(() => {
        const trimmed = hexInput.trim();
        if (HEX_RE.test(trimmed)) return trimmed.toLowerCase() as `#${string}`;
        return hctToHex(hue, chroma);
    }, [hexInput, hue, chroma]);

    const triad = useMemo(() => getSwatchTriad(currentHex, isDark), [currentHex, isDark]);

    const previewRafRef = useRef<number | null>(null);
    const pendingPreviewRef = useRef<`#${string}` | null>(null);

    const schedulePreview = useCallback((hex: `#${string}`) => {
        pendingPreviewRef.current = hex;
        if (previewRafRef.current !== null) return;
        previewRafRef.current = requestAnimationFrame(() => {
            previewRafRef.current = null;
            const next = pendingPreviewRef.current;
            if (next) onPreview(next);
        });
    }, [onPreview]);

    useEffect(() => () => {
        if (previewRafRef.current !== null) cancelAnimationFrame(previewRafRef.current);
    }, []);

    const commitHct = useCallback((nextHue: number, nextChroma: number) => {
        setHue(nextHue);
        setChroma(nextChroma);
        const nextHex = hctToHex(nextHue, nextChroma);
        setHexInput(nextHex.toUpperCase());
        schedulePreview(nextHex);
    }, [schedulePreview]);

    const pickSeed = useCallback((seed: `#${string}`) => {
        const parsed = hexToHct(seed);
        setHue(parsed.hue);
        setChroma(parsed.chroma);
        setHexInput(seed.toUpperCase());
        schedulePreview(seed);
    }, [schedulePreview]);

    const handleHexChange = (raw: string) => {
        let cleaned = raw.toUpperCase().replace(/[^#0-9A-F]/g, '');
        if (!cleaned.startsWith('#')) cleaned = '#' + cleaned.replace(/#/g, '');
        cleaned = cleaned.slice(0, 7);
        setHexInput(cleaned);
        if (HEX_RE.test(cleaned)) {
            const lower = cleaned.toLowerCase() as `#${string}`;
            const parsed = hexToHct(lower);
            setHue(parsed.hue);
            setChroma(parsed.chroma);
            onPreview(lower);
        }
    };

    const hueGradient = useMemo(() => {
        const stops: string[] = [];
        for (let h = 0; h <= 360; h += 30) {
            stops.push(hctToHex(h, 64));
        }
        return `linear-gradient(90deg, ${stops.join(', ')})`;
    }, []);

    const chromaGradient = useMemo(
        () => `linear-gradient(90deg, ${hctToHex(hue, 12)}, ${hctToHex(hue, 54)}, ${hctToHex(hue, 96)})`,
        [hue],
    );

    return (
        <AdaptiveSheet
            open={open}
            onClose={onCancel}
            title={t('settings.key_color.custom')}
            closeLabel={t('btn.close')}
        >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {/* Live M3E palette preview strip + HEX input */}
                <div
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 12,
                        padding: 12,
                        borderRadius: 20,
                        background: 'var(--sch)',
                    }}
                >
                    <svg viewBox="0 0 44 44" width="44" height="44" style={{ borderRadius: '50%', flexShrink: 0 }} aria-hidden="true">
                        <path d="M0 0 H44 V22 H0 Z" fill={triad[0]} />
                        <path d="M0 22 H22 V44 H0 Z" fill={triad[1]} />
                        <path d="M22 22 H44 V44 H22 Z" fill={triad[2]} />
                    </svg>
                    <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                            <span style={{ flex: 1, height: 10, borderRadius: 99, background: 'var(--pri)' }} />
                            <span style={{ flex: 1, height: 10, borderRadius: 99, background: 'var(--pric)' }} />
                            <span style={{ flex: 1, height: 10, borderRadius: 99, background: 'var(--secc)' }} />
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--var)', fontWeight: 600 }}>
                            HCT {hue}° · C{chroma}
                        </div>
                    </div>
                    <input
                        type="text"
                        value={hexInput}
                        onChange={e => handleHexChange(e.target.value)}
                        aria-label="HEX"
                        spellCheck={false}
                        maxLength={7}
                        style={{
                            width: 92,
                            padding: '8px 10px',
                            borderRadius: 14,
                            border: '1px solid var(--out)',
                            background: 'var(--bg)',
                            color: 'var(--on)',
                            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                            fontSize: 13,
                            fontWeight: 700,
                            textAlign: 'center',
                            outline: 'none',
                        }}
                    />
                </div>

                {/* Hue slider */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 700, color: 'var(--var)', paddingInline: 4 }}>
                        <span>{t('settings.key_color.hue')}</span>
                        <span>{hue}°</span>
                    </div>
                    <PillSlider
                        value={hue}
                        min={0}
                        max={360}
                        background={hueGradient}
                        thumbColor={hctToHex(hue, Math.max(48, chroma))}
                        ariaLabel={t('settings.key_color.hue')}
                        onChange={nextHue => commitHct(nextHue, chroma)}
                    />
                </div>

                {/* Chroma slider */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 700, color: 'var(--var)', paddingInline: 4 }}>
                        <span>{t('settings.key_color.chroma')}</span>
                        <span>{chroma}</span>
                    </div>
                    <PillSlider
                        value={chroma}
                        min={12}
                        max={96}
                        background={chromaGradient}
                        thumbColor={currentHex}
                        ariaLabel={t('settings.key_color.chroma')}
                        onChange={nextChroma => commitHct(hue, nextChroma)}
                    />
                </div>

                {/* Extended curated seeds (6x2 grid) */}
                <div
                    style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(6, minmax(0, 1fr))',
                        placeItems: 'center',
                        gap: 10,
                        paddingBlock: 2,
                    }}
                >
                    {EXTENDED_SEEDS.map(seed => {
                        const active = currentHex === seed;
                        return (
                            <button
                                key={seed}
                                type="button"
                                aria-label={seed}
                                aria-pressed={active}
                                onClick={() => pickSeed(seed)}
                                style={{
                                    width: 34,
                                    height: 34,
                                    borderRadius: '50%',
                                    border: 'none',
                                    background: seed,
                                    cursor: 'pointer',
                                    boxShadow: active
                                        ? '0 0 0 2.5px var(--bg), 0 0 0 4.5px var(--pri)'
                                        : 'inset 0 0 0 1px rgba(0,0,0,.15)',
                                    transform: active ? 'scale(1.08)' : 'none',
                                    transition: 'transform .22s cubic-bezier(.3,1.7,.5,1)',
                                }}
                            />
                        );
                    })}
                </div>

                {/* Single primary full-width pill action (AdaptiveSheet already provides top-right ×) */}
                <button
                    type="button"
                    className="btn"
                    style={{ width: '100%', height: 50, borderRadius: 25 }}
                    onClick={() => onApply(currentHex)}
                >
                    {t('settings.key_color.apply')}
                </button>
            </div>
        </AdaptiveSheet>
    );
};
