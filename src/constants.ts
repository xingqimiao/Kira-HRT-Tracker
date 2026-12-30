/**
 * The app version, from `package.json` via a Vite `define`.
 *
 * The fallback matters: `constants.ts` is imported by plain-Node scripts as well as
 * by the app, and those run outside Vite where the define does not exist. `'dev'`
 * rather than a fake version number — a script that prints a version it invented is
 * worse than one that says it does not know.
 */
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

/**
 * The public MCP endpoint.
 *
 * Lives here rather than beside the page that documents it, because two callers
 * need the same string — `McpSettings` and the onboarding step — and one settings
 * screen importing from another is how a shared constant ends up with two copies.
 */
export const MCP_ENDPOINT = (() => {
    const env = (import.meta as unknown as { env?: Record<string, string> }).env;
    const origin = env?.VITE_API_ORIGIN?.replace(/\/+$/, '');
    return origin ? `${origin}/mcp` : typeof location !== 'undefined' ? `${location.origin}/mcp` : '/mcp';
})();

export type AppTheme = 'light' | 'dark' | 'system';

export type KeyColorPreset = 'pink' | 'blue' | 'lavender' | 'mint' | 'amber' | 'coral';

/**
 * M3 / Material You key colour.
 *   - Preset names ('pink', 'blue', 'lavender', 'mint', 'amber', 'coral')
 *   - 'dynamic' (Android 12+ Material You wallpaper accent, opt-in / off by default)
 *   - '#rrggbb' (arbitrary user-picked seed colour, available on all platforms)
 */
export type KeyColor = KeyColorPreset | 'dynamic' | `#${string}`;

export const KEY_COLOR_PRESETS: readonly { id: KeyColorPreset; seed: `#${string}` }[] = [
    { id: 'pink', seed: '#D85A83' },
    { id: 'blue', seed: '#2B9BD4' },
    { id: 'lavender', seed: '#7E57C2' },
    { id: 'mint', seed: '#26947A' },
    { id: 'amber', seed: '#C97A2B' },
    { id: 'coral', seed: '#D95D52' },
];

const PRESET_SET: ReadonlySet<string> = new Set(KEY_COLOR_PRESETS.map(p => p.id));
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** Guard for a stored or synced key colour value. Defaults to 'pink' (Material You off). */
export const normalizeKeyColor = (v: unknown): KeyColor => {
    if (typeof v !== 'string') return 'pink';
    const trimmed = v.trim();
    if (trimmed === 'dynamic' || PRESET_SET.has(trimmed)) return trimmed as KeyColor;
    if (HEX_COLOR_RE.test(trimmed)) return trimmed.toLowerCase() as `#${string}`;
    return 'pink';
};

/**
 * How the overview chart draws the primary series.
 *
 * 'line' is the continuous curve; '1d' is the candle (K线) view. '1h' was an
 * hourly option this build retired — `normalizeChartStyle` settles a stored or
 * synced '1h' onto the daily view rather than honouring it. The interval
 * actually drawn still coarsens on wide windows; the chart discloses what ran.
 * See `resolveCandleIntervalH` in utils/candles.ts.
 */
export type ChartStyle = 'line' | '1d';

/** Guard for a stored/synced value this build may not know. */
export const normalizeChartStyle = (v: unknown): ChartStyle =>
    v === '1d' || v === '1h' ? '1d' : 'line';
