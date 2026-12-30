import {
    Hct,
    MaterialDynamicColors,
    SchemeTonalSpot,
    argbFromHex,
    hexFromArgb,
} from '@material/material-color-utilities';
import { KEY_COLOR_PRESETS, KeyColor, normalizeKeyColor } from '../constants';

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_SEED = KEY_COLOR_PRESETS[0].seed;

interface NativeColorBridge {
    dynamicSeedColor?: () => string | null | undefined;
}

/**
 * Read the Android 12+ (API 31+) Material You wallpaper accent colour exposed
 * by `MainActivity.SafeArea.dynamicSeedColor()`. Returns null on Web and on
 * Android 11 and below.
 */
export function getAndroidDynamicSeedColor(): `#${string}` | null {
    if (typeof window === 'undefined') return null;
    try {
        const bridge = (window as unknown as { HrtSafeArea?: NativeColorBridge }).HrtSafeArea;
        const raw = bridge?.dynamicSeedColor?.();
        if (typeof raw === 'string' && HEX_RE.test(raw.trim())) {
            return raw.trim().toLowerCase() as `#${string}`;
        }
    } catch {
        // Ignore bridge errors and fall back cleanly.
    }
    return null;
}

/** True when running inside Android 12+ with native Material You wallpaper colour available. */
export function isAndroidDynamicColorSupported(): boolean {
    return getAndroidDynamicSeedColor() !== null;
}

/** Resolve any `KeyColor` setting to a concrete `#rrggbb` seed colour. */
export function resolveSeedHex(keyColor: KeyColor): `#${string}` {
    const normalized = normalizeKeyColor(keyColor);
    if (normalized === 'dynamic') {
        return getAndroidDynamicSeedColor() ?? DEFAULT_SEED;
    }
    if (normalized.startsWith('#')) {
        return normalized as `#${string}`;
    }
    return KEY_COLOR_PRESETS.find(p => p.id === normalized)?.seed ?? DEFAULT_SEED;
}

/** True when `keyColor` is a user-picked arbitrary hex colour (not a named preset or dynamic). */
export function isCustomHexColor(keyColor: KeyColor): keyColor is `#${string}` {
    return typeof keyColor === 'string' && HEX_RE.test(keyColor);
}

/**
 * Compute the 3-wedge Pixel-style preview swatch colours `[top, bottomLeft, bottomRight]`
 * using fixed high-chroma M3 tonal roles so swatches stay crisp and luminous on both
 * dark and light surfaces (matching Android 15 Wallpaper & Style).
 */
export function getSwatchTriad(seedHex: string, isDark: boolean): [string, string, string] {
    const safe = HEX_RE.test(seedHex) ? seedHex : DEFAULT_SEED;
    const scheme = new SchemeTonalSpot(Hct.fromInt(argbFromHex(safe)), isDark, 0.0);
    return isDark
        ? [
            hexFromArgb(MaterialDynamicColors.primaryFixedDim.getArgb(scheme)),
            hexFromArgb(MaterialDynamicColors.secondaryFixedDim.getArgb(scheme)),
            hexFromArgb(MaterialDynamicColors.tertiaryFixedDim.getArgb(scheme)),
        ]
        : [
            hexFromArgb(MaterialDynamicColors.primary.getArgb(scheme)),
            hexFromArgb(MaterialDynamicColors.primaryFixedDim.getArgb(scheme)),
            hexFromArgb(MaterialDynamicColors.tertiaryFixedDim.getArgb(scheme)),
        ];
}

/**
 * Generate and apply a complete Material Design 3 Expressive colour scheme
 * from `keyColor` onto `document.documentElement` using Google's official HCT
 * `SchemeTonalSpot` algorithm.
 *
 * Medical / semantic chart and status colours (`--ok`, `--warn`, `--err`,
 * `--color-m3-chart-*`) are intentionally untouched so hormone curves and lab
 * range advisories never drift with the user's wallpaper or theme tint.
 */
