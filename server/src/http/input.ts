import type { FastifySchemaCompiler } from 'fastify';
import type { TSchema } from 'typebox';
import { Check, Errors } from 'typebox/value';
import type { ApiCode } from '../types.ts';

interface InputOptions {
  limit?: number;
  status?: number;
  code?: ApiCode;
  message?: string;
  fieldMessages?: Record<string, string>;
}

export class InvalidInput extends Error {
  readonly status: number;
  readonly apiCode?: ApiCode;

  constructor(options: InputOptions) {
    super(options.message ?? 'invalid request body');
    this.status = options.status ?? 400;
    this.apiCode = options.code;
  }
}

/** Fastify buffers and parses JSON. TypeBox checks bodies without coercion. */
export function jsonInput<S extends TSchema>(body: S, options: InputOptions = {}) {
  const validatorCompiler: FastifySchemaCompiler<TSchema> = ({ schema, httpPart }) => value => {
    if (Check(schema, value)) return { value };
    if (httpPart !== 'body') return { error: new InvalidInput({ message: 'invalid request parameters' }) };
    if (options.fieldMessages) {
      const path = Errors(schema, value)[0]?.instancePath;
      if (path && Object.hasOwn(options.fieldMessages, path)) {
        return { error: new InvalidInput({ ...options, message: options.fieldMessages[path] }) };
      }
    }
    return { error: new InvalidInput(options) };
  };
  return { schema: { body }, bodyLimit: options.limit ?? 1_000_000, validatorCompiler };
}
