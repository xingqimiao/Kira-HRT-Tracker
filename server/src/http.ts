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
import { Capacity, CapacityExceeded } from './capacity.ts';
import { isPoolTimeout } from './db.ts';
import {
  RestoreGenerationConflict,
  RestoreInputError,
  RestoreUnsupportedRecordError,
  RestoreVersionConflict,
} from './restoreGeneration.ts';
import { fail, RequestDenied } from './http/response.ts';
import { InvalidInput } from './http/input.ts';
import { mcpRoutes } from './http/mcp.ts';
import { publicRoutes } from './http/public.ts';
import { authRoutes } from './http/auth.ts';
import { recordsRoutes } from './http/records.ts';
import { tokensRoutes } from './http/tokens.ts';
import { pushRoutes } from './http/push.ts';
import { sharesRoutes } from './http/shares.ts';
import { supportersRoutes } from './http/supporters.ts';

export { apiCodeFor } from './http/response.ts';
export { resetRateLimits } from './http/rateLimit.ts';
export { closeSession, openSession } from './session.ts';

/**
 * The one origin allowed to call this API with credentials.
 *
 * Exact string equality, because the alternative — echoing back the request's
 * `Origin` while also allowing credentials — lets any website issue authenticated
 * requests as the user. That is why the spec forbids `Allow-Origin: *` together with
 * `Allow-Credentials: true`, and why this cannot be a convenience.
 */
function corsHeaders(requestOrigin: string | undefined): Record<string, string> | null {
  const { publicOrigin } = getConfig();
  // No Origin at all: a same-origin fetch, curl, or an MCP client. No CORS headers
  // are needed and none are added.
  // Tauri v2 serves the bundled Android frontend from its reserved local origin.
  // It is not the public website origin, but it is the trusted app that needs to
  // call the same API. Keep this an exact allowlist; never reflect arbitrary origins.
  const allowedOrigins = new Set([publicOrigin]);
  // The packaged app is a production surface, not a dev one: Tauri v2 serves the
  // bundled frontend from its reserved local origin, so every API call from the APK
  // is cross-origin and needs exactly these two entries. They are not "localhost" in
  // the sense that matters — the scheme+host is reserved to the app itself — so they
  // stay in the list in every environment. (Gating them on NODE_ENV once shipped a
  // production API that answered 403 to the whole native app.)
  allowedOrigins.add('http://tauri.localhost');
  allowedOrigins.add('https://tauri.localhost');
  // The dev server origins *are* dev-only. They stayed in the allowlist long
  // enough to be copied into a deployment, which is why this is gated on NODE_ENV
  // rather than left as a comment. Note that a deployment which forgets NODE_ENV
  // gets them back — and also skips every other production check in config.ts, so
  // DEPLOY.md makes the variable mandatory.
  if (process.env.NODE_ENV !== 'production') {
    allowedOrigins.add('http://localhost:3000');
    allowedOrigins.add('http://127.0.0.1:3000');
    allowedOrigins.add('http://localhost:5173');
    allowedOrigins.add('http://127.0.0.1:5173');
  }
  // In development, also allow LAN IPs (192.168.x.x, 10.x.x.x, 172.16-31.x.x) on dev ports
  const isDevLan = process.env.NODE_ENV !== 'production'
    && requestOrigin
    && /^http:\/\/(?:192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::(?:3000|5173|5175))?$/.test(requestOrigin);
  if (!requestOrigin || (!allowedOrigins.has(requestOrigin) && !isDevLan)) return null;
  return {
    'Access-Control-Allow-Origin': requestOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Expose-Headers': 'X-Server-Time-Utc',
    Vary: 'Origin',
  };
}

/**
 * Baseline response headers for every response.
 *
 * `nosniff` stops a JSON body being reinterpreted as HTML. The CSP matters because
 * this origin is the API: `frame-ancestors 'none'` blocks clickjacking of an unlock
 * form, and `default-src 'none'` keeps an injected response from loading anything.
 */
const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  // This origin is only loaded as a page by the share viewer, and nothing embeds it,
  // so it has no reason to share a browsing context with any opener.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cache-Control': 'no-store',
};