export function applyMaterialTheme(keyColor: KeyColor, isDark: boolean): void {
    if (typeof document === 'undefined') return;

    const seedHex = resolveSeedHex(keyColor);
    const scheme = new SchemeTonalSpot(Hct.fromInt(argbFromHex(seedHex)), isDark, 0.0);

    const hex = (role: { getArgb: (s: SchemeTonalSpot) => number }): string =>
        hexFromArgb(role.getArgb(scheme));

    const surface = hex(MaterialDynamicColors.surface);
    const surfaceDim = hex(MaterialDynamicColors.surfaceDim);
    const surfaceBright = hex(MaterialDynamicColors.surfaceBright);
    const scLowest = hex(MaterialDynamicColors.surfaceContainerLowest);
    const scLow = hex(MaterialDynamicColors.surfaceContainerLow);
    const sc = hex(MaterialDynamicColors.surfaceContainer);
    const scHigh = hex(MaterialDynamicColors.surfaceContainerHigh);
    const scHighest = hex(MaterialDynamicColors.surfaceContainerHighest);

    const primary = hex(MaterialDynamicColors.primary);
    const onPrimary = hex(MaterialDynamicColors.onPrimary);
    const primaryContainer = hex(MaterialDynamicColors.primaryContainer);
    const onPrimaryContainer = hex(MaterialDynamicColors.onPrimaryContainer);
    const primaryFixedDim = hex(MaterialDynamicColors.primaryFixedDim);

    const secondaryContainer = hex(MaterialDynamicColors.secondaryContainer);
    const onSecondaryContainer = hex(MaterialDynamicColors.onSecondaryContainer);

    const tertiary = hex(MaterialDynamicColors.tertiary);
    const onTertiary = hex(MaterialDynamicColors.onTertiary);
    const tertiaryContainer = hex(MaterialDynamicColors.tertiaryContainer);
    const onTertiaryContainer = hex(MaterialDynamicColors.onTertiaryContainer);
    const tertiaryFixedDim = hex(MaterialDynamicColors.tertiaryFixedDim);

    const onSurface = hex(MaterialDynamicColors.onSurface);
    const onSurfaceVariant = hex(MaterialDynamicColors.onSurfaceVariant);
    const outline = hex(MaterialDynamicColors.outline);
    const outlineVariant = hex(MaterialDynamicColors.outlineVariant);
    const inverseSurface = hex(MaterialDynamicColors.inverseSurface);
    const inverseOnSurface = hex(MaterialDynamicColors.inverseOnSurface);
    const inversePrimary = hex(MaterialDynamicColors.inversePrimary);

    const root = document.documentElement;
    const vars: Record<string, string> = {
        // M3 Expressive core tokens (src/m3e.css)
        '--stage': isDark ? scLowest : surfaceDim,
        '--st-ink': onSurface,
        '--st-sub': onSurfaceVariant,
        '--bg': surface,
        '--sc': scLow,
        '--sch': sc,
        '--sch-h': scHigh,
        '--pri': primary,
        '--onpri': onPrimary,
        '--pric': primaryContainer,
        '--onpric': onPrimaryContainer,
        '--secc': secondaryContainer,
        '--onsecc': onSecondaryContainer,
        '--terc': tertiaryContainer,
        '--onterc': onTertiaryContainer,
        '--on': onSurface,
        '--var': onSurfaceVariant,
        '--out': outline,

        // Legacy / Tailwind M3 tokens (src/index.css)
        '--color-m3-primary': primary,
        '--color-m3-primary-light': isDark ? primaryFixedDim : primary,
        '--color-m3-primary-container': primaryContainer,
        '--color-m3-on-primary': onPrimary,
        '--color-m3-on-primary-container': onPrimaryContainer,

        '--color-m3-accent': tertiary,
        '--color-m3-accent-light': isDark ? tertiaryFixedDim : tertiary,
        '--color-m3-accent-container': tertiaryContainer,
        '--color-m3-on-accent': onTertiary,
        '--color-m3-on-accent-container': onTertiaryContainer,

        '--color-m3-surface': surface,
        '--color-m3-surface-dim': surfaceDim,
        '--color-m3-surface-bright': surfaceBright,
        '--color-m3-surface-container-lowest': scLowest,
        '--color-m3-surface-container-low': scLow,
        '--color-m3-surface-container': sc,
        '--color-m3-surface-container-high': scHigh,
        '--color-m3-surface-container-highest': scHighest,
        '--color-m3-on-surface': onSurface,
        '--color-m3-on-surface-variant': onSurfaceVariant,
        '--color-m3-outline': outline,
        '--color-m3-outline-variant': outlineVariant,
        '--color-m3-inverse-surface': inverseSurface,
        '--color-m3-inverse-on-surface': inverseOnSurface,
        '--color-m3-inverse-primary': inversePrimary,
    };

    for (const [prop, value] of Object.entries(vars)) {
        root.style.setProperty(prop, value);
    }

    // Keep legacy class flag synced for any consumer inspecting `.key-blue`.
    root.classList.toggle('key-blue', keyColor === 'blue');

    // Sync browser / PWA status bar tint with the active surface.
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
        metaTheme.setAttribute('content', surface);
    }
}
