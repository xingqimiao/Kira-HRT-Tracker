import { Type } from 'typebox';

const text = Type.Optional(Type.String());
const cursor = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const recordQuery = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  since: cursor,
  after_version: cursor,
  before: text,
  before_id: text,
  after_id: text,
  category: text,
});

export const oauthStartQuery = Type.Object({
  purpose: text, intent: text, turnstile_token: text, return_uri: text, client_challenge: text,
});
export const oauthCallbackQuery = Type.Object({ state: text, code: text, error: text });
export const avatarQuery = Type.Object({ p: text });
export const probeQuery = Type.Object({
  nonce: Type.Optional(Type.String({ pattern: '^[ -~]{0,256}$' })),
});

// Node lowercases field names. Keep unrelated proxy and provider headers intact.
export const requestHeaders = Type.Object({
  authorization: Type.Optional(Type.String({ pattern: '^[^,]+$', maxLength: 8192 })),
  origin: text,
  accept: text,
  'x-hrt-restore-generation': Type.Optional(Type.String({ pattern: '^(0|[1-9][0-9]*)$', maxLength: 20 })),
  'x-kira-client': text,
  'user-agent': text,
  'if-none-match': text,
  'x-signature-sha256': Type.Optional(Type.String({ pattern: '^[^,]+$', maxLength: 256 })),
  'cf-connecting-ip': text,
  'x-forwarded-for': text,
});
