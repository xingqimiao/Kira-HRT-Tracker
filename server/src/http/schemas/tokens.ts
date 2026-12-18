import { Type } from 'typebox';
import { jsonInput } from '../input.ts';

export const tokenCreationInput = jsonInput(Type.Object({ name: Type.Optional(Type.String()) }));
export const tokenRenameInput = jsonInput(Type.Object({ name: Type.String() }), {
  message: 'a name between 1 and 64 characters is required',
});
