import React, { useMemo, useRef, useState } from 'react';
import Icon from '../components/Icon';
import Switch from '../components/Switch';
import { ColorPickerSheet } from '../components/ColorPickerSheet';
import { Check, Palette, Sparkles } from '../icons';
import { useTranslation } from '../contexts/LanguageContext';
import { AppTheme, ChartStyle, KEY_COLOR_PRESETS, KeyColor } from '../constants';
import {
    applyMaterialTheme,
    getAndroidDynamicSeedColor,
    getSwatchTriad,
    isAndroidDynamicColorSupported,
    isCustomHexColor,
    resolveSeedHex,
} from '../utils/materialTheme';
import { ConnectedButtonGroup, HeaderBack, SegmentedList, SegmentedListItem } from '../ui/proto';

interface AppearanceSettingsProps {
    theme: AppTheme;
    setTheme: (theme: AppTheme) => void;
    keyColor: KeyColor;
    setKeyColor: (color: KeyColor) => void;
    /** How the overview chart draws the primary series. */
    chartStyle: ChartStyle;
    setChartStyle: (s: ChartStyle) => void;
    /** Whether E2/T readings show a decimal place. */
    readingDecimals: boolean;
    setReadingDecimals: (v: boolean) => void;
    onBack: () => void;
}

/** The chart's draw styles, in display order — see `ChartStyle`. */
const CHART_STYLES: readonly ChartStyle[] = ['line', '1d'];

const TriSwatch: React.FC<{
    top: string;
    bl: string;
    br: string;
    selected: boolean;
    label: string;
    onClick: () => void;
}> = ({ top, bl, br, selected, label, onClick }) => (
    <button
        type="button"
        onClick={onClick}
        aria-label={label}
        aria-pressed={selected}
        style={{
            position: 'relative',
            width: 38,
            height: 38,
            padding: 0,
            borderRadius: '50%',
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            flexShrink: 0,
            boxShadow: selected
                ? '0 0 0 2.5px var(--bg), 0 0 0 4.5px var(--pri)'
                : 'inset 0 0 0 1px rgba(128,128,128,.22)',
            transform: selected ? 'scale(1.06)' : 'none',
            transition: 'transform .25s var(--spring-settled), box-shadow .2s var(--spring-effects)',
        }}
    >
        <svg viewBox="0 0 44 44" width="38" height="38" style={{ display: 'block', borderRadius: '50%' }} aria-hidden="true">
            <path d="M0 0 H44 V22 H0 Z" fill={top} />
            <path d="M0 22 H22 V44 H0 Z" fill={bl} />
            <path d="M22 22 H44 V44 H22 Z" fill={br} />
        </svg>
        {selected && (
            <span
                aria-hidden="true"
                style={{
                    position: 'absolute',
                    inset: 0,
                    margin: 'auto',
                    width: 20,
                    height: 20,
                    borderRadius: '50%',
                    background: 'var(--pri)',
                    color: 'var(--onpri)',
                    display: 'grid',
                    placeItems: 'center',
                    boxShadow: '0 1px 4px rgba(0,0,0,.28)',
                }}
            >
                <Icon icon={Check} size={12} />
            </span>
        )}
    </button>
);

