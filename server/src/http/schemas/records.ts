import { Type } from 'typebox';
import { jsonInput } from '../input.ts';

const numberOrString = Type.Union([Type.Number(), Type.String()]);
const syncLimit = 8_000_000;

export const recordInput = jsonInput(Type.Object({
  id: Type.Optional(Type.String()),
  takenAt: numberOrString,
  category: Type.Optional(Type.String()),
  data: Type.Optional(Type.Unknown()),
}), {
  message: 'takenAt: must be a date or epoch milliseconds',
  fieldMessages: { '/id': 'id: must be a string', '/category': 'category: must be a string' },
});

// Keep per-row validation in RecordService. Batches report individual rejects,
// whereas restore must validate the entire backup before replacing anything.
export const batchInput = jsonInput(Type.Object({
  records: Type.Array(Type.Unknown()),
  echoState: Type.Optional(Type.Boolean()),
}), {
  limit: syncLimit,
  message: 'records: must be an array',
  fieldMessages: { '/echoState': 'echoState: must be a boolean' },
});

export const restoreInput = jsonInput(Type.Object({
  expectedVersion: numberOrString,
  records: Type.Optional(Type.Array(Type.Unknown())),
}), {
  limit: syncLimit,
  message: 'expectedVersion: must be the syncVersion of a full read',
  fieldMessages: { '/records': 'records: must be an array' },
});

export const timezoneInput = jsonInput(Type.Object({
  zone: Type.String(),
}), { message: 'zone: expected an IANA time zone' });

export const settingsInput = jsonInput(Type.Object({
  body_weight_kg: Type.Optional(Type.Number()),
  hrt_mode: Type.Optional(Type.String()),
  calibration_method: Type.Optional(Type.String()),
  calibration_history: Type.Optional(Type.String()),
  pk_params: Type.Optional(Type.Unknown()),
}));
