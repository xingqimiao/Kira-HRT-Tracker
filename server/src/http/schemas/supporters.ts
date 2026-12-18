import { Type } from 'typebox';
import { jsonInput } from '../input.ts';

// The service returns distinct errors for invalid names and transaction hashes
// after Turnstile verification. Payment providers have separate wire formats.
export const applicationInput = jsonInput(Type.Object({
  txHash: Type.Optional(Type.Unknown()),
  name: Type.Optional(Type.Unknown()),
  turnstileToken: Type.Optional(Type.String()),
}), { limit: 8_192 });

export const supporterRenameInput = jsonInput(Type.Object({ name: Type.String() }), {
  limit: 4_096, code: 'INVALID_NAME', message: 'a supporter name is required',
});
