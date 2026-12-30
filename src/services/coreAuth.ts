import { get as secureGet, set as secureSet, remove as secureRemove } from '../utils/security/secureStore';
/**
 * Client for the Application Core's authentication API.
 *
 * Separate from `services/auth.ts`, which speaks to the legacy Worker API
 * (session list, admin). The Core has a different model — a password, and a data
 * key the server unwraps per session — so mixing the two into one module would hide
 * which backend each call reaches, and they are reached at different origins.
 *
 * Paths here are relative to the service mount (`VITE_API_ORIGIN` already includes
 * the `/hrt` prefix in production), so `apiEndpoint('/auth/login')` resolves to
 * `https://api.kiramyao.com/hrt/auth/login`.
 *
 * The error handling is the load-bearing part, because two failure modes look
 * alike over HTTP and need different UI:
 *
 *   - **`locked`** (429 / account lockout) — stop retrying, tell the user to wait.
 *   - **`invalid credentials`** — indistinguishable on purpose, so the UI must not
 *     try to explain which part was wrong.
 */
import { apiEndpoint, apiFetch } from './apiClient';
import type { ApiCode, ApiErrorBody } from './apiCodes';

/** What the server is willing to say about a failure. */
export type CoreErrorKind =
  | 'invalid_credentials'
  | 'locked'
  | 'rate_limited'
  | 'unavailable'
  | 'not_configured'
  | 'username_taken'
  | 'network'
  | 'unknown';

/** The social sign-in providers this client speaks to. Both are the same flow. */
export type LoginProvider = 'x' | 'google';

/**
 * The provider's name as a reader sees it, for the copy that names one.
 *
 * One map rather than the literal sprinkled through three screens: the landing, the
 * sign-in form and the account rows all have to say the same word, and a provider
 * renamed in one place would otherwise disagree with the other two.
 */
export const PROVIDER_NAMES: Record<LoginProvider, string> = { x: 'X', google: 'Google' };

export class CoreAuthError extends Error {
  constructor(
    readonly kind: CoreErrorKind,
    message: string,
    readonly status: number | null = null,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'CoreAuthError';
  }

  /**
   * Whether the user can do something about it.
   */
  get isRecoverable(): boolean {
    return this.kind === 'invalid_credentials';
  }
}

/**
 * The codes this build acts on.
 *
 * Deliberately a subset: every other code is a real condition with no branch in
 * this client, and the server's `message` is the right thing to show for it. A
 * code that is missing *here* but present in `apiCodes.ts` lands in the default
 * arm below rather than becoming a compile error, which is what keeps an older web
 * build talking to a newer server.
 */
const KIND_BY_CODE = new Map<ApiCode, CoreErrorKind>([
  ['INVALID_CREDENTIALS', 'invalid_credentials'],
  ['LOCKED', 'locked'],
  ['RATE_LIMITED', 'rate_limited'],
  ['UNAVAILABLE', 'unavailable'],
  ['NOT_CONFIGURED', 'not_configured'],
  ['USERNAME_TAKEN', 'username_taken'],
]);

/** Codes already reported, so a poll that keeps failing does not spam the console. */
const warnedCodes = new Set<string>();

/**
 * Which kind a failure is.
 *
 * `code` wins when the server sends one; the prose fallback is for a self-hosted
 * server that predates the code contract and does not upgrade with this app. That
 * fallback must outlive this change — deleting it in the same release would break
 * exactly the deployments it exists for.
 */
function classify(body: ApiErrorBody | undefined, status: number): CoreErrorKind {
  const code = body?.code;
  if (typeof code === 'string' && code !== '') {
    const known = KIND_BY_CODE.get(code as ApiCode);
    if (known) return known;
    // A code this build does not know means the server is newer. Log it once: an
    // unreported new condition is how a branch silently stops being reachable.
    if (!warnedCodes.has(code)) {
      warnedCodes.add(code);
      console.warn(`[coreAuth] unrecognised API error code: ${code}`);
    }
    return 'unknown';
  }

  const raw = (body?.error ?? '').toLowerCase();
  if (raw.includes('too many failed attempts')) return 'locked';
  if (raw.includes('too many attempts')) return 'rate_limited';
  if (raw.includes('not configured')) return 'not_configured';
  // The one bind failure with a field to attach it to, so it must not arrive as
  // `unknown` and be shown as a generic error against the whole form.
  if (raw.includes('username_taken')) return 'username_taken';
  if (raw.includes('invalid credentials')) return 'invalid_credentials';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'unavailable';
  return 'unknown';
}