declare module 'fastify' {
  interface FastifyContextConfig { rawWebhook?: boolean }
}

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
  app.addHook('onRoute', route => {
    route.schema = { headers: requestHeaders, ...route.schema };
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.headers(SECURITY_HEADERS);
    const cors = corsHeaders(request.headers.origin);
    if (cors) reply.headers(cors);

    // The router handles mounted endpoints. Preflight also covers unmatched
    // paths, so check its mount before answering on a shared host.
    if (request.method === 'OPTIONS') {
      const path = request.url.split('?', 1)[0];
      if (prefix && path !== prefix && !path.startsWith(prefix + '/')) {
        throw new RequestDenied(404, 'not found');
      }
      if (!cors) return reply.code(403).send();
      return reply.code(204).headers({
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Kira-Client, X-HRT-Restore-Generation',
        'Access-Control-Max-Age': '600',
      }).send();
    }

    // Identity and IP hooks run before Fastify's normal validation phase.
    // Node may discard repeated authorization values in the normalized map.
    if ((request.raw.headersDistinct?.authorization?.length ?? 0) > 1 ||
        !Check(requestHeaders, request.headers)) {
      throw new RequestDenied(400, 'invalid request headers');
    }
  });

  // Reserve capacity before authentication or body reads. Only the two
  // lightweight probes and completed CORS preflights bypass this budget.
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url;
    if (route === prefix + '/health' || route === prefix + '/mcp/health') return;
    const release = requests.acquire(limits.httpConcurrency);
    reply.raw.once('finish', release);
    reply.raw.once('close', release);
  });

  app.register(authRoutes, { prefix });
  app.register(recordsRoutes, { prefix });
  app.register(pushRoutes, { prefix });
  app.register(tokensRoutes, { prefix });
  app.register(sharesRoutes, { prefix });
  app.register(supportersRoutes, { prefix });
  app.register(publicRoutes, { prefix });
  app.register(mcpRoutes, { prefix });
  app.setNotFoundHandler((_request, reply) => fail(reply, 404, 'not found'));

  app.setErrorHandler<Error & { code?: string }>((error, request, res) => {
    if (res.raw.headersSent) return res.raw.destroy();
    if (error instanceof RequestDenied) return fail(res, error.statusCode, error.message, error.extra);
    if (error instanceof CapacityExceeded || isPoolTimeout(error)) {
      res.header('Retry-After', '1');
      if (!request.raw.complete) res.header('Connection', 'close');
      return fail(res, 503, 'service busy; try again shortly');
    }
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      res.header('Connection', 'close');
      fail(res, 413, 'request body too large');
      return;
    }
    if (error instanceof InvalidInput) return fail(res, error.status, error.message, { code: error.apiCode });
    if (error.code === 'FST_ERR_VALIDATION') return fail(res, 400, 'invalid request parameters');
    if (error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return fail(res, 400, 'request body is not valid JSON');
    }
    if (error.code === 'FST_ERR_CTP_INVALID_CONTENT_LENGTH') return fail(res, 400, 'invalid content length');
    if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return fail(res, 415, 'invalid media type');
    if (error instanceof RestoreGenerationConflict) {
      fail(res, 409, 'restore generation mismatch');
      return;
    }
    // The account was replaced from a backup, or another write landed between this
    // caller's read and its restore. Both are retryable; the message says which.
    if (error instanceof RestoreVersionConflict) {
      fail(res, 409, 'restore version mismatch');
      return;
    }
    if (error instanceof RestoreUnsupportedRecordError) {
      fail(res, 409, error.message);
      return;
    }
    if (error instanceof RestoreInputError) {
      fail(res, 400, error.message);
      return;
    }
    // Log the whole thing, answer with nothing. A thrown driver or DNS error
    // carries hostnames, database names and query fragments — useful to us,
    // reconnaissance to a caller. The audit's example was a malformed uuid that
    // reached Postgres and echoed "invalid input syntax for type uuid" back.
    console.error('[hrt] unhandled request error:', error);
    fail(res, 500, 'internal error');
  });
  return app;
}

export async function startServer(port = getConfig().port, host = process.env.BIND_HOST ?? '127.0.0.1') {
  const app = createApp();
  const address = await app.listen({ port, host });
  process.stdout.write(`hrt-server listening on ${address}\n`);
  return app;
}
