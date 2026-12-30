import { APP_VERSION } from '../constants';
import { apiEndpoint, apiFetch } from '../services/apiClient';
import { isNativeApp } from './native/platform';
import { get as secureGet, set as secureSet } from './security/secureStore';

export type AnnouncementKind = 'general' | 'privacy' | 'maintenance';

export interface AnnouncementItem {
    id: string;
    kind: AnnouncementKind;
    title: string;
    body: string;
    action_label: string | null;
    action_url: string | null;
    min_version: string | null;
    max_version: string | null;
    platforms: string[] | null;
    langs: string[] | null;
    dismissible: boolean;
    priority: number;
    starts_at: string | null;
    expires_at: string | null;
    created_at: string;
}

const DISMISSED_KEY = 'app-dismissed-announcements';
const MAX_DISMISSED_IDS = 50;

function compareSemver(a: string, b: string): number {
    const parse = (v: string) =>
        v.trim().replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0);
    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < 3; i++) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
}

function currentPlatform(): 'app' | 'pwa' | 'web' {
    if (isNativeApp()) return 'app';
    if (typeof window !== 'undefined') {
        try {
            if (window.matchMedia?.('(display-mode: standalone)')?.matches) return 'pwa';
        } catch { /* ignore */ }
        if ((navigator as unknown as { standalone?: boolean }).standalone === true) return 'pwa';
    }
    return 'web';
}

function readDismissed(): string[] {
    try {
        const raw = secureGet(DISMISSED_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
        return [];
    }
}

export function dismissAnnouncement(id: string): void {
    const next = [...readDismissed().filter(x => x !== id), id].slice(-MAX_DISMISSED_IDS);
    try {
        secureSet(DISMISSED_KEY, JSON.stringify(next));
    } catch { /* private mode */ }
}

export function matchesAnnouncement(item: AnnouncementItem, lang: string): boolean {
    const platform = currentPlatform();
    if (Array.isArray(item.platforms) && item.platforms.length > 0 && !item.platforms.includes(platform)) {
        return false;
    }
    if (Array.isArray(item.langs) && item.langs.length > 0 && !item.langs.includes(lang)) {
        return false;
    }
    const ver = APP_VERSION.replace(/^v/i, '');
    if (item.min_version && compareSemver(ver, item.min_version) < 0) return false;
    if (item.max_version && compareSemver(ver, item.max_version) > 0) return false;
    return true;
}

export function safeAnnouncementUrl(raw: string | null | undefined): string | null {
    if (!raw) return null;
    try {
        const parsed = new URL(raw.trim());
        return parsed.protocol === 'https:' ? parsed.toString() : null;
    } catch {
        return null;
    }
}

export async function fetchPendingAnnouncement(lang: string): Promise<AnnouncementItem | null> {
    try {
        const res = await apiFetch(apiEndpoint('/announcements'), { method: 'GET' });
        if (!res.ok) return null;
        const data = await res.json() as { ok?: boolean; announcements?: AnnouncementItem[] };
        if (!Array.isArray(data.announcements)) return null;
        const dismissed = new Set(readDismissed());
        for (const item of data.announcements) {
            if (!item || typeof item.id !== 'string' || dismissed.has(item.id)) continue;
            if (matchesAnnouncement(item, lang)) return item;
        }
        return null;
    } catch {
        return null;
    }
}
