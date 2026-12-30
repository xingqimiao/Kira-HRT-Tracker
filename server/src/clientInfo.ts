/**
 * Pure parser for client platform, version, OS, form factor, and device label.
 *
 * Used on two paths:
 *   1. Live requests (`http/credentials.ts` -> `touchSession`), where both
 *      `X-Kira-Client` and `User-Agent` are available.
 *   2. Historical `sessions` rows created before the structured columns existed,
 *      where only `sessions.user_agent` is stored.
 *
 * Privacy: never reads IPs, usernames, or account ids. Output values are strictly
 * bounded and normalized into coarse analytics buckets.
 */

export type ClientType = 'app' | 'pwa' | 'web' | 'other';
export type DeviceOs = 'Android' | 'iOS' | 'iPadOS' | 'Windows' | 'macOS' | 'Linux' | 'Other';
export type DeviceForm = 'phone' | 'tablet' | 'desktop' | 'other';

export interface ParsedClientInfo {
  clientType: ClientType;
  clientVersion: string | null;
  deviceOs: DeviceOs;
  deviceForm: DeviceForm;
  deviceModel: string | null;
  /** Backwards-compatible string for `sessions.user_agent` (shown in the user's device list). */
  sessionUserAgent: string | null;
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const NATIVE_CLIENT_RE = /^KiraHRT\/([^\s(]+)(?:\s*\(([^)]+)\))?/;
const WEB_CLIENT_RE = /^KiraWeb\/([^\s(]+)(?:\s*\(([^)]+)\))?/;

function cleanVersion(raw: string | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().replace(/^v/i, '').slice(0, 32);
  return SEMVER_RE.test(v) ? v : null;
}

function cleanToken(raw: string | null | undefined, maxLen = 64): string | null {
  if (!raw) return null;
  const s = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function extractAndroidModelFromUa(ua: string): string | null {
  const m =
    /Android[^;]*;\s*([^;)]+?)(?:\s+Build[/)]|\s*\))/.exec(ua) ||
    /Android[^;]*;\s*([^;)]+?)\)/.exec(ua);
  const token = cleanToken(m?.[1], 48);
  if (!token || /^(mobile|tablet|build|wv|k|linux|u)$/i.test(token)) return null;
  return token;
}

