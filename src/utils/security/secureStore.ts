import { secureStorage } from 'tauri-plugin-secure-storage-api';
import { isNativeApp } from '../native/platform';
import { resetRecordKeyAlias } from './appLock';
import {
    isUnrecoverableKeyError,
    isValidRawKeyBase64,
    resolveRecordKey,
    type RecordKeyDeps,
} from './secureKeyRecovery';

export {
    isUnrecoverableKeyError,
    isValidRawKeyBase64,
    resolveRecordKey,
    type RecordKeyDeps,
};

const KEY_NAME = 'hrt-local-data-key';

/**
 * The five boot keys (app lock plan §8.4). They are the only values that stay
 * plaintext on Android, because they must be readable before the record key
 * exists: the theme and accent before the first paint, the language and vial
 * mode before the unlock screen, and `app-lock` to decide whether that screen
 * is needed at all.
 *
 * Everything else is encrypted. `app-onboarded` deliberately is not here — the
 * onboarding gate runs inside App, which only mounts after init.
 */
export const BOOT_KEYS: ReadonlySet<string> = new Set([
    'app-theme',
    'app-key-color',
    'hrt-lang',
    'hrt-mode',
    'app-lock',
]);

const isProtectedKey = (key: string): boolean => isNativeApp() && !BOOT_KEYS.has(key);

const cache = new Map<string, string>();
let dataKey: CryptoKey | null = null;
let ready = false;
const pendingWrites = new Set<Promise<unknown>>();
const writeRevision = new Map<string, number>();
const nextWriteRevision = (key: string): number => {
    const next = (writeRevision.get(key) ?? 0) + 1;
    writeRevision.set(key, next);
    return next;
};

const b64 = (bytes: Uint8Array): string => {
    let out = '';
    for (const byte of bytes) out += String.fromCharCode(byte);
    return btoa(out);
};

const unb64 = (value: string): Uint8Array => {
    const raw = atob(value);
    return Uint8Array.from(raw, char => char.charCodeAt(0));
};

async function encrypt(value: string): Promise<string> {
    if (!dataKey) throw new Error('secure store is not initialized');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as unknown as BufferSource }, dataKey, new TextEncoder().encode(value));
    return JSON.stringify({ iv: b64(iv), data: b64(new Uint8Array(bytes)) });
}

/**
 * Open one stored value: the plaintext when there was no encryption, the plaintext
 * inside the envelope otherwise, and a throw when it *is* an envelope this device
 * cannot open.
 *
 * The old version went straight to `JSON.parse`, which threw on any legacy plaintext
 * that was not JSON shaped — a session token (`ks_…`), an enum value like `mipd`,
 * a bare number. `hydrateRecords` caught the throw and treated the value as
 * unreadable, so upgrading signed the user out and left the plaintext in
 * localStorage, contradicting the "everything but the five boot keys is encrypted"
 * promise. Only a `{iv,data}` pair is an envelope; anything else is plaintext by
 * definition.
 */
async function decrypt(value: string): Promise<string> {
    if (!dataKey) throw new Error('secure store is not initialized');
    let envelope: unknown;
    try {
        envelope = JSON.parse(value);
    } catch {
        return value;
    }
    if (!envelope || typeof envelope !== 'object') return value;
    const { iv, data } = envelope as { iv?: unknown; data?: unknown };
    if (typeof iv !== 'string' || typeof data !== 'string' || !iv || !data) return value;
    const bytes = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unb64(iv) as unknown as BufferSource },
        dataKey,
        unb64(data) as unknown as BufferSource,
    );
    return new TextDecoder().decode(bytes);
}

/**
 * Decrypt every protected value into the synchronous cache, and rewrite anything
 * still stored as plaintext.
 *
 * This is also the upgrade path for a device coming from a build where only the
 * record keys were encrypted: `isProtectedKey` is now "everything that is not a
 * boot key", so tokens, plans, reminders and settings are picked up and rewritten
 * here on the first launch, without a separate migration script.
 */
/** Whether a stored string is this store's ciphertext envelope. */
function isEnvelope(value: string): boolean {
    try {
        const parsed = JSON.parse(value) as { iv?: unknown; data?: unknown } | null;
        return Boolean(parsed && typeof parsed === 'object'
            && typeof (parsed as { iv?: unknown }).iv === 'string'
            && typeof (parsed as { data?: unknown }).data === 'string');
    } catch {
        return false;
    }
}

