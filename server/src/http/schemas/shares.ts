import { Type } from 'typebox';
import { jsonInput } from '../input.ts';

const optionalString = Type.Optional(Type.Union([Type.String(), Type.Null()]));

export const shareAccessInput = jsonInput(Type.Object({
  token: Type.String(), password: optionalString, viewerPass: optionalString,
}), { limit: 16_384, status: 404, code: 'SHARE_NOT_FOUND', message: 'missing token' });

// ShareService validates the encrypted envelope or projects the legacy snapshot.
// Passing both through unchanged preserves its sealed-first selection.
const payload = {
  snapshot: Type.Optional(Type.Unknown()),
  sealed: Type.Optional(Type.Unknown()),
  mode: optionalString,
};

export const newShareInput = jsonInput(Type.Object({
  ...payload,
  password: optionalString,
  expiresAt: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  live: Type.Optional(Type.Boolean()),
}), { code: 'SHARE_REJECTED', message: 'invalid share parameters' });

export const liveShareInput = jsonInput(Type.Object({
  ...payload, shareId: Type.Optional(Type.String()),
}), { code: 'SHARE_REJECTED', message: 'invalid live share parameters' });
