/**
 * Configuration, validated at boot.
 *
 * Two origins rather than one, because the site and the API are deliberately on
 * different hosts (`hrt.` and `api.`): the web app is static files behind a CDN or
 * the reverse proxy, while the API is a stateful process. Splitting them means a
 * cache or a compromise on the static side cannot reach the data plane.
 *
 * Everything here is read once and checked once. A misconfigured origin is the
 * kind of mistake that silently breaks CORS in production and works locally (or
 * vice versa), so the checks are loud and happen before the server listens rather
 * than on the first request that needs the value.
 */

import { readFileSync } from 'node:fs';
import type { TrustedIpSource } from './clientIp.ts';

import { kmsEndpointError, kmsKeyIdError, type KmsConfig } from './kms.ts';

export interface XOAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Must match the app's Callback URI byte for byte. */
  redirectUri: string;
}

/**
 * A configured social provider, named so the callback knows which one it is serving.
 *
 * `X` and `Google` differ in more than their endpoints — Google returns identity inside
 * the ID token rather than at a profile endpoint, and needs no PKCE — so the name
 * travels with the config instead of being inferred from which variable was set.
 */
export interface ProviderOAuthConfig extends XOAuthConfig {
  provider: 'x' | 'google';
}

export interface TurnstileConfig {
  secret: string;
  /** Hostnames the widget is served from. Verified against the siteverify reply. */
  hostnames: string[];
}

/**
 * Firebase Cloud Messaging, for supplementary push.
 *
 * Sending needs a *service account* (a private key), not the client
 * `google-services.json` — the latter only lets a device obtain a token. The service
 * account JSON is supplied as `FCM_SERVICE_ACCOUNT_JSON`, either inline or as a path
 * to the file; keeping it out of the repo and off the command line is the deployer's
 * job (the deployment loads it via a systemd credential, like `SERVER_DEK_KEY`).
 */
export interface FcmConfig {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
  /**
   * How long after a dose is due the scanner waits before treating it as missed and
   * pushing. A grace window so a dose logged a few minutes late is not nudged.
   */
  graceMinutes: number;
}

const defaults = {
  httpConcurrency: 64,
  largeBodyConcurrency: 12,
  requestTimeoutMs: 30_000,
  poolTimeoutMs: 5_000,
  passwordConcurrency: 4,
  passwordQueueMax: 16,
  passwordQueueTimeoutMs: 2_500,
  oauthTimeoutMs: 10_000,
  oauthConcurrency: 8,
};