async function hydrateRecords(): Promise<void> {
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !isProtectedKey(key)) continue;
        const rawValue = localStorage.getItem(key);
        if (rawValue === null) continue;
        let plain: string;
        try {
            plain = await decrypt(rawValue);
        } catch {
            // Ciphertext from a key this device no longer holds (a reset, a restored
            // backup, a regenerated K). It cannot be read, but one unreadable value
            // must not stop the app from starting; the owner treats it as absent.
            // Record keys are namespaced per account, so this does not silently mix
            // two accounts' data.
            continue;
        }
        cache.set(key, plain);
        // Rewrite anything that is not this device's envelope yet. Testing
        // `plain === raw` was what broke the non-JSON case: it only matched when
        // decrypt returned its input, which the old `JSON.parse` threw before
        // reaching. The test is on the stored form now, so a bare token or a JSON
        // array is rewritten exactly like JSON-shaped plaintext.
        if (!isEnvelope(rawValue)) {
            localStorage.setItem(key, await encrypt(plain));
        }
    }
}

/**
 * Set when a launch found ciphertext this device holds no key for, and recovered by
 * issuing a fresh key. Read once by the overview so the reader is told why their
 * records are empty instead of finding an app that looks wiped.
 *
 * In memory on purpose: the condition is a fact about *this* launch. The next one
 * finds a working key and has nothing to report.
 */
let recoveredFromMissingKey = false;

/** True exactly once, on the launch that recovered from a missing key. */
export const consumeMissingKeyRecovery = (): boolean => {
    const recovered = recoveredFromMissingKey;
    recoveredFromMissingKey = false;
    return recovered;
};

