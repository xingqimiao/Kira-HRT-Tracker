import type {
  FastifyPluginAsync, FastifyTypeProvider, RawServerDefault,
} from 'fastify';
import { Type, type Static, type TSchema } from 'typebox';
import { RequestDenied } from './response.ts';

interface HttpTypes extends FastifyTypeProvider {
  validator: this['schema'] extends TSchema ? Static<this['schema']> : unknown;
}

export type HttpPlugin = FastifyPluginAsync<Record<never, never>, RawServerDefault, HttpTypes>;

// Preserve the existing 404 on path mismatch before authentication.
const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
export const uuidParam = `:id(${UUID_RE})`;
export const uuidParams = Type.Object({ id: Type.String({ pattern: UUID_RE }) });
export const recordParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 200 }) });
export const providerParams = Type.Object({ provider: Type.Union([Type.Literal('google'), Type.Literal('x')]) });

/** Only endpoints that previously advertised a method error opt in to 405. */
export function rejectOtherMethods(
  app: Parameters<HttpPlugin>[0],
  url: string,
  allowed: 'GET' | 'POST' | ReadonlyArray<'GET' | 'HEAD' | 'POST'>,
  message: string,
) {
  const allowedSet = new Set(Array.isArray(allowed) ? allowed : [allowed]);
  app.route({
    url,
    method: app.supportedMethods.filter(method => !allowedSet.has(method as 'GET' | 'HEAD' | 'POST') && method !== 'OPTIONS'),
    config: { methodNotAllowed: true },
    onRequest: async () => {
      throw new RequestDenied(405, message);
    },
    handler: async () => {
      throw new RequestDenied(405, message);
    },
  });
}