async function request<T>(
  path: string,
  init: RequestInit & { token?: string } = {},
): Promise<T> {
  const { token, ...rest } = init;
  let res: Response;
  try {
    res = await apiFetch(apiEndpoint(path), {
      ...rest,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(rest.headers ?? {}),
      },
    });
  } catch {
    // A transport failure, not a rejection: distinct so the UI can say "check your
    // connection" rather than "wrong password".
    throw new CoreAuthError('network', 'Could not reach the server', null);
  }

  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }

  if (!res.ok) {
    const failure = body as ApiErrorBody | undefined;
    const kind = classify(failure, res.status);
    // `message` is the contract; `error` is what a pre-code server sends. Both are
    // English prose, so either is a usable last resort for the UI.
    const message =
      (typeof failure?.message === 'string' && failure.message !== '' ? failure.message : undefined)
      ?? (typeof failure?.error === 'string' && failure.error !== '' ? failure.error : undefined)
      ?? `Request failed (${res.status})`;
    const retryHeader = Number(res.headers.get('Retry-After'));
    const retryAfterSeconds = Number.isFinite(retryHeader) && retryHeader > 0 ? Math.ceil(retryHeader) : null;
    throw new CoreAuthError(kind, message, res.status, retryAfterSeconds);
  }

  return body as T;
}

// ---------------------------------------------------------------------------
// Shapes returned by the server
// ---------------------------------------------------------------------------

export interface SessionResponse {
  userId: string;
  username: string;
  token: string;
}

export interface AccountSummary {
  createdAt: string | null;
  doseCount: number;
  labCount: number;
  xLinks: number;
  xLoginAvailable: boolean;
  /**
   * The account's avatar, for the account header — a URL on the API's own host,
   * re-serving the picture that was copied there at link/sign-in time. Null when no
   * provider left one.
   *
   * It is never the provider's own URL. The app is served with `img-src 'self' data:
   * blob:`, so a `pbs.twimg.com` or `lh3.googleusercontent.com` address would be
   * blocked by the browser — and hotlinking it would tell that provider every time this
   * page was opened, which is the request this whole arrangement exists to avoid.
   */
  avatarUrl: string | null;
}

export interface OAuthLink {
  /** Which provider this row is. Google sends no handle, and lately a picture. */
  provider: string;
  handle: string | null;
  /**
   * The URL the provider served the avatar from, recorded when it was copied.
   *
   * This is metadata, **not** something to render: the app's `img-src` forbids it, and
   * loading it would tell the provider every time this list was shown. What the row
   * draws comes from `proxiedAvatarUrl`.
   */
  avatarUrl: string | null;
  /**
   * Our own copy of *this provider's* avatar, or null when the copy failed.
   *
   * A URL on the API host, so it has to be fetched and turned into a data URL before
   * an `<img>` can show it — `img-src 'self' data: blob:` is what the app is served
   * with. `AccountSummary.avatarUrl` is the account's newest picture; this one is the
   * provider's own, because the same person is not the same image on X and Google.
   */
  proxiedAvatarUrl: string | null;
  linkedAt: string | null;
  lastLoginAt: string | null;
}

/**
 * What `GET /auth/login-methods` reports about how an account can be entered.
 *
 * `recoveryRisk` is the honest headline: one way in, and it is a social provider, so
 * losing that provider loses the account. It is also what makes the fallback-credential
 * screen worth offering before the server has to refuse anything.
 */
export interface LoginMethods {
  username: string | null;
  hasPassword: boolean;
  providers: string[];
  recoveryRisk: boolean;
  /** Every linked social account, when the server sends them alongside. */
  links: OAuthLink[];
}

/**
 * One agent token, as the server describes it.
 *
 * There is no `token` field and there never will be: the plaintext is shown once at
 * mint time and only its hash is stored, so the list is metadata by construction
 * rather than by choice. `expiresAt: null` means permanent, which is the default.
 */
