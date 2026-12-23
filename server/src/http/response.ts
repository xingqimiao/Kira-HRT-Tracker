import type { FastifyReply } from 'fastify';
import type { ApiCode } from '../types.ts';

/** Throw from lifecycle hooks so a denial stops execution before the handler. */
export class RequestDenied extends Error {
  readonly statusCode: number;
  readonly extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.statusCode = status;
    this.extra = extra;
  }
}

export function send(res: FastifyReply, status: number, body: unknown) {
  return res.header('X-Server-Time-Utc', String(Date.now())).code(status).send(body);
}

/**
 * Service-layer message → API code, in one table at the HTTP boundary.
 *
 * The services return prose because their messages are also what a user reads, and
 * pushing codes down into every `Result` would duplicate the same sentence in two
 * shapes for 89 call sites. The mapping belongs here, where a response is actually
 * built, and it is deliberately exhaustive over the strings the services can emit
 * today — a miss falls back to a status-derived code rather than to nothing, so a
 * new message can never produce a response without a code.
 *
 * When you add a message to a service, add it here too if it needs a code other
 * than the one its status implies.
 */
const CODE_BY_MESSAGE: Record<string, ApiCode> = {
  // --- Credentials and sessions --------------------------------------------
  'invalid credentials': 'INVALID_CREDENTIALS',
  'current password is incorrect': 'INVALID_CREDENTIALS',
  'password is incorrect': 'INVALID_CREDENTIALS',
  'the password does not open this account’s key': 'INVALID_CREDENTIALS',
  'the password does not open this account’s current key': 'INVALID_CREDENTIALS',
  'current password does not open the account key': 'INVALID_CREDENTIALS',
  'too many failed attempts; try again later': 'LOCKED',
  'too many attempts; try again shortly': 'RATE_LIMITED',
  'too many attempts, try again later': 'RATE_LIMITED',
  'too many requests; try again shortly': 'RATE_LIMITED',
  'too many applications; try again later': 'RATE_LIMITED',
  username_taken: 'USERNAME_TAKEN',
  'username is already taken': 'USERNAME_TAKEN',
  'authentication required': 'AUTH_REQUIRED',
  'authentication required to link an account': 'AUTH_REQUIRED',
  'missing or invalid credentials, or the account is locked': 'AUTH_REQUIRED',
  unauthorized: 'AUTH_REQUIRED',
  'linking requires a signed-in account': 'AUTH_REQUIRED',
  account_incomplete: 'ACCOUNT_INCOMPLETE',
  'X login is not configured on this instance': 'NOT_CONFIGURED',
  'Google login is not configured on this instance': 'NOT_CONFIGURED',
  'webhook not configured': 'NOT_CONFIGURED',
  'key rotation requires the KMS master key': 'NOT_CONFIGURED',

  // --- The account key itself ----------------------------------------------
  'account key material is unreadable': 'KEY_UNREADABLE',
  'account key material is unreadable; set a new password to re-key it': 'KEY_UNREADABLE',
  'the key’s HSM half could not be opened': 'KEY_UNREADABLE',

  // --- Request shape -------------------------------------------------------
  'body is not JSON': 'INVALID_REQUEST',
  'ids: required': 'INVALID_REQUEST',
  'code: required': 'INVALID_REQUEST',
  'data: required': 'INVALID_REQUEST',
  'data: too large': 'PAYLOAD_TOO_LARGE',
  'takenAt: must be a date or epoch milliseconds': 'INVALID_REQUEST',
  'at: cannot be more than a day in the future': 'INVALID_REQUEST',
  'records: must be an array': 'INVALID_REQUEST',
  'before_id: requires `before` (the pair is the cursor)': 'INVALID_REQUEST',
  'nothing to update': 'INVALID_REQUEST',
  'unsupported provider': 'INVALID_REQUEST',
  'a device token is required': 'INVALID_REQUEST',
  'a name between 1 and 64 characters is required': 'INVALID_REQUEST',
  'id: must be a string': 'INVALID_REQUEST',
  'username: 3–30 characters, letters/digits/underscore/hyphen only': 'INVALID_REQUEST',
  'password: must be 8–128 characters': 'INVALID_REQUEST',
  'bind a password to this account before rotating its key': 'INVALID_REQUEST',
  'hrt_mode: must be transfem or transmasc': 'INVALID_REQUEST',
  'calibration_history: must be forward or retrospective': 'INVALID_REQUEST',
  'timezone: must be a string of at most 64 characters': 'INVALID_REQUEST',
  'body_weight_kg is not set for this account; a simulation needs it (20–400 kg)': 'INVALID_REQUEST',

  // --- OAuth ---------------------------------------------------------------
  'Google callback had no code': 'INVALID_REQUEST',
  'Google callback had no state': 'INVALID_REQUEST',
  'callback is missing code or state': 'INVALID_REQUEST',
  'that sign-in link expired; try again': 'INVALID_REQUEST',
  'this sign-in link expired or was already used': 'INVALID_REQUEST',
  'this authorization has expired or was already used; start again': 'INVALID_REQUEST',
  'that sign-in link was started for a different provider': 'INVALID_REQUEST',
  'link authorization had no account': 'INVALID_REQUEST',
  'linked account no longer exists': 'NOT_FOUND',
  'that X account is already linked to a different account': 'CONFLICT',
  'that Google account is already linked to a different account': 'CONFLICT',
  'this is the only way into the account — set an account name and password first': 'CONFLICT',
  'could not allocate a username; try signing in with a password instead': 'CONFLICT',

  // --- Shares --------------------------------------------------------------
  'a share password must be at least 8 characters': 'INVALID_REQUEST',
  'a share password must be at most 128 characters': 'INVALID_REQUEST',
  'sealed: must be a v1 AES-256-GCM envelope (iv, ct)': 'INVALID_REQUEST',
  'expiresAt is required': 'INVALID_REQUEST',
  'expiresAt must be in the future': 'INVALID_REQUEST',
  'shareId is required for a sealed update': 'INVALID_REQUEST',
  'missing token': 'INVALID_REQUEST',

  // --- Human verification --------------------------------------------------
  'human verification failed': 'TURNSTILE',
  'human verification is required': 'TURNSTILE',

  // --- Supporters ----------------------------------------------------------
  invalid_name: 'INVALID_NAME',
  invalid_tx_hash: 'INVALID_TX_HASH',
  'that transaction hash was already submitted': 'DUPLICATE_TX',

  // --- Transport -----------------------------------------------------------
  'not found': 'NOT_FOUND',
  not_found: 'NOT_FOUND',
  'no avatar': 'NOT_FOUND',
  'no such token': 'NOT_FOUND',
  'no such share': 'NOT_FOUND',
  'no such record': 'NOT_FOUND',
  'no such supporter': 'NOT_FOUND',
  'no such pending supporter': 'NOT_FOUND',
  'method not allowed; GET or HEAD on /health': 'METHOD_NOT_ALLOWED',
  'method not allowed; POST only on a stateless MCP endpoint': 'METHOD_NOT_ALLOWED',
  'method not allowed; GET on the MCP health route': 'METHOD_NOT_ALLOWED',
  'method not allowed; webhooks are POST only': 'METHOD_NOT_ALLOWED',
  'invalid signature': 'FORBIDDEN',
  'internal error': 'INTERNAL',
  'could not store the record': 'INTERNAL',
};

