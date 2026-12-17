import { Type } from 'typebox';
import { jsonInput } from '../input.ts';

const persistent = Type.Optional(Type.Boolean());
const optionalString = Type.Optional(Type.Union([Type.String(), Type.Null()]));
// The registration handler checks Turnstile before the service validates credential policy.
const credentials = { username: Type.Optional(Type.String()), password: Type.Optional(Type.String()) };

export const readRegistration = jsonInput(Type.Object({
  ...credentials, persistent, turnstile_token: optionalString,
}));

export const readLogin = jsonInput(Type.Object({
  username: Type.String(), password: Type.String(), persistent, device_pass: optionalString,
}), { status: 401, message: 'invalid credentials' });

export const readPasswordChange = jsonInput(Type.Object({
  current_password: Type.String(), new_password: Type.String(),
}), { message: 'current_password and new_password must be strings' });

export const readRotation = jsonInput(Type.Object({
  password: Type.String(),
}), { message: 'password: must be 8–128 characters' });

export const readExchange = jsonInput(Type.Object({
  code: Type.String({ minLength: 1 }), persistent,
}), {
  message: 'code: required',
  fieldMessages: { '/persistent': 'persistent: must be a boolean' },
});

export const readRevocation = jsonInput(Type.Object({
  all_others: Type.Optional(Type.Boolean()),
  ids: Type.Optional(Type.Array(Type.Unknown())),
}), { message: 'ids: required' });

export const readDeletion = jsonInput(Type.Object({
  password: Type.String(), reason: optionalString,
}), { message: 'invalid credentials' });

export const readBinding = jsonInput(Type.Object({
  ...credentials, current_password: optionalString,
}));