const AppearanceSettings: React.FC<AppearanceSettingsProps> = ({
    theme, setTheme, keyColor, setKeyColor,
    chartStyle, setChartStyle,
    readingDecimals, setReadingDecimals, onBack,
}) => {
    const { t } = useTranslation();
    const [pickerOpen, setPickerOpen] = useState(false);
    const beforePickerRef = useRef<KeyColor>(keyColor);
    const lastManualColorRef = useRef<KeyColor>(keyColor === 'dynamic' ? 'pink' : keyColor);
    if (keyColor !== 'dynamic') {
        lastManualColorRef.current = keyColor;
    }

    const options = [
        { value: 'system' as const, labelKey: 'theme.system' },
        { value: 'light' as const, labelKey: 'theme.light' },
        { value: 'dark' as const, labelKey: 'theme.dark' },
    ];

    const isDark = theme === 'dark' || (
        theme === 'system' &&
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-color-scheme: dark)').matches
    );

    const dynamicSupported = isAndroidDynamicColorSupported();
    const dynamicSeed = getAndroidDynamicSeedColor();
    const isDynamic = keyColor === 'dynamic';
    const isCustom = isCustomHexColor(keyColor);
    const activeSeedHex = resolveSeedHex(keyColor);

    const presetSwatches = useMemo(
        () => KEY_COLOR_PRESETS.map(p => ({
            ...p,
            triad: getSwatchTriad(p.seed, isDark),
        })),
        [isDark],
    );

    const customTriad = useMemo(
        () => isCustom ? getSwatchTriad(keyColor, isDark) : null,
        [isCustom, keyColor, isDark],
    );

    const activeColorLabel = isDynamic
        ? t('settings.key_color.dynamic')
        : isCustom
            ? `${t('settings.key_color.custom')} · ${keyColor.toUpperCase()}`
            : t(`settings.key_color.${keyColor}`);

    const handleDynamicToggle = (enabled: boolean) => {
        if (enabled) {
            setKeyColor('dynamic');
        } else {
            const fallback = lastManualColorRef.current;
            setKeyColor(fallback === 'dynamic' ? 'pink' : fallback);
        }
    };

    return (
        <div className="pg on" style={{ maxWidth: 720, marginInline: 'auto', width: '100%' }}>
            <HeaderBack title={t('settings.theme')} onBack={onBack} backLabel={t('core.back')} />

            <SegmentedList label={t('settings.theme')}>
                {options.map(({ value, labelKey }) => {
                    const active = theme === value;
                    return (
                        <SegmentedListItem
                            key={value}
                            title={t(labelKey)}
                            active={active}
                            leadingTone={active ? 'primary' : 'default'}
                            trailing={active ? <Icon icon={Check} size={20} /> : undefined}
                            aria-pressed={active}
                            onClick={() => setTheme(value)}
                        />
                    );
                })}
            </SegmentedList>

            <div className="lab">{t('settings.key_color')}</div>
            <SegmentedList label={t('settings.key_color')}>
                {(dynamicSupported || isDynamic) && (
                    <div className="li" style={{ cursor: 'default' }}>
                        <div className="ic" style={{ background: isDynamic ? 'var(--pric)' : undefined, color: isDynamic ? 'var(--onpric)' : undefined }}>
                            <Icon icon={Sparkles} size={20} />
                        </div>
                        <div className="t">
                            <b>{t('settings.key_color.dynamic')}</b>
                            <span className="s" style={{ whiteSpace: 'normal' }}>
                                {dynamicSupported
                                    ? (dynamicSeed
                                        ? t('settings.key_color.dynamic_desc')
                                        : t('settings.key_color.dynamic_desc'))
                                    : t('settings.key_color.dynamic_unsupported')}
                            </span>
                        </div>
                        <Switch
                            checked={isDynamic}
                            disabled={!dynamicSupported && !isDynamic}
                            onChange={handleDynamicToggle}
                        />
                    </div>
                )}

                <div
                    className="li"
                    style={{
                        cursor: 'default',
                        flexDirection: 'column',
                        alignItems: 'stretch',
                        gap: 14,
                        paddingBlock: 16,
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 13 }}>
                        <div className="ic">
                            <Icon icon={Palette} size={20} />
                        </div>
                        <div className="t">
                            <b>{activeColorLabel}</b>
                            <span className="s">{t('settings.key_color.palette_desc')}</span>
                        </div>
                    </div>

                    <div
                        style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
                            placeItems: 'center',
                            gap: 6,
                            paddingInline: 2,
                        }}
                    >
                        {presetSwatches.map(({ id, triad }) => (
                            <TriSwatch
                                key={id}
                                top={triad[0]}
                                bl={triad[1]}
                                br={triad[2]}
                                selected={keyColor === id}
                                label={t(`settings.key_color.${id}`)}
                                onClick={() => setKeyColor(id)}
                            />
                        ))}

                        {/* Custom colour seed picker — opens custom MD3E HCT sheet instead of browser native input */}
                        <button
                            type="button"
                            aria-label={t('settings.key_color.custom')}
                            aria-pressed={isCustom}
                            onClick={() => {
                                beforePickerRef.current = keyColor;
                                setPickerOpen(true);
                            }}
                            style={{
                                position: 'relative',
                                width: 38,
                                height: 38,
                                padding: 0,
                                borderRadius: '50%',
                                border: 'none',
                                cursor: 'pointer',
                                flexShrink: 0,
                                display: 'grid',
                                placeItems: 'center',
                                background: customTriad ? 'transparent' : 'var(--sch-h)',
                                color: 'var(--var)',
                                boxShadow: isCustom
                                    ? '0 0 0 2.5px var(--bg), 0 0 0 4.5px var(--pri)'
                                    : 'inset 0 0 0 1.5px var(--out)',
                                transform: isCustom ? 'scale(1.06)' : 'none',
                                transition: 'transform .25s var(--spring-settled), box-shadow .2s var(--spring-effects)',
                            }}
                        >
                            {customTriad ? (
                                <>
                                    <svg viewBox="0 0 44 44" width="38" height="38" style={{ display: 'block', borderRadius: '50%' }} aria-hidden="true">
                                        <path d="M0 0 H44 V22 H0 Z" fill={customTriad[0]} />
                                        <path d="M0 22 H22 V44 H0 Z" fill={customTriad[1]} />
                                        <path d="M22 22 H44 V44 H22 Z" fill={customTriad[2]} />
                                    </svg>
                                    <span
                                        aria-hidden="true"
                                        style={{
                                            position: 'absolute',
                                            inset: 0,
                                            margin: 'auto',
                                            width: 20,
                                            height: 20,
                                            borderRadius: '50%',
                                            background: 'var(--pri)',
                                            color: 'var(--onpri)',
                                            display: 'grid',
                                            placeItems: 'center',
                                            boxShadow: '0 1px 4px rgba(0,0,0,.28)',
                                        }}
                                    >
                                        <Icon icon={Palette} size={12} />
                                    </span>
                                </>
                            ) : (
                                <Icon icon={Palette} size={18} />
                            )}
                        </button>
                    </div>
                </div>
            </SegmentedList>

            <div className="lab">{t('settings.group.display')}</div>
            <SegmentedList label={t('settings.group.display')}>
                <div className="li" style={{ cursor: 'default' }}>
                    <div className="t">
                        <b>{t('settings.reading_decimals')}</b>
                        <span className="s" style={{ whiteSpace: 'normal' }}>{t('settings.reading_decimals_desc')}</span>
                    </div>
                    <Switch checked={readingDecimals} onChange={setReadingDecimals} />
                </div>
            </SegmentedList>

            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div>
                    <b style={{ fontSize: 15 }}>{t('settings.chart_style')}</b>
                </div>
                <ConnectedButtonGroup
                    options={CHART_STYLES.map(s => ({ value: s, label: t(`settings.chart_style.${s}`) }))}
                    value={chartStyle}
                    onChange={setChartStyle}
                    label={t('settings.chart_style')}
                />
            </div>

            <ColorPickerSheet
                open={pickerOpen}
                initialHex={activeSeedHex}
                isDark={isDark}
                onPreview={hex => applyMaterialTheme(hex, isDark)}
                onApply={hex => {
                    setKeyColor(hex);
                    setPickerOpen(false);
                }}
                onCancel={() => {
                    applyMaterialTheme(beforePickerRef.current, isDark);
                    setPickerOpen(false);
                }}
            />
        </div>
    );
};

export default AppearanceSettings;