/** Prepare the synchronous cache before React state initializers run. */
export async function initSecureStore(): Promise<void> {
    if (!isNativeApp() || ready) { ready = true; return; }
    if (!crypto.subtle) throw new Error('Web Crypto is unavailable in the Android WebView');
    const { key: stored, recovered } = await resolveRecordKey({
        getItem: () => secureStorage.getItem(KEY_NAME),
        setItem: (value) => secureStorage.setItem(KEY_NAME, value),
        removeItem: () => secureStorage.removeItem(KEY_NAME),
        resetAlias: resetRecordKeyAlias,
        generateKey: () => b64(crypto.getRandomValues(new Uint8Array(32))),
        hasProtectedLocalData: () => {
            for (let i = 0; i < localStorage.length; i += 1) {
                const key = localStorage.key(i);
                if (key && isProtectedKey(key) && localStorage.getItem(key) !== null) {
                    return true;
                }
            }
            return false;
        },
        sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    });
    if (recovered) recoveredFromMissingKey = true;
    dataKey = await crypto.subtle.importKey('raw', unb64(stored) as unknown as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    await hydrateRecords();
    ready = true;
}

/**
 * The app-lock path: the record key arrived from the native Keystore after a
 * successful biometric prompt. Same K as before the lock was enabled — only the
 * wrapper around it changed — so every existing record opens unchanged.
 *
 * The old plugin entry is removed here rather than at enable time only: a crash
 * between "flag written" and "entry deleted" would otherwise leave a
 * no-authentication copy of K in the app sandbox, which is exactly the bypass
 * the lock exists to close.
 */
export async function initSecureStoreWithKey(storedBase64: string): Promise<void> {
    if (ready) return;
    if (!isNativeApp()) { ready = true; return; }
    if (!crypto.subtle) throw new Error('Web Crypto is unavailable in the Android WebView');
    dataKey = await crypto.subtle.importKey('raw', unb64(storedBase64) as unknown as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    await hydrateRecords();
    try {
        await secureStorage.removeItem(KEY_NAME);
    } catch {
        // Best-effort: the lock still works; this only removes the old bypass copy.
    }
    ready = true;
}

export const isSecureStoreReady = (): boolean => ready;

/** The raw K, for the enable flow: native needs it to wrap it under the Keystore key. */
export const readDataKeyBase64 = (): Promise<string | null> => secureStorage.getItem(KEY_NAME);

/** Used when the lock is turned off: restore the entry the plugin reads on boot. */
export const writeDataKeyBase64 = (value: string): Promise<void> => secureStorage.setItem(KEY_NAME, value);

export const removeDataKeyBase64 = (): Promise<void> => secureStorage.removeItem(KEY_NAME);

export function get(key: string): string | null {
    if (!isProtectedKey(key)) return localStorage.getItem(key);
    return cache.get(key) ?? null;
}

export function set(key: string, value: string): void {
    const revision = nextWriteRevision(key);
    if (!isProtectedKey(key)) { localStorage.setItem(key, value); return; }
    cache.set(key, value);
    const write = encrypt(value)
        .then(envelope => {
            if (writeRevision.get(key) === revision) localStorage.setItem(key, envelope);
        })
        .catch(error => { console.error('[secure-store] write failed', key, error); });
    pendingWrites.add(write);
    void write.finally(() => pendingWrites.delete(write));
}

/** Persist before publishing a value when later writes depend on it. */
export async function setDurably(key: string, value: string): Promise<void> {
    const revision = nextWriteRevision(key);
    if (!isProtectedKey(key)) { localStorage.setItem(key, value); return; }
    await flushSecureStore();
    const envelope = await encrypt(value);
    if (writeRevision.get(key) !== revision) throw new Error('secure store value changed during write');
    localStorage.setItem(key, envelope);
    cache.set(key, value);
}

export function remove(key: string): void {
    nextWriteRevision(key);
    if (!isProtectedKey(key)) { localStorage.removeItem(key); return; }
    cache.delete(key);
    localStorage.removeItem(key);
}

/**
 * Forget every value this device stored for the signed-in account.
 *
 * The web build keeps records in localStorage by design (offline use, and the next
 * sign-in on the same browser is expected to find them). That design has a cost on a
 * shared browser: anyone who opens DevTools reads the previous user's history. So
 * "sign out" keeps them — the default — and "sign out and clear this device" calls
 * this.
 *
 * What goes: every account-namespaced key (`hrt-u…`), the medication plan, the share
 * keys that can re-seal a live link, the push token and the pending-unregister
 * record, and the legacy free-text reminder list. What stays: the five boot keys
 * (theme, language, lock flag) — clearing them would reset the device's appearance
 * for no privacy gain — plus the reminder bookkeeping explained below.
 */
const REMINDER_BOOKKEEPING_KEYS: ReadonlySet<string> = new Set([
  'hrt-med-plan-migrated',
  'hrt-med-plan-metadata-migrated',
  'hrt-med-plan-notification-ids',
  'hrt-med-plan-notify-off',
  'hrt-med-plan-notified-v1',
  'hrt-exact-alarm-prompted',
]);

export const LOCAL_OWNER_KEY = 'hrt-local-owner';

/**
 * Copy the signed-in account's records into the signed-out (`hrt-*`) namespace
 * before dropping the session, so signing out keeps the user's records visible
 * locally instead of presenting an empty app.
 *
 * Tags the local copy with `hrt-local-owner` so a *different* account signing
 * in on this browser later will never adopt the previous user's records.
 */
export async function preserveAccountDataLocally(userId: string): Promise<void> {
  if (!userId) return;
  await flushSecureStore();
  const prefix = `hrt-u${userId}-`;
  const summaryKey = `${prefix}summary`;
  const copies: [string, string][] = [];
  const keys = new Set<string>();
  for (let i = 0; i < localStorage.length; i += 1) {
    const k = localStorage.key(i);
    if (k) keys.add(k);
  }
  for (const k of cache.keys()) keys.add(k);
  for (const key of keys) {
    if (!key.startsWith(prefix) || key === summaryKey) continue;
    const value = get(key);
    if (value === null) continue;
    copies.push([`hrt-${key.slice(prefix.length)}`, value]);
  }
  for (const [localKey, value] of copies) {
    set(localKey, value);
  }
  set(LOCAL_OWNER_KEY, userId);
  await flushSecureStore();
}

const EXTRA_WIPE_KEYS: ReadonlySet<string> = new Set([
  'hrt_core_token',
  'hrt_core_user',
  'hrt_core_device_pass',
  'hrt_core_keep',
  'app-gel-products',
  'app-settings-at',
  'app-chart-style',
  'app-reading-decimals',
  'app-hide-aa',
  'app-auto-backup',
  LOCAL_OWNER_KEY,
]);

export async function clearAccountData(): Promise<void> {
  // Land any ciphertext still on the microtask queue first: `set` writes
  // asynchronously, and a write that resolved after this loop would put a key back
  // that the user just asked to delete.
  await flushSecureStore();
  const allKeys = new Set<string>();
  for (let i = 0; i < localStorage.length; i += 1) {
    const k = localStorage.key(i);
    if (k) allKeys.add(k);
  }
  for (const k of cache.keys()) allKeys.add(k);

  const doomed: string[] = [];
  for (const key of allKeys) {
    if (BOOT_KEYS.has(key) || REMINDER_BOOKKEEPING_KEYS.has(key)) continue;
    if (
      key.startsWith('hrt-u')
      || key.startsWith('hrt-')
      || key.startsWith('avatar-cache-v1:')
      || EXTRA_WIPE_KEYS.has(key)
    ) {
      doomed.push(key);
    }
  }
  for (const key of doomed) {
    nextWriteRevision(key);
    cache.delete(key);
    localStorage.removeItem(key);
  }
}

export async function clearLocalCache(): Promise<number> {
  await flushSecureStore();
  const allKeys = new Set<string>();
  for (let i = 0; i < localStorage.length; i += 1) {
    const k = localStorage.key(i);
    if (k) allKeys.add(k);
  }
  for (const k of cache.keys()) allKeys.add(k);

  let removed = 0;
  for (const key of allKeys) {
    if (key.startsWith('avatar-cache-v1:') || key === 'hrt-push-unregister-pending') {
      nextWriteRevision(key);
      cache.delete(key);
      localStorage.removeItem(key);
      removed += 1;
    }
  }
  return removed;
}

export interface LocalStorageOwnerSummary {
  /** 'local' for signed-out / anonymous storage, or a signed-in userId. */
  owner: string;
  /** When owner === 'local' and preserved from a signed-out account, that account's userId. */
  preservedFromUserId?: string;
  bytes: number;
  keyCount: number;
  doseCount: number;
  labCount: number;
}

export interface LocalStorageSummary {
  recordBytes: number;
  cacheBytes: number;
  totalBytes: number;
  recordKeyCount: number;
  cacheKeyCount: number;
  owners: LocalStorageOwnerSummary[];
}

const OWNER_NAMES_KEY = 'hrt-owner-names';
const UUID_OWNER_RE = /^hrt-u([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i;
const KNOWN_OWNER_SUFFIX_RE = /^hrt-u(.+?)-(?:masc-)?(events|lab-results|dose-templates|quick-doses|journal|deletions|weight|pk-params|cal-method|cal-history-mode|cal-route-isolation|aa-chart|hrt-start|recheck-intervals|ocr-model-tier|pk-engine|weight-at|pk-params-at|med-plan|med-plan-at|med-plan-cleared-at|hrt-milestone|recheck-dismissed|last-known-timezone|analyte-backfill)$/;

export function rememberOwnerUsername(userId: string, username: string): void {
  if (!userId || !username) return;
  try {
    const raw = get(OWNER_NAMES_KEY);
    const map: Record<string, string> = raw ? JSON.parse(raw) : {};
    if (map[userId] === username) return;
    map[userId] = username;
    set(OWNER_NAMES_KEY, JSON.stringify(map));
  } catch {
    // ignore malformed cache
  }
}

export function getOwnerUsername(userId: string): string | null {
  if (!userId) return null;
  try {
    const raw = get(OWNER_NAMES_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, unknown>;
    const name = map[userId];
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

function ownerOfRecordKey(key: string): string | null {
  if (key === OWNER_NAMES_KEY) return null;
  const uuidMatch = UUID_OWNER_RE.exec(key);
  if (uuidMatch) return uuidMatch[1];
  const m = KNOWN_OWNER_SUFFIX_RE.exec(key);
  if (m) return m[1];
  if (key.startsWith('hrt-u')) {
    const rest = key.slice(5);
    const dash = rest.indexOf('-');
    return dash > 0 ? rest.slice(0, dash) : 'local';
  }
  if (key.startsWith('hrt-') && key !== LOCAL_OWNER_KEY) return 'local';
  return null;
}

function countJsonArray(key: string): number {
  try {
    const raw = get(key);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

export async function clearOwnerLocalData(owner: string): Promise<number> {
  await flushSecureStore();
  const allKeys = new Set<string>();
  for (let i = 0; i < localStorage.length; i += 1) {
    const k = localStorage.key(i);
    if (k) allKeys.add(k);
  }
  for (const k of cache.keys()) allKeys.add(k);

  let removed = 0;
  for (const key of allKeys) {
    if (BOOT_KEYS.has(key) || REMINDER_BOOKKEEPING_KEYS.has(key)) continue;
    if (key.startsWith('avatar-cache-v1:') || key === 'hrt-push-unregister-pending') continue;
    const keyOwner = ownerOfRecordKey(key);
    const match = owner === 'local'
      ? (keyOwner === 'local' || key === LOCAL_OWNER_KEY)
      : keyOwner === owner;
    if (!match) continue;
    nextWriteRevision(key);
    cache.delete(key);
    localStorage.removeItem(key);
    removed += 1;
  }
  return removed;
}

export function getLocalStorageSummary(activeOwner = 'local'): LocalStorageSummary {
  let recordBytes = 0;
  let cacheBytes = 0;
  let recordKeyCount = 0;
  let cacheKeyCount = 0;
  const byOwner = new Map<string, { bytes: number; keyCount: number }>();

  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (!key || BOOT_KEYS.has(key) || REMINDER_BOOKKEEPING_KEYS.has(key)) continue;
    const val = localStorage.getItem(key) ?? '';
    const bytes = (key.length + val.length) * 2;
    if (key.startsWith('avatar-cache-v1:') || key === 'hrt-push-unregister-pending') {
      cacheBytes += bytes;
      cacheKeyCount += 1;
    } else if (key.startsWith('hrt-u') || key.startsWith('hrt-') || EXTRA_WIPE_KEYS.has(key)) {
      recordBytes += bytes;
      recordKeyCount += 1;
      const owner = ownerOfRecordKey(key);
      if (owner) {
        const cur = byOwner.get(owner) ?? { bytes: 0, keyCount: 0 };
        cur.bytes += bytes;
        cur.keyCount += 1;
        byOwner.set(owner, cur);
      }
    }
  }

  // Always include the currently active owner so the user sees their own bucket even at 0 B.
  if (!byOwner.has(activeOwner)) {
    byOwner.set(activeOwner, { bytes: 0, keyCount: 0 });
  }

  const preservedFromUserId = get(LOCAL_OWNER_KEY) || undefined;
  const owners: LocalStorageOwnerSummary[] = [...byOwner.entries()].map(([owner, stat]) => {
    const prefix = owner === 'local' ? 'hrt-' : `hrt-u${owner}-`;
    const doseCount = countJsonArray(`${prefix}events`) + countJsonArray(`${prefix}masc-events`);
    const labCount = countJsonArray(`${prefix}lab-results`) + countJsonArray(`${prefix}masc-lab-results`);
    return {
      owner,
      ...(owner === 'local' && preservedFromUserId ? { preservedFromUserId } : {}),
      bytes: stat.bytes,
      keyCount: stat.keyCount,
      doseCount,
      labCount,
    };
  });

  owners.sort((a, b) => {
    if (a.owner === activeOwner) return -1;
    if (b.owner === activeOwner) return 1;
    if (a.owner === 'local') return -1;
    if (b.owner === 'local') return 1;
    return b.bytes - a.bytes;
  });

  return {
    recordBytes,
    cacheBytes,
    totalBytes: recordBytes + cacheBytes,
    recordKeyCount,
    cacheKeyCount,
    owners,
  };
}

/**
 * Wait for the asynchronous ciphertext writes to land.
 *
 * `set` returns before the record is on disk (the AES-GCM encrypt is async, the
 * read is synchronous). That is fine for a dose edit, but not for the session
 * token: killing the app in the window right after sign-in would sign the user
 * out on the next launch. Sign-in awaits this.
 */
export async function flushSecureStore(): Promise<void> {
    while (pendingWrites.size > 0) {
        await Promise.allSettled([...pendingWrites]);
    }
}
