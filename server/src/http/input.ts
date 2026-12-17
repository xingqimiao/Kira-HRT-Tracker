import type { IncomingMessage } from 'node:http';
import type { Static, TSchema } from 'typebox';
import { Check, Errors } from 'typebox/value';
import type { ApiCode } from '../types.ts';
import { readBody } from './response.ts';

interface InputOptions {
  limit?: number;
  status?: number;
  code?: ApiCode;
  message?: string;
  fieldMessages?: Record<string, string>;
}

export class InvalidInput extends Error {
  readonly status: number;
  readonly code?: ApiCode;

  constructor(options: InputOptions) {
    super(options.message ?? 'invalid request body');
    this.status = options.status ?? 400;
    this.code = options.code;
  }
}

/**
 * Read at the handler's existing authorization boundary. A global body parser
 * would consume the stream before authentication, rate limits and restore gates.
 * Check never coerces input or strips fields. Keep submitted values out of errors.
 */
export function jsonInput<S extends TSchema>(schema: S, options: InputOptions = {}) {
  return async (req: IncomingMessage): Promise<Static<S>> => {
    const parsed = await readBody(req, options.limit);
    // Empty bodies are valid for endpoints with only optional fields.
    const value = parsed === undefined ? {} : parsed;
    if (Check(schema, value)) return value;

    // Expose only messages selected by the endpoint, never validator diagnostics.
    if (options.fieldMessages) {
      const path = Errors(schema, value)[0]?.instancePath;
      if (path && Object.hasOwn(options.fieldMessages, path)) {
        throw new InvalidInput({ ...options, message: options.fieldMessages[path] });
      }
    }
    throw new InvalidInput(options);
  };
}