export interface ApiToken {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/** One live unlock, as the account page's device list shows it. */
export interface SessionInfo {
  /** The handle for the newest unlock behind this row. */
  id: string;
  /** Every unlock behind this row, so revoking the row revokes all of them. */
  ids: string[];
  /** How many unlocks share this device. */
  sessions: number;
  current: boolean;
  createdAt: string | null;
  lastSeenAt: string | null;
  expiresAt: string | null;
  /** The raw user agent; the page turns it into a readable name. */
  userAgent: string | null;
  ip: string | null;
}

// ---------------------------------------------------------------------------
// Wire decoding: snake_case in, camelCase out, in one place
// ---------------------------------------------------------------------------

const toSession = (raw: any): SessionResponse => ({
  userId: raw.user_id,
  username: raw.username,
  token: raw.token,
});

/** One linked provider row, as both the X list and `login-methods` describe it. */
const toOAuthLink = (raw: any): OAuthLink => ({
  provider: String(raw.provider ?? ''),
  handle: raw.handle ?? null,
  avatarUrl: raw.avatarUrl ?? null,
  proxiedAvatarUrl: raw.proxiedAvatarUrl ?? null,
  linkedAt: raw.linkedAt ?? null,
  lastLoginAt: raw.lastLoginAt ?? null,
});

/**
 * Carry "keep me signed in" across a provider round trip.
 *
 * The box lives on the sign-in screen and leaving for X or Google unloads that screen,
 * so the choice has to be parked somewhere the landing route can read when it exchanges
 * the one-time code. It is a preference, not a credential — localStorage is the right
 * shelf — and it is cleared on read so a later sign-in does not inherit it.
 */
const KEEP_SIGNED_IN_KEY = 'hrt_core_keep';

function rememberKeepSignedIn(keep: boolean): void {
  try {
    if (keep) {
      secureSet(KEEP_SIGNED_IN_KEY, '1');
    } else {
      secureRemove(KEEP_SIGNED_IN_KEY);
    }
  } catch {
    // Private mode or a full quota: the sign-in still works, it just takes the
    // ordinary session. Not worth failing a login over.
  }
}

function takeKeepSignedIn(): boolean {
  try {
    const kept = secureGet(KEEP_SIGNED_IN_KEY) === '1';
    secureRemove(KEEP_SIGNED_IN_KEY);
    return kept;
  } catch {
    return false;
  }
}

const DEVICE_PASS_KEY = 'hrt_core_device_pass';

/**
 * The device pass: the server's record that this browser has signed in to this
 * account under its current password.
 *
 * It authenticates nothing — the password is still required — so it is not a
 * credential that needs the keystore. Its one job is to keep a stranger who
 * deliberately fails five sign-ins from locking the owner out. Keyed by account
 * name so one browser can hold passes for more than one account; a password change
 * retires the value server-side, and the next sign-in replaces it.
 */
function readDevicePass(username: string): string | null {
  try {
    const raw = secureGet(DEVICE_PASS_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, unknown> | null;
    const pass = map?.[username.toLowerCase()];
    return typeof pass === 'string' && pass.length > 0 ? pass : null;
  } catch {
    return null;
  }
}

function rememberDevicePass(username: string, pass: unknown): void {
  if (typeof pass !== 'string' || pass.length === 0) return;
  try {
    const raw = secureGet(DEVICE_PASS_KEY);
    const map = (raw ? (JSON.parse(raw) as Record<string, unknown> | null) : null) ?? {};
    secureSet(DEVICE_PASS_KEY, JSON.stringify({ ...map, [username.toLowerCase()]: pass }));
  } catch {
    // Private mode or a full quota: sign-in still works, the lockout exemption is
    // simply not remembered. Not worth failing a login over.
  }
}

const OAUTH_VERIFIER_KEY = 'hrt_oauth_verifier';

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createOAuthClientChallenge(): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  try { sessionStorage.setItem(OAUTH_VERIFIER_KEY, verifier); } catch { /* ignore */ }
  try { secureSet(OAUTH_VERIFIER_KEY, verifier); } catch { /* ignore */ }
  return toBase64Url(new Uint8Array(digest));
}

function takeOAuthClientVerifier(): string | undefined {
  let v: string | null = null;
  try {
    v = sessionStorage.getItem(OAUTH_VERIFIER_KEY);
    sessionStorage.removeItem(OAUTH_VERIFIER_KEY);
  } catch { /* ignore */ }
  try {
    if (!v) v = secureGet(OAUTH_VERIFIER_KEY);
    secureRemove(OAUTH_VERIFIER_KEY);
  } catch { /* ignore */ }
  return v || undefined;
}

export const coreAuth = {
  // --- Registration ---------------------------------------------------------

  /** Create an account. Returns a live session; there is no separate enrolment step. */
  async register(
    username: string,
    password: string,
    opts: { turnstileToken?: string; persistent?: boolean } = {},
  ): Promise<SessionResponse> {
    const raw = await request<any>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        ...(opts.turnstileToken ? { turnstile_token: opts.turnstileToken } : {}),
        ...(opts.persistent ? { persistent: true } : {}),
      }),
    });
    rememberDevicePass(username, raw?.device_pass);
    return toSession(raw);
  },

  // --- Sign-in -------------------------------------------------------------

  /**
   * Sign in with a username and password.
   *
   * `persistent` is the "keep me signed in" box: it asks the server for a session with
   * no expiry at all, which only the device list or a password change can end.
   */
  async login(
    username: string,
    password: string,
    opts: { persistent?: boolean } = {},
  ): Promise<SessionResponse> {
    const devicePass = readDevicePass(username);
    const raw = await request<any>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        ...(opts.persistent ? { persistent: true } : {}),
        ...(devicePass ? { device_pass: devicePass } : {}),
      }),
    });
    rememberDevicePass(username, raw?.device_pass);
    return toSession(raw);
  },

  async logout(token: string): Promise<void> {
    await request('/auth/logout', { method: 'POST', token, body: '{}' });
  },

  // --- Account -------------------------------------------------------------

  async summary(token: string): Promise<AccountSummary> {
    const raw = await request<any>('/auth/account', { token });
    return {
      createdAt: raw.created_at,
      doseCount: raw.dose_count,
      labCount: raw.lab_count,
      xLinks: raw.x_links,
      xLoginAvailable: raw.x_login_available,
      avatarUrl: raw.avatar_url ?? null,
    };
  },

  /** Change the password. Re-wraps the data key; records survive. */
  async changePassword(
    token: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    await request('/auth/password', {
      method: 'POST',
      token,
      body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
    });
  },

  /**
   * Delete the account and everything in it.
   *
   * Requires the password, so a stolen session is not enough.
   */
  async deleteAccount(
    token: string,
    password: string,
    opts: { reason?: string } = {},
  ): Promise<void> {
    await request('/auth/account/delete', {
      method: 'POST',
      token,
      body: JSON.stringify({
        password,
        ...(opts.reason ? { reason: opts.reason } : {}),
      }),
    });
  },

  // --- Social sign-in (X, Google) ------------------------------------------

  /**
   * Which social providers this instance has configured.
   *
   * An unreachable or unreadable `/health` means neither is, deliberately: a button
   * that cannot work is worse than no button, because the user blames themselves for
   * the failure. One request answers for both, since the app always asks about both.
   */
  async loginProviders(): Promise<{ x: boolean; google: boolean }> {
    try {
      const res = await apiFetch(apiEndpoint('/health'));
      const body = (await res.json()) as { x_login?: boolean; google_login?: boolean };
      return { x: body.x_login === true, google: body.google_login === true };
    } catch {
      return { x: false, google: false };
    }
  },

  /**
   * Start a provider authorization.
   *
   * Returns the URL to send the browser to. `purpose: 'link'` attaches a provider
   * account to the signed-in one and needs a token.
   *
   * `intent: 'register'` tells the server this start came from the sign-up screen, so
   * it asks for human verification before minting an authorization URL — that is the
   * path that can create an account. A plain sign-in sends no intent and is not
   * gated: for an account created through a provider, the provider *is* the only way
   * in, so a blocked challenge must not be able to lock someone out of their records.
   */
  async startOAuth(
    provider: LoginProvider,
    purpose: 'login' | 'link',
    opts: { token?: string; turnstileToken?: string; intent?: 'register'; persistent?: boolean; returnUri?: string } = {},
  ): Promise<{ authorizeUrl: string; state: string }> {
    if (purpose === 'login') rememberKeepSignedIn(Boolean(opts.persistent));
    const query = new URLSearchParams();
    if (purpose === 'link') query.set('purpose', 'link');
    if (opts.intent) query.set('intent', opts.intent);
    if (opts.turnstileToken) query.set('turnstile_token', opts.turnstileToken);
    if (opts.returnUri) query.set('return_uri', opts.returnUri);
    if (purpose === 'login') {
      const challenge = await createOAuthClientChallenge().catch(() => null);
      if (challenge) query.set('client_challenge', challenge);
    }
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const raw = await request<any>(
      `/auth/${provider}/start${suffix}`,
      opts.token ? { token: opts.token } : {},
    );
    return { authorizeUrl: raw.authorize_url, state: raw.state };
  },

  /**
   * Exchange the one-time code from a provider callback.
   *
   * Two outcomes: `token` set means a real session; `token: null` means the provider
   * proved identity but not entry, and the caller hands the user to the normal
   * password sign-in.
   */
  async exchangeOAuthCode(
    provider: LoginProvider,
    code: string,
    turnstileToken?: string,
  ): Promise<{ userId: string; username: string; token: string | null }> {
    // Reading the parked preference here is deliberate: this is the one call both
    // provider flows make, and it is the only moment the choice is still available.
    const clientVerifier = takeOAuthClientVerifier();
    const raw = await request<any>(`/auth/${provider}/exchange`, {
      method: 'POST',
      body: JSON.stringify({
        code,
        ...(takeKeepSignedIn() ? { persistent: true } : {}),
        ...(clientVerifier ? { client_verifier: clientVerifier } : {}),
        ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
      }),
    });
    return {
      userId: raw.user_id,
      username: raw.username,
      token: raw.token,
    };
  },

  async listXLinks(token: string): Promise<OAuthLink[]> {
    const raw = await request<any>('/auth/x/links', { token });
    // The Core serialises these itself (`listXLinks` maps its rows), so they arrive
    // camelCase — not as the `oauth_accounts` column names. Reading `l.avatar_url` here
    // yielded undefined for every field, which is why the account page showed a
    // generic glyph and "Invalid Date": nothing was ever populated to render.
    return ((raw.links ?? []) as any[]).map(toOAuthLink);
  },

  /**
   * How this account can be entered: a password, and each linked provider.
   *
   * Also the only place that reports `recovery_risk`, which is what the account page
   * needs in order to say "losing that provider would lose this account" *before* the
   * server has to refuse a record write.
   */
  async loginMethods(token: string): Promise<LoginMethods> {
    const raw = await request<any>('/auth/login-methods', { token });
    return {
      username: raw.username ?? null,
      hasPassword: raw.has_password === true,
      providers: Array.isArray(raw.providers) ? raw.providers.map(String) : [],
      recoveryRisk: raw.recovery_risk === true,
      links: Array.isArray(raw.accounts) ? raw.accounts.map(toOAuthLink) : [],
    };
  },

  /**
   * Bind a fallback account name and password to a session opened by a provider.
   *
   * The one call that makes an X- or Google-created account reachable without that
   * provider. Works on a session whose records are still refused, which is why it
   * cannot be behind the same gate as `/api/records`.
   */
  async bindCredentials(
    token: string,
    username: string,
    password: string,
  ): Promise<{ username: string }> {
    const raw = await request<{ username: string }>('/auth/credentials/bind', {
      method: 'POST',
      token,
      body: JSON.stringify({ username, password }),
    });
    return { username: raw.username };
  },

  /** Detach a provider. The server refuses this when it is the last way in. */
  async unlinkOAuth(token: string, provider: LoginProvider): Promise<void> {
    await request(`/auth/oauth/${provider}/unlink`, { method: 'POST', token, body: '{}' });
  },

  // --- Agent tokens ---------------------------------------------------------

  /**
   * Mint a token. The plaintext comes back here and only here.
   *
   * `name` is a label the user chooses so a stale token can be identified later —
   * "Claude Desktop", "my laptop". It has no security meaning.
   */
  async mintToken(token: string, name: string): Promise<{ token: string; name: string }> {
    const raw = await request<{ token: string; name: string }>('/api/tokens', {
      method: 'POST', token, body: JSON.stringify({ name }),
    });
    return raw;
  },

  async listTokens(token: string): Promise<ApiToken[]> {
    const raw = await request<{ tokens: ApiToken[] }>('/api/tokens', { token });
    return raw.tokens ?? [];
  },

  /** Rename a token. The name is a label only; the token's value never changes. */
  async renameToken(token: string, id: string, name: string): Promise<void> {
    await request(`/api/tokens/${id}`, { method: 'PATCH', token, body: JSON.stringify({ name }) });
  },

  async revokeToken(token: string, id: string): Promise<void> {
    await request(`/api/tokens/${id}`, { method: 'DELETE', token });
  },

  /**
   * The account's live unlocks, grouped by device, with the caller's own marked.
   *
   * Carries no token: the server names sessions by an opaque id so that revoking one is
   * possible without either side handling the credential itself.
   */
  async listSessions(token: string): Promise<SessionInfo[]> {
    const raw = await request<{ sessions?: any[] }>('/auth/sessions', { token });
    return (raw.sessions ?? []).map((s) => ({
      id: String(s.id),
      ids: Array.isArray(s.ids) ? s.ids.map(String) : [String(s.id)],
      sessions: typeof s.sessions === 'number' ? s.sessions : 1,
      current: s.current === true,
      createdAt: s.createdAt ?? null,
      lastSeenAt: s.lastSeenAt ?? null,
      expiresAt: s.expiresAt ?? null,
      userAgent: typeof s.userAgent === 'string' ? s.userAgent : null,
      ip: typeof s.ip === 'string' ? s.ip : null,
    }));
  },

  /** End every unlock behind one row of that list. */
  async revokeSessions(token: string, ids: string[]): Promise<number> {
    const raw = await request<{ revoked?: number }>('/auth/sessions/revoke', {
      method: 'POST',
      token,
      body: JSON.stringify({ ids }),
    });
    return typeof raw.revoked === 'number' ? raw.revoked : 0;
  },

  /** End every unlock except this one: "sign out everywhere else". */
  async revokeOtherSessions(token: string): Promise<number> {
    const raw = await request<{ revoked?: number }>('/auth/sessions/revoke', {
      method: 'POST',
      token,
      body: JSON.stringify({ all_others: true }),
    });
    return typeof raw.revoked === 'number' ? raw.revoked : 0;
  },
};