export interface Config {
  resources?: typeof defaults;
  /** Where the web app lives. Used for the CORS allowlist and OAuth bounce targets. */
  publicOrigin: string;
  /** This server's own public origin — the OAuth callback host. */
  apiOrigin: string;
  /**
   * Path prefix this service is mounted under, e.g. `/hrt`.
   *
   * The API host is shared: `api.kiramyao.com` already serves the comment API at
   * `/comments/*`, and the convention there is one prefix per service. Without a
   * prefix, `/auth/x/callback` would collide with the sibling service's own OAuth
   * callback — and both are OAuth callbacks, so the collision would not fail
   * loudly, it would silently send one service's codes to the other.
   *
   * Empty means mounted at the root, which is what tests and a dedicated host use.
   * The prefix is also folded into the default X redirect URI, because X compares
   * the callback byte for byte.
   */
  basePath: string;
  /** The public URL of this service, prefix included: `${apiOrigin}${basePath}`. */
  apiBaseUrl: string;
  port: number;
  databaseUrl: string;
  /** Absent until the X app is registered; X login is then reported as unconfigured. */
  x: XOAuthConfig | null;
  /**
   * Google sign-in. Null until the OAuth client is configured, and the app then
   * reports Google as unconfigured rather than offering a button that cannot work.
   *
   * Requests `openid profile`. `openid` is what makes the ID token exist at all, and
   * its `sub` claim — always present, never reused — is what identifies the account.
   * `profile` is there for the picture and nothing else; see `oauth.ts` for why that
   * scope rather than a userinfo call. No `email`: this product needs no address.
   */
  google: XOAuthConfig | null;
  /**
  /**
   * The KMS master key that wraps every account's DEK.
   *
   * Set from `KMS_KEY_OCID` + `KMS_CRYPTO_ENDPOINT`, which are validated as a pair:
   * half-configured is the failure worth catching, because a key without its
   * endpoint could mint wrappers no reader can open. Production refuses to start
   * without it — an instance that stored an account and could not open it again
   * would be lying.
   */
  kms: KmsConfig | null;
  /** Explicit self-hosted provider; never inferred from a missing cloud key. */
  localMasterKey?: Buffer;
  /** Human-verification on the register and X-setup entry points. Absent = off. */
  turnstile: TurnstileConfig | null;
  /** FCM supplementary push. Absent = no push is sent (local notifications still run). */
  fcm: FcmConfig | null;
  /**
   * Ko-fi webhook verification token, from Ko-fi Settings → Webhooks.
   * Absent = webhook disabled (returns 503).
   */
  kofiVerificationToken?: string | null;
  /**
   * Buy Me a Coffee webhook signing secret, from the BMC webhook details page.
   * Absent = the webhook route refuses every delivery (nothing is trusted unsigned).
   */
  bmcWebhookSecret?: string | null;
  /** Bearer token for the maintainer's supporter approval/removal routes. Absent = off. */
  supportersAdminToken?: string | null;
  /**
   * Test seam for the Afdian webhook. Production leaves it unset and the service
   * uses Afdian's published key; a test supplies its own public half so it can sign
   * deliveries with the matching private key.
   */
  afdianPublicKey?: string | null;
  /**
   * Afdian Open API credentials, used to resolve a donor's nickname after a
   * webhook (the order itself carries only a user id). Optional: without them an
   * order is queued as pending and the maintainer names it.
   */
  afdian?: { userId: string; token: string } | null;
  /** How often the Afdian sponsor poll runs, in minutes. Default 30. */
  afdianSyncMinutes?: number;
  /** Tokens live this long without use. */
  sessionTtlMinutes: number;
  /**
   * Per-IP request budgets for the credential endpoints.
   *
   * Configurable because the right value is deployment-specific, not universal:
   * a household behind one NAT address shares an IP, so the same limit that suits
   * a single user is too tight for a family or a corporate network. The defaults
   * are conservative; raise them when legitimate users hit them.
   */
  rateLimits: RateLimitConfig;
  trustedIpSource?: TrustedIpSource;
  /**
   * Whether `POST /api/restore` may replace an account. Off unless explicitly enabled.
   *
   * The route changes every other client's ability to write until it re-reads the
   * account, so it is turned on deliberately rather than by upgrading. The generation
   * gate stays active either way: a deployment that has restored an account and then
   * disables the route keeps refusing stale writers, which is the safe rollback target.
   */
  restoreEnabled?: boolean;
}

export interface RateLimitConfig {
  /** Registration attempts per IP per window. */
  register: number;
  /** Sign-in attempts per IP per window. */
  login: number;
  /** Window length in milliseconds, shared by both. */
  windowMs: number;
}

class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

// Node timers above the signed 32-bit range can fire almost immediately.
function resourceLimit(env: NodeJS.ProcessEnv, name: string, fallback: number, allowZero = false): number {
  const value = allowZero ? nonNegativeInt(env[name], fallback, name) : positiveInt(env[name], fallback, name);
  if (value > 2_147_483_647) throw new ConfigError(`${name} exceeds the supported range`);
  return value;
}

/** Parse a non-negative integer from the environment, or the fallback when unset. */
function nonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new ConfigError(`${name} must be a non-negative integer (got ${raw})`);
  }
  return value;
}

/** Parse a positive integer from the environment, or the fallback when unset. */
function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${name} must be a positive integer (got ${raw})`);
  }
  return value;
}

/**
 * Require an absolute http(s) origin with no trailing slash.
 *
 * Normalised here so every comparison downstream (CORS allowlist, redirect
 * building) can be a plain string equality rather than a regex that has to
 * remember whether a trailing slash was tolerated.
 */
function requireOrigin(raw: string | undefined, name: string): string {
  if (!raw) throw new ConfigError(`${name} is required`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be an absolute URL (got ${JSON.stringify(raw)})`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError(`${name} must use http or https`);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new ConfigError(`${name} must be a bare origin, e.g. https://example.com (got ${raw})`);
  }
  return url.origin;
}