function detectBrowser(ua: string): string | null {
  if (/MicroMessenger/i.test(ua)) return 'WeChat';
  if (/QQBrowser|MQQBrowser/i.test(ua)) return 'QQ Browser';
  if (/Quark/i.test(ua)) return 'Quark';
  if (/Edg(?:A|iOS)?\//i.test(ua)) return 'Edge';
  if (/OPR\/|Opera/i.test(ua)) return 'Opera';
  if (/SamsungBrowser/i.test(ua)) return 'Samsung Internet';
  if (/Firefox\/|FxiOS\//i.test(ua)) return 'Firefox';
  if (/CriOS\/|Chrome\//i.test(ua)) return 'Chrome';
  if (/Safari\//i.test(ua)) return 'Safari';
  return null;
}

function detectOsAndForm(descriptor: string, ua: string): {
  os: DeviceOs;
  form: DeviceForm;
  model: string | null;
} {
  const src = descriptor || ua;

  // 1. iPad / iPadOS (check before iOS and macOS)
  if (/iPad/i.test(src)) {
    return { os: 'iPadOS', form: 'tablet', model: 'iPad' };
  }
  // 2. iPhone / iPod
  if (/iPhone|iPod/i.test(src)) {
    return { os: 'iOS', form: 'phone', model: /iPod/i.test(src) ? 'iPod' : 'iPhone' };
  }
  // 3. Android (descriptor like "Android SM-S918B" or raw UA)
  if (/Android/i.test(src) || /Android/i.test(ua)) {
    const descMatch = /^Android\s+(.+)$/i.exec(descriptor);
    let rawModel = cleanToken(descMatch?.[1], 48);
    if (!rawModel || /^(mobile|tablet|k)$/i.test(rawModel)) {
      rawModel = extractAndroidModelFromUa(ua);
    }
    const isTablet =
      /tablet|pad\b|sm-t|sm-x|mi pad|redmi pad|huawei.*pad|lenovo tab|pixel tablet/i.test(
        `${rawModel ?? ''} ${ua}`,
      ) || (/Android/i.test(ua) && !/Mobile/i.test(ua) && /Mozilla\//i.test(ua));
    return {
      os: 'Android',
      form: isTablet ? 'tablet' : 'phone',
      model: rawModel ? `Android ${rawModel}` : isTablet ? 'Android Tablet' : 'Android Phone',
    };
  }
  // 4. Desktop OSes
  const browser = detectBrowser(ua);
  if (/Windows/i.test(src) || /Windows NT/i.test(ua)) {
    return { os: 'Windows', form: 'desktop', model: browser ? `Windows · ${browser}` : 'Windows' };
  }
  if (/macOS|Macintosh|Mac OS X/i.test(src) || /Macintosh|Mac OS X/i.test(ua)) {
    return { os: 'macOS', form: 'desktop', model: browser ? `macOS · ${browser}` : 'macOS' };
  }
  if (/Linux|CrOS/i.test(src) || /Linux|CrOS/i.test(ua)) {
    const label = /CrOS/i.test(ua) ? 'ChromeOS' : 'Linux';
    return { os: 'Linux', form: 'desktop', model: browser ? `${label} · ${browser}` : label };
  }
  return { os: 'Other', form: 'other', model: browser };
}

/**
 * Parse `X-Kira-Client` and `User-Agent` into structured analytics fields.
 */
export function parseClientInfo(
  kiraClientHeader: string | null | undefined,
  userAgentHeader: string | null | undefined,
): ParsedClientInfo {
  const kira = cleanToken(kiraClientHeader, 200) ?? '';
  const ua = cleanToken(userAgentHeader, 200) ?? '';

  // Case 1: Native App (`KiraHRT/2.7.1 (Android SM-S918B)`)
  const nativeMatch = NATIVE_CLIENT_RE.exec(kira) ?? (!kira ? NATIVE_CLIENT_RE.exec(ua) : null);
  if (nativeMatch) {
    const version = cleanVersion(nativeMatch[1]);
    const descriptor = cleanToken(nativeMatch[2], 120) ?? '';
    const { os, form, model } = detectOsAndForm(descriptor, ua);
    return {
      clientType: 'app',
      clientVersion: version,
      deviceOs: os,
      deviceForm: form,
      deviceModel: model,
      sessionUserAgent: (kira || ua).slice(0, 200),
    };
  }

  // Case 2: Web / PWA (`KiraWeb/2.7.1 (PWA; iPhone)` or `KiraWeb/2.7.1 (Windows)`)
  const webMatch = WEB_CLIENT_RE.exec(kira);
  if (webMatch) {
    const version = cleanVersion(webMatch[1]);
    const rawMeta = cleanToken(webMatch[2], 120) ?? '';
    const parts = rawMeta.split(';').map((s) => s.trim()).filter(Boolean);
    const isPwa = parts.some((p) => /^pwa$/i.test(p));
    const descriptor = parts.filter((p) => !/^pwa$/i.test(p)).join(' ');
    const { os, form, model } = detectOsAndForm(descriptor, ua);
    return {
      clientType: isPwa ? 'pwa' : 'web',
      clientVersion: version,
      deviceOs: os,
      deviceForm: form,
      deviceModel: model,
      // Keep raw browser User-Agent for `sessions.user_agent` so the account device
      // list continues to display OS + browser accurately.
      sessionUserAgent: ua ? ua.slice(0, 200) : kira.slice(0, 200),
    };
  }

  // Case 3: Legacy browser or external client (no `X-Kira-Client` header)
  if (!ua) {
    return {
      clientType: 'other',
      clientVersion: null,
      deviceOs: 'Other',
      deviceForm: 'other',
      deviceModel: null,
      sessionUserAgent: null,
    };
  }

  const isAgent = /claude|chatgpt|openai|cursor|windsurf|mcp|curl|node|python|go-http/i.test(ua);
  if (isAgent) {
    const agent = /claude/i.test(ua)
      ? 'Claude'
      : /chatgpt|openai/i.test(ua)
        ? 'ChatGPT'
        : /cursor/i.test(ua)
          ? 'Cursor'
          : /windsurf/i.test(ua)
            ? 'Windsurf'
            : 'API / Agent';
    return {
      clientType: 'other',
      clientVersion: null,
      deviceOs: 'Other',
      deviceForm: 'other',
      deviceModel: agent,
      sessionUserAgent: ua.slice(0, 200),
    };
  }

  const { os, form, model } = detectOsAndForm('', ua);
  return {
    clientType: 'web',
    clientVersion: null,
    deviceOs: os,
    deviceForm: form,
    deviceModel: model,
    sessionUserAgent: ua.slice(0, 200),
  };
}
