import type {
  FastifyPluginAsync, FastifyTypeProvider, RawServerDefault,
} from 'fastify';
import { Type, type Static, type TSchema } from 'typebox';
import { fail } from './response.ts';

interface HttpTypes extends FastifyTypeProvider {
  validator: this['schema'] extends TSchema ? Static<this['schema']> : unknown;
}

export type HttpPlugin = FastifyPluginAsync<Record<never, never>, RawServerDefault, HttpTypes>;

// Preserve the existing 404 on path mismatch before authentication.
export const uuidParam = ':id(^[0-9a-f-]{36}$)';
export const uuidParams = Type.Object({ id: Type.String({ pattern: '^[0-9a-f-]{36}$' }) });
export const recordParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 200 }) });
export const providerParams = Type.Object({ provider: Type.Union([Type.Literal('google'), Type.Literal('x')]) });

/** Only endpoints that previously advertised a method error opt in to 405. */
export function rejectOtherMethods(app: Parameters<HttpPlugin>[0], url: string, allowed: 'GET' | 'POST', message: string) {
  app.route({
    url,
    method: app.supportedMethods.filter(method => method !== allowed && method !== 'OPTIONS'),
    handler: async (_req, res) => fail(res, 405, message),
  });
}