/**
 * Load configuration from the environment.
 *
 * `allowInsecureHttp` exists for local development, where the app is served over
 * plain http on localhost. Production values are https, and a plain-http public
 * origin in production would put unlock tokens on the wire in the clear — so it
 * is an explicit opt-in rather than an inferred allowance.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicOrigin = requireOrigin(env.PUBLIC_ORIGIN ?? env.VITE_PUBLIC_ORIGIN, 'PUBLIC_ORIGIN');
  const apiOrigin = requireOrigin(env.API_ORIGIN, 'API_ORIGIN');

  const isLocal = (origin: string) =>
    origin.startsWith('http://localhost') ||
    origin.startsWith('http://127.0.0.1') ||
    origin.startsWith('http://[::1]');

  if (env.NODE_ENV === 'production' && !isLocal(publicOrigin) && publicOrigin.startsWith('http://')) {
    throw new ConfigError('PUBLIC_ORIGIN must be https in production');
  }
  if (env.NODE_ENV === 'production' && !isLocal(apiOrigin) && apiOrigin.startsWith('http://')) {
    throw new ConfigError('API_ORIGIN must be https in production');
  }

  // Normalised to either '' or '/segment' — leading slash, no trailing slash — so
  // every comparison downstream is a plain prefix test rather than a regex that has
  // to remember which forms were tolerated.
  const basePath = (() => {
    const raw = env.BASE_PATH?.trim() ?? '';
    if (!raw || raw === '/') return '';
    const trimmed = raw.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!/^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/.test(trimmed)) {
      throw new ConfigError(
        `BASE_PATH must be a plain path like /hrt (got ${JSON.stringify(raw)})`,
      );
    }
    // `.` and `..` pass the character class above, so they need refusing on their
    // own. A `..` segment would make the prefix match paths outside itself after any
    // normalisation — and the whole point of the prefix is that this service stays
    // inside its own subtree of a shared host.
    for (const segment of trimmed.split('/')) {
      if (segment === '.' || segment === '..') {
        throw new ConfigError(
          `BASE_PATH must not contain "." or ".." segments (got ${JSON.stringify(raw)})`,
        );
      }
    }
    return `/${trimmed}`;
  })();

  const port = Number(env.PORT ?? 8788);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`PORT must be 1–65535 (got ${env.PORT})`);
  }

  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new ConfigError('DATABASE_URL is required');

  // X is optional as a whole: an instance with no X app configured runs purely on
  // passwords. Half-configured is the failure worth catching, so if any of the
  // three is present all three must be.
  const xClientId = env.X_CLIENT_ID?.trim();
  const xClientSecret = env.X_CLIENT_SECRET?.trim();
  const xRedirect = env.X_REDIRECT_URI?.trim();
  let x: XOAuthConfig | null = null;
  if (xClientId || xClientSecret || xRedirect) {
    if (!xClientId) throw new ConfigError('X_CLIENT_ID is required when X login is configured');
    if (!xClientSecret) throw new ConfigError('X_CLIENT_SECRET is required when X login is configured');
    // The prefix is part of the callback, and X compares it byte for byte.
    const redirectUri = xRedirect ?? `${apiOrigin}${basePath}/auth/x/callback`;
    const redirectUrl = new URL(redirectUri);
    if (redirectUrl.protocol !== 'https:' && !isLocal(redirectUrl.origin)) {
      throw new ConfigError('X_REDIRECT_URI must be https (X rejects http callbacks outside localhost)');
    }
    x = { clientId: xClientId, clientSecret: xClientSecret, redirectUri };
  }

  // Google is optional on the same terms, and half-configured is refused the same way.
  // No PKCE here: Google's web client authenticates with the secret, and asking for a
  // verifier it does not require would be a parameter to keep correct for no gain.
  const gClientId = env.GOOGLE_CLIENT_ID?.trim();
  const gClientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  const gRedirect = env.GOOGLE_REDIRECT_URI?.trim();
  let google: XOAuthConfig | null = null;
  if (gClientId || gClientSecret || gRedirect) {
    if (!gClientId) throw new ConfigError('GOOGLE_CLIENT_ID is required when Google login is configured');
    if (!gClientSecret) throw new ConfigError('GOOGLE_CLIENT_SECRET is required when Google login is configured');
    // Google matches the redirect URI exactly, including scheme, case and any trailing
    // slash, so the value must be the one registered in the Cloud Console.
    const redirectUri = gRedirect ?? `${apiOrigin}${basePath}/auth/google/callback`;
    const redirectUrl = new URL(redirectUri);
    if (redirectUrl.protocol !== 'https:' && !isLocal(redirectUrl.origin)) {
      throw new ConfigError('GOOGLE_REDIRECT_URI must be https (Google allows http only for localhost)');
    }
    google = { clientId: gClientId, clientSecret: gClientSecret, redirectUri };
  }

  // The KMS master key: both variables or neither, each validated for shape. The
  // endpoint is where wrapped key material goes, so its host is checked against the
  // OCI KMS zone rather than accepted because it is in the environment.
  const kmsKeyIdRaw = env.KMS_KEY_OCID?.trim() || null;
  const kmsEndpointRaw = env.KMS_CRYPTO_ENDPOINT?.trim() || null;
  let kms: KmsConfig | null = null;
  if (!!kmsKeyIdRaw !== !!kmsEndpointRaw) {
    const missing = kmsKeyIdRaw ? 'KMS_CRYPTO_ENDPOINT' : 'KMS_KEY_OCID';
    throw new ConfigError(`${missing} is required when its pair is set: configure both or neither`);
  }
  if (kmsKeyIdRaw && kmsEndpointRaw) {
    const idError = kmsKeyIdError(kmsKeyIdRaw);
    if (idError) throw new ConfigError(idError);
    const endpointError = kmsEndpointError(kmsEndpointRaw);
    if (endpointError) throw new ConfigError(endpointError);
    kms = { keyId: kmsKeyIdRaw, cryptoEndpoint: kmsEndpointRaw };
  }

  // Production always requires an explicit, durable deployment key provider.
  // The official service defaults to OCI; local keys require a separate opt-in.
  const keyProvider = env.KEY_PROVIDER?.trim() || 'oci';
  if (keyProvider !== 'oci' && keyProvider !== 'local') throw new ConfigError('KEY_PROVIDER must be oci or local');
  let localMasterKey: Buffer | undefined;
  if (keyProvider === 'local') {
    if (kms) throw new ConfigError('local and OCI key settings cannot be combined');
    if (!env.LOCAL_MASTER_KEY_FILE) throw new ConfigError('LOCAL_MASTER_KEY_FILE is required');
    localMasterKey = readFileSync(env.LOCAL_MASTER_KEY_FILE);
    if (localMasterKey.length !== 32) throw new ConfigError('LOCAL_MASTER_KEY_FILE must contain exactly 32 raw bytes');
  } else if (env.LOCAL_MASTER_KEY_FILE) {
    throw new ConfigError('LOCAL_MASTER_KEY_FILE requires KEY_PROVIDER=local');
  }
  if (env.NODE_ENV === 'production' && !kms && !localMasterKey) {
    throw new ConfigError(
      'KMS_KEY_OCID + KMS_CRYPTO_ENDPOINT are required in production: every account\'s '
        + 'data key is wrapped by the KMS master key, so a deployment without it cannot '
        + 'open any account.',
    );
  }

  // Turnstile is optional as a unit. Half-configured is the failure worth catching:
  // a secret with no hostname allowlist would accept a token minted on any site.
  const turnstileSecret = env.TURNSTILE_SECRET?.trim();
  const turnstileHostsRaw = env.TURNSTILE_HOSTNAMES?.trim();
  let turnstile: TurnstileConfig | null = null;
  if (turnstileSecret || turnstileHostsRaw) {
    if (!turnstileSecret) throw new ConfigError('TURNSTILE_SECRET is required when TURNSTILE_HOSTNAMES is set');
    if (!turnstileHostsRaw) throw new ConfigError('TURNSTILE_HOSTNAMES is required when TURNSTILE_SECRET is set');
    const hostnames = turnstileHostsRaw
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    if (hostnames.length === 0) throw new ConfigError('TURNSTILE_HOSTNAMES must list at least one hostname');
    turnstile = { secret: turnstileSecret, hostnames };
  }

  const sessionTtlMinutes = Number(env.SESSION_TTL_MINUTES ?? 30);
  if (!Number.isFinite(sessionTtlMinutes) || sessionTtlMinutes <= 0) {
    throw new ConfigError('SESSION_TTL_MINUTES must be a positive number');
  }

  const rateLimits: RateLimitConfig = {
    register: positiveInt(env.RATE_LIMIT_REGISTER, 5, 'RATE_LIMIT_REGISTER'),
    login: positiveInt(env.RATE_LIMIT_LOGIN, 10, 'RATE_LIMIT_LOGIN'),
    windowMs: positiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS'),
  };

  // The thank-you list's two secrets. Both optional; each is length-checked when
  // present, because a short HMAC key is guessable and a short admin token is a
  // password. A deployment that sets neither simply has no webhook and no admin API.
  const kofiVerificationToken = env.KOFI_VERIFICATION_TOKEN?.trim() || null;
  if (kofiVerificationToken && kofiVerificationToken.length < 16) {
    throw new ConfigError('KOFI_VERIFICATION_TOKEN must be at least 16 characters');
  }
  const bmcWebhookSecret = env.BMC_WEBHOOK_SECRET?.trim() || null;
  if (bmcWebhookSecret && bmcWebhookSecret.length < 16) {
    throw new ConfigError('BMC_WEBHOOK_SECRET must be at least 16 characters');
  }
  const supportersAdminToken = env.SUPPORTERS_ADMIN_TOKEN?.trim() || null;
  if (supportersAdminToken && supportersAdminToken.length < 24) {
    throw new ConfigError('SUPPORTERS_ADMIN_TOKEN must be at least 24 characters');
  }

  // Afdian's Open API needs the creator's user_id and a token to query a donor's
  // nickname. Both or neither; half-configured would fail at the first order.
  const afdianUserId = env.AFDIAN_USER_ID?.trim() || null;
  const afdianToken = env.AFDIAN_API_TOKEN?.trim() || null;
  let afdian: { userId: string; token: string } | null = null;
  if (!!afdianUserId !== !!afdianToken) {
    throw new ConfigError('AFDIAN_USER_ID and AFDIAN_API_TOKEN must be set together');
  }
  if (afdianUserId && afdianToken) {
    if (afdianToken.length < 16) {
      throw new ConfigError('AFDIAN_API_TOKEN looks too short to be a token');
    }
    afdian = { userId: afdianUserId, token: afdianToken };
  }

  // The poll is incremental and cheap; 30 minutes is the default. A value of 1
  // minutes is allowed for testing, 1440 (a day) is the ceiling.
  const afdianSyncMinutes = positiveInt(
    env.AFDIAN_SYNC_INTERVAL_MINUTES,
    30,
    'AFDIAN_SYNC_INTERVAL_MINUTES',
  );
  if (afdianSyncMinutes > 1440) {
    throw new ConfigError('AFDIAN_SYNC_INTERVAL_MINUTES must be at most 1440 (one day)');
  }

  const trustedIpSource = env.TRUSTED_IP_SOURCE?.trim() || 'socket';
  if (trustedIpSource !== 'socket' && trustedIpSource !== 'cf' && trustedIpSource !== 'xff') {
    throw new ConfigError('TRUSTED_IP_SOURCE must be socket, cf, or xff');
  }

  const restoreEnabled = env.RESTORE_ENABLED === '1'
    || env.RESTORE_ENABLED?.trim().toLowerCase() === 'true';

  // FCM is optional and whole: the service-account JSON (inline or a path to it) is
  // the one thing required. A malformed/missing file is refused at boot rather than
  // at the first push, so a deployment either has working push or reports none.
  const fcm = loadFcm(env);

  return {
    publicOrigin,
    apiOrigin,
    basePath,
    apiBaseUrl: `${apiOrigin}${basePath}`,
    port,
    databaseUrl,
    x,
    google,
    kms,
    localMasterKey,
    turnstile,
    fcm,
    kofiVerificationToken,
    bmcWebhookSecret,
    supportersAdminToken,
    afdian,
    afdianSyncMinutes,
    sessionTtlMinutes,
    rateLimits,
    resources: {
      httpConcurrency: resourceLimit(env, 'HTTP_MAX_IN_FLIGHT', defaults.httpConcurrency),
      largeBodyConcurrency: resourceLimit(env, 'HTTP_MAX_LARGE_BODIES_IN_FLIGHT', defaults.largeBodyConcurrency),
      requestTimeoutMs: resourceLimit(env, 'HTTP_REQUEST_TIMEOUT_MS', defaults.requestTimeoutMs),
      poolTimeoutMs: resourceLimit(env, 'DB_CONNECTION_TIMEOUT_MS', defaults.poolTimeoutMs),
      passwordConcurrency: resourceLimit(env, 'PASSWORD_MAX_CONCURRENT', defaults.passwordConcurrency),
      passwordQueueMax: resourceLimit(env, 'PASSWORD_QUEUE_MAX', defaults.passwordQueueMax, true),
      passwordQueueTimeoutMs: resourceLimit(env, 'PASSWORD_QUEUE_TIMEOUT_MS', defaults.passwordQueueTimeoutMs),
      oauthTimeoutMs: resourceLimit(env, 'OAUTH_TIMEOUT_MS', defaults.oauthTimeoutMs),
      oauthConcurrency: resourceLimit(env, 'OAUTH_MAX_CONCURRENT', defaults.oauthConcurrency),
    },
    trustedIpSource,
    restoreEnabled,
  };
}

/** Parse the service-account JSON for FCM, or null when push is not configured. */
function loadFcm(env: NodeJS.ProcessEnv): FcmConfig | null {
  const raw = env.FCM_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;
  let json = raw;
  // A value that is a path (starts with `/` or a drive letter) is read from disk;
  // otherwise it is treated as inline JSON. This lets the deployment pass a file
  // path without the secret ever appearing in the environment or a command line.
  if (!raw.startsWith('{')) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      json = readFileSync(raw, 'utf8');
    } catch (error) {
      throw new ConfigError(`FCM_SERVICE_ACCOUNT_JSON is not inline JSON and could not be read as a file: ${(error as Error).message}`);
    }
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new ConfigError('FCM_SERVICE_ACCOUNT_JSON is not valid JSON');
  }
  if (parsed.type !== 'service_account') {
    throw new ConfigError('FCM_SERVICE_ACCOUNT_JSON must be a service account key (type "service_account")');
  }
  const projectId = String(parsed.project_id ?? '').trim();
  const clientEmail = String(parsed.client_email ?? '').trim();
  const privateKey = String(parsed.private_key ?? '');
  const tokenUri = String(parsed.token_uri ?? 'https://oauth2.googleapis.com/token').trim();
  if (!projectId || !clientEmail || !privateKey) {
    throw new ConfigError('FCM service account is missing project_id, client_email or private_key');
  }
  return {
    projectId,
    clientEmail,
    privateKey,
    tokenUri,
    graceMinutes: positiveInt(env.FCM_GRACE_MINUTES, 30, 'FCM_GRACE_MINUTES'),
  };
}

let cached: Config | null = null;

// The CLI loads configuration before starting work. Standalone helpers and
// tests can also use the resource defaults without a complete deployment.
export function resourceLimits(): Readonly<typeof defaults> {
  return cached?.resources ?? defaults;
}

/** Process-wide config. Throws on first use if the environment is unusable. */
export function getConfig(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

/** Test seam: install a config without going through the environment. */
export function setConfigForTesting(config: Config): void {
  cached = config;
}

export { ConfigError };
