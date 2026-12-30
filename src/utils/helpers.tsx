import { Syringe, Pill, Droplet, Sticker, X, FlaskConical, Atom, Shield, Hexagon, Orbit, Dna, Shell } from '../icons';
import Icon from '../components/Icon';
import { Route, DoseEvent, Ester, getBioavailabilityMultiplier, getToE2Factor, ExtraKey } from '../../logic';
import type { Lang } from '../i18n/types';

export const LOCALE_MAP: Record<Lang, string> = {
    'zh': 'zh-CN',
    'zh-TW': 'zh-TW',
    'yue': 'zh-HK',
    'en': 'en-US',
    'ja': 'ja-JP',
    'ko': 'ko-KR',
    'tr': 'tr-TR',
};

export const formatDate = (date: Date, lang: Lang, timeZone?: string) => {
    return date.toLocaleDateString(LOCALE_MAP[lang] || 'en-US', { month: 'short', day: 'numeric', timeZone });
};

/**
 * `formatDate` plus the year, for a date that has to stand on its own instead of
 * borrowing context from its neighbours: a list section heading, a table cell.
 * `formatDate` stays year-less because it also labels the chart's x-axis, where
 * the surrounding ticks imply the year and twice-as-wide labels would overlap.
 *
 * A factory because `toLocaleDateString` rebuilds an ICU formatter every call:
 * over a few thousand events, ~900ms against ~20ms for one reused formatter.
 *
 * The NaN check is what keeps this total. `toLocaleDateString` returns "Invalid
 * Date" for an unrepresentable date; `Intl.DateTimeFormat` throws instead, and
 * the caller runs inside a `useMemo` in the render body, so an unguarded throw
 * is not one spoiled heading but the whole app replaced by the error boundary.
 * Such a record needs no devtools: batch add multiplies an unbounded interval
 * into `timeH`. Returning the old string leaves that case rendering as it did.
 */
export const createDayLabelFormatter = (lang: Lang, timeZone?: string) => {
    const fmt = new Intl.DateTimeFormat(LOCALE_MAP[lang] || 'en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone });
    return (date: Date): string => Number.isNaN(date.getTime()) ? 'Invalid Date' : fmt.format(date);
};

/**
 * Which local calendar day a moment falls on, as "YYYY-MM-DD": the identity
 * behind a heading, never the heading itself.
 *
 * The dose history used to group by the rendered label, which carries no year,
 * so a dose on 2025-08-27 and one on 2026-08-27 collapsed under a single
 * "8月27日" (#69). With the key split off, shortening the heading can no longer
 * merge records, and switching language no longer re-partitions the list.
 *
 * Local fields rather than `toISOString()`, which reports the UTC day and would
 * file a 01:00 dose under the day before anywhere east of Greenwich. This and
 * the label above must keep agreeing on the day, so neither takes a `timeZone`.
 * An unrepresentable date yields one stable key instead of throwing, collecting
 * those records into a single section as the old "Invalid Date" bucket did.
 */
export const toDayKey = (date: Date): string =>
    `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/**
 * `HH:MM` for a cutoff in minutes past midnight, shared by the settings row
 * that sets it and the intro step that introduces it.
 */
export const formatDoseDayCutoff = (minutes: number): string =>
    `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/**
 * "3h ago", in the reader's language.
 *
 * Three pages grew their own copy of this and two of them hardcoded English,
 * so a translated label ended up sitting next to an untranslated time on the
 * same line. `nowSec` is passed in rather than read here so a list of rows all
 * measure against one instant.
 */
export const formatRelative = (unixSec: number, nowSec: number, t: (k: string) => string): string => {
    const diff = Math.max(0, nowSec - unixSec);
    if (diff < 60) return t('time.just_now');
    if (diff < 3600) return t('time.minutes').replace('{n}', String(Math.floor(diff / 60)));
    if (diff < 86400) return t('time.hours').replace('{n}', String(Math.floor(diff / 3600)));
    return t('time.days').replace('{n}', String(Math.floor(diff / 86400)));
};

/**
 * The same relative time, split so the caller can style the number apart from
 * its words: `{ value: '18', unit: '天前' }`. Every one of the app's seven
 * locales puts `{n}` first in the template, so the unit is the text after it.
 *
 * Returns null for "just now", which has no number — the caller renders the
 * whole phrase itself in that case.
 */
export const formatRelativeParts = (
    unixSec: number,
    nowSec: number,
    t: (k: string) => string,
): { value: string; unit: string } | null => {
    const diff = Math.max(0, nowSec - unixSec);
    const split = (template: string, n: number): { value: string; unit: string } | null => {
        const marker = template.indexOf('{n}');
        if (marker < 0) return null;
        return { value: String(n), unit: template.slice(marker + 3).trim() };
    };
    if (diff < 60) return null;
    if (diff < 3600) return split(t('time.minutes'), Math.floor(diff / 60));
    if (diff < 86400) return split(t('time.hours'), Math.floor(diff / 3600));
    return split(t('time.days'), Math.floor(diff / 86400));
};

// No locale: `hour12: false` with two-digit fields renders "14:05" identically
// in all seven of the app's locales, so threading `lang` through here would
// change three call sites and no pixels.
export const formatTime = (date: Date, timeZone?: string) => {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone });
};

const iconMuted = "w-5 h-5 text-[var(--color-m3-on-surface-variant)] ";

export const getRouteIcon = (route: Route) => {
    switch (route) {
        case Route.injection: return <Icon icon={Syringe} className={iconMuted} />;
        case Route.oral: return <Icon icon={Pill} className={iconMuted} />;
        case Route.sublingual: return <Icon icon={Pill} className={iconMuted} />;
        case Route.gel: return <Icon icon={Droplet} className={iconMuted} />;
        case Route.patchApply: return <Icon icon={Sticker} className={iconMuted} />;
        case Route.patchRemove: return <Icon icon={X} className={iconMuted} />;
        case Route.nasal: return <Icon icon={Droplet} className={iconMuted} />;
        case Route.pellet: return <Icon icon={Syringe} className={iconMuted} />;
    }
};

export const getEsterIcon = (ester: Ester) => {
    switch (ester) {
        case Ester.E2: return <Icon icon={Atom} className={iconMuted} />;
        case Ester.CPA: return <Icon icon={Shield} className={iconMuted} />;
        case Ester.EV: return <Icon icon={Shell} className={iconMuted} />;
        case Ester.EB: return <Icon icon={Hexagon} className={iconMuted} />;
        case Ester.EC: return <Icon icon={Orbit} className={iconMuted} />;
        case Ester.EN: return <Icon icon={Dna} className={iconMuted} />;
        case Ester.EU: return <Icon icon={FlaskConical} className={iconMuted} />;
        // Share CPA's shield: all three are anti-androgens, and the icon is the one
        // place the timeline says what class of drug a record is without a tooltip.
        case Ester.SPIRO: return <Icon icon={Shield} className={iconMuted} />;
        case Ester.BICAL: return <Icon icon={Shield} className={iconMuted} />;
        default: return <Icon icon={FlaskConical} className={iconMuted} />;
    }
};

export const getBioDoseMG = (event: DoseEvent) => {
    const multiplier = getBioavailabilityMultiplier(event.route, event.ester, event.extras || {});
    return multiplier * event.doseMG;
};

export const getRawDoseMG = (event: DoseEvent) => {
    if (event.route === Route.patchRemove) return null;
    if (event.extras[ExtraKey.releaseRateUGPerDay]) return null;
    const factor = getToE2Factor(event.ester);
    if (!factor) return event.doseMG;
    return event.doseMG / factor;
};