/**
 * The one `/health` answer, kept after it lands.
 *
 * The sign-in form used to start this request in an effect, which meant the buttons
 * could not exist until a round trip that only began when the user was already
 * looking at the form. The probe starts with the app instead (see
 * `primeLoginProviders`), and this is where its answer waits so the form can read it
 * synchronously and paint the buttons in its first render.
 */
let providerAnswer: { x: boolean; google: boolean } | null = null;
let providerRequest: Promise<{ x: boolean; google: boolean }> | null = null;

/**
 * The provider answer if `/health` has already replied, or `null` while it has not.
 *
 * Synchronous on purpose: a resolved promise still costs a microtask, and a microtask
 * is a second render — enough to make the buttons a paint late, which is the bug.
 */
export function loginProvidersIfKnown(): { x: boolean; google: boolean } | null {
  return providerAnswer;
}

/**
 * Start the one `/health` probe and share its answer.
 *
 * Call it as early as the app can run, not when the form mounts, so the request
 * overlaps the rest of boot. Repeat calls share the one request. Its meaning is
 * `loginProviders`' and is unchanged: an unreadable probe resolves to neither
 * provider.
 */
async function fetchLoginProvidersStrict(): Promise<{ x: boolean; google: boolean }> {
  const res = await apiFetch(apiEndpoint('/health'));
  if (!res.ok) throw new Error(`health status ${res.status}`);
  const body = (await res.json()) as { x_login?: boolean; google_login?: boolean };
  return { x: body.x_login === true, google: body.google_login === true };
}

export function primeLoginProviders(): Promise<{ x: boolean; google: boolean }> {
  if (providerAnswer) return Promise.resolve(providerAnswer);
  if (!providerRequest) {
    providerRequest = fetchLoginProvidersStrict().then(
      answer => {
        providerAnswer = answer;
        return answer;
      },
      () => {
        // Transient network / 5xx failure: do not cache permanently so the next
        // mount or online recovery retries `/health` cleanly.
        providerRequest = null;
        return { x: false, google: false };
      },
    );
  }
  return providerRequest;
}

/**
 * Where the browser lands after a provider authorization, read from the current URL.
 *
 * `handle` is X's alone: Google is asked for `openid profile` so it also sends a
 * picture, but never a handle. Anything that renders one treats its absence as a state
 * rather than as a missing value to paper over.
 */
export function readAuthCallbackParams(): {
  code: string | null;
  username: string | null;
  handle: string | null;
  linked: boolean;
  needsVerification: boolean;
  error: string | null;
} {
  const p = new URLSearchParams(window.location.search);
  return {
    code: p.get('code'),
    username: p.get('username'),
    handle: p.get('handle'),
    linked: p.get('linked') === '1',
    needsVerification: p.get('needs_verification') === '1',
    error: p.get('error'),
  };
}
