import { Type } from 'typebox';
import { jsonInput } from '../input.ts';

const token = Type.String({ minLength: 1 });
const message = 'a device token is required';

export const pushRegistrationInput = jsonInput(Type.Object({
  token,
  platform: Type.Optional(Type.String()),
  zone: Type.Optional(Type.String()),
}), {
  message,
  fieldMessages: { '/platform': 'platform: must be a string', '/zone': 'zone: expected an IANA time zone' },
});

export const pushRemovalInput = jsonInput(Type.Object({ token }), { message });
