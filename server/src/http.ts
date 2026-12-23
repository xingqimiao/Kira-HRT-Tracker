/**
 * HTTP surface: the web API, the MCP endpoint, and the browser auth flow.
 *
 * Both the REST routes and the MCP tools mount onto the same Application Core, so
 * there is no "agent path" and "user path" through the business logic — that split
 * is where duplicated rules and divergent behaviour come from.
 *
 * Transport decisions worth stating:
 *
 *   - **Streamable HTTP for MCP, stateless per request.** Auth is a bearer token, so
 *     there is no per-connection state to keep and any instance can serve a request.
 *   - **CORS is an exact-match allowlist**, not a reflected origin. The site and the
 *     API are on different hosts, so the API must name the one origin allowed to
 *     call it with credentials; reflecting whatever `Origin` arrives would let any
 *     site make authenticated requests as a signed-in user.
 *   - **The OAuth callback never returns a token.** It redirects to the web app with
 *     a single-use code, because a token in a URL lands in browser history, in
 *     `Referer` headers, and in the logs of every hop.
 */
import Fastify from 'fastify';
import { Check } from 'typebox/value';
import { requestHeaders } from './http/schemas/request.ts';

import { getConfig, resourceLimits } from './config.ts';
import { Capacity } from './capacity.ts';
import { api } from './http/api.ts';
import { registerErrors } from './http/errors.ts';
import { registerResponseHeaders } from './http/cors.ts';
import { RequestDenied } from './http/response.ts';

export { apiCodeFor } from './http/response.ts';
export { resetRateLimits } from './http/rateLimit.ts';
export { closeSession, openSession } from './session.ts';

export function createApp() {
  const prefix = getConfig().basePath || '';
  const limits = resourceLimits();
  const requests = new Capacity();
  const app = Fastify({
    requestTimeout: limits.requestTimeoutMs,
    exposeHeadRoutes: false,
    routerOptions: { maxParamLength: 200 },
    bodyLimit: 1_000_000,
    // Convert numeric query parameters, but reject arrays for scalar fields.
    // Body routes supply a non-coercing TypeBox validator.
    ajv: { customOptions: { coerceTypes: true, removeAdditional: false, useDefaults: false } },
  });

  app.server.headersTimeout = Math.min(app.server.headersTimeout, limits.requestTimeoutMs);

  // Older clients also send JSON as text/plain or without a media type.
  // Fastify enforces each route's byte limit before invoking its JSON parser.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (request, bytes, done) => {
    if (request.routeOptions.config.rawWebhook) return done(null, bytes);
    if (!bytes.length) return done(null, {});
    parseJson(request, bytes.toString('utf8'), done);
  });
  app.addHook('preValidation', async request => {
    if (request.body === undefined && request.routeOptions.schema?.body) request.body = {};
  });
  registerResponseHeaders(app);
  app.addHook('onRequest', async request => {
    // Identity and IP hooks run before Fastify's normal validation phase.
    // Node may discard repeated authorization values in the normalized map.
    if ((request.raw.headersDistinct?.authorization?.length ?? 0) > 1 ||
        !Check(requestHeaders, request.headers)) {
      throw new RequestDenied(400, 'invalid request headers');
    }
  });

  // Reserve capacity in preHandler (after rate limits, auth, body parsing and
  // schema validation) so slow request bodies cannot starve active handlers.
  // Only GET/HEAD on the two lightweight probes bypass this budget.
  app.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url;
    const isProbeMethod = request.method === 'GET' || request.method === 'HEAD';
    if (isProbeMethod && (route === prefix + '/health' || route === prefix + '/mcp/health')) return;
    if (reply.raw.destroyed || reply.raw.closed || reply.raw.writableEnded) return;
    const release = requests.acquire(limits.httpConcurrency);
    reply.raw.once('finish', release);
    reply.raw.once('close', release);
    if (reply.raw.destroyed || reply.raw.closed || reply.raw.writableEnded) release();
  });

  registerErrors(app);
  app.register(api, { prefix });
  return app;
}

export async function startServer(port = getConfig().port, host = process.env.BIND_HOST ?? '127.0.0.1') {
  const app = createApp();
  const address = await app.listen({ port, host });
  process.stdout.write(`hrt-server listening on ${address}\n`);
  return app;
}
