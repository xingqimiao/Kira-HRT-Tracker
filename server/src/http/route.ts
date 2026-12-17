import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance, RouteHandlerMethod, RouteShorthandOptionsWithHandler, onRequestAsyncHookHandler } from 'fastify';
import { fail } from './response.ts';

// Match the original public identifier format before running authentication.
export const uuidParam = ':id(^[0-9a-f-]{36}$)';

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
  url: URL,
) => Promise<void>;

/** Keep the existing body readers and response writers while Fastify owns routing. */
export function raw(handler: Handler): RouteHandlerMethod {
  return async (request, reply) => {
    await handler(request.raw, reply.raw, request.params as Record<string, string>, request.getDecorator<URL>('targetUrl'));
    // Errors thrown above still reach Fastify's error handler.
    reply.hijack();
  };
}

type Guard<T> = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<T | null>;
type GuardedHandler<T> = (context: T, ...args: Parameters<Handler>) => Promise<void>;

/**
 * Register the guard and its handler together. A guard must answer the request
 * on denial. Keep key material off enumerable request properties and release
 * the reference as soon as the handler takes ownership.
 */
export function guarded<T extends object>(guard: Guard<T>) {
  const contexts = new WeakMap<IncomingMessage, T>();
  return (handler: GuardedHandler<T>, onRequest?: onRequestAsyncHookHandler): RouteShorthandOptionsWithHandler => ({
    onRequest,
    async preHandler(request, reply) {
      const context = await guard(request.raw, reply.raw, request.getDecorator<URL>('targetUrl'));
      if (context === null) {
        if (!reply.sent) throw new Error('Request guard did not send a denial');
        return;
      }
      contexts.set(request.raw, context);
    },
    handler: raw(async (req, res, params, url) => {
      const context = contexts.get(req);
      contexts.delete(req);
      if (!context) throw new Error('Missing request authorization');
      await handler(context, req, res, params, url);
    }),
  });
}

/** Only endpoints that previously advertised a method error opt in to 405. */
export function rejectOtherMethods(app: FastifyInstance, url: string, allowed: 'GET' | 'POST', message: string) {
  app.route({
    url,
    method: app.supportedMethods.filter(method => method !== allowed && method !== 'OPTIONS'),
    handler: raw(async (_req, res) => fail(res, 405, message)),
  });
}