/**
 * The code a bare status implies.
 *
 * Only reached for a message this table does not know — a dynamic one such as
 * `X authorization was declined (…)`, or a new one nobody mapped. The status is
 * always the coarser statement, so it is the safe answer.
 */
const CODE_BY_STATUS: Record<number, ApiCode> = {
  400: 'INVALID_REQUEST',
  401: 'AUTH_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'INVALID_REQUEST',
  429: 'RATE_LIMITED',
  500: 'INTERNAL',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
};

/** The code for a service message. Exported for the vocabulary tests. */
export function apiCodeFor(message: string, status: number): ApiCode {
  // `Object.hasOwn` rather than a bare index: a caller-influenced message could be
  // `toString`, and an inherited member is not a code.
  const mapped = Object.hasOwn(CODE_BY_MESSAGE, message) ? CODE_BY_MESSAGE[message] : undefined;
  return mapped ?? CODE_BY_STATUS[status] ?? 'INTERNAL';
}

/**
 * Answer a failure: `{ code, message, error: message, ...extra }`.
 *
 * `error` is not dead weight. An installed Android build reads it and nothing
 * else, and it cannot be upgraded in step with the server, so the alias outlives
 * this refactor. `message` and `error` are always the same string, which is what
 * keeps the two from disagreeing.
 *
 * `extra.code` overrides the table for the handful of routes that already own a
 * code (shares, supporters); any other key is merged into the body as before.
 */
export function fail(
  res: FastifyReply,
  status: number,
  message: string,
  extra: { code?: ApiCode } & Record<string, unknown> = {},
) {
  const { code: explicit, ...rest } = extra;
  return send(res, status, {
    code: explicit ?? apiCodeFor(message, status),
    message,
    error: message,
    ...rest,
  });
}
