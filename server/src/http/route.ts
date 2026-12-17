import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance, RouteHandlerMethod } from 'fastify';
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

/** Only endpoints that previously advertised a method error opt in to 405. */
export function rejectOtherMethods(app: FastifyInstance, url: string, allowed: 'GET' | 'POST', message: string) {
  app.route({
    url,
    method: app.supportedMethods.filter(method => method !== allowed && method !== 'OPTIONS'),
    handler: raw(async (_req, res) => fail(res, 405, message)),
  });
}
