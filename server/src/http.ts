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
import Fastify, { type RouteHandlerMethod } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { getConfig } from './config.ts';
import {
  RestoreGenerationConflict,
  RestoreInputError,
  RestoreUnsupportedRecordError,
  RestoreVersionConflict,
} from './restoreGeneration.ts';
import { fail, InvalidJsonBody, RequestBodyTooLarge } from './http/response.ts';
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

function applyCommonHeaders(req: IncomingMessage, res: ServerResponse): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
  const cors = corsHeaders(req.headers.origin);
  if (cors) for (const [key, value] of Object.entries(cors)) res.setHeader(key, value);
}

/**
 * Strip the configured mount prefix from a request path.
 *
 * Returns the remaining absolute path, or null when the request is not under the
 * mount at all. Null is a real answer here, not an error: the host is shared with
 * another service, so "not mine" has to be distinguishable from "mine and unknown".
 *
 * `/hrt` and `/hrt/` both resolve to `/` — a bare prefix is a valid request for the
 * mount root, and treating it as a mismatch would make the prefix awkward to probe.
 */
function stripBasePath(pathname: string): string | null {
  const { basePath } = getConfig();
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  return null;
}

export function createApp() {
  const app = Fastify({ exposeHeadRoutes: false, routerOptions: { querystringParser: () => ({}) } });
  const prefix = getConfig().basePath || '';

  // MCP and the REST readers own their streams and enforce distinct body limits.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_request, stream, done) => done(null, stream));

  type Target = { path: string; url: URL };
  app.decorateRequest('target', null);
  app.addHook('onRequest', async (request, reply) => {
    const req = request.raw;
    const res = reply.raw;
    applyCommonHeaders(req, res);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return fail(res, 400, 'invalid request target');
    }
    const path = stripBasePath(url.pathname);

    // A request outside the mount is not ours. Answering 404 rather than falling
    // through matters when a sibling service shares the host: serving `/health`
    // from this process would shadow the comment API's own health endpoint.
    if (path === null) {
      fail(res, 404, 'not found');
      return;
    }

    request.setDecorator<Target>('target', { path, url });

    // --- CORS preflight --------------------------------------------------
    if (req.method === 'OPTIONS') {
      const cors = corsHeaders(req.headers.origin);
      if (!cors) {
        // An origin that is not allowed gets a refusal without a hint of what is.
        res.writeHead(403).end();
        return;
      }
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Kira-Client, X-HRT-Restore-Generation',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }
  });

  // Preserve the existing raw response writers, including streaming MCP responses.
  type Group = (req: IncomingMessage, res: ServerResponse, path: string, url: URL) => Promise<void>;
  function group(handler: Group): RouteHandlerMethod {
    return async (request, reply) => {
      const { path, url } = request.getDecorator<Target>('target');
      await handler(request.raw, reply.raw, path, url);
      reply.hijack();
    };
  }

  app.all(prefix + '/auth/*', group(authRoutes));
  app.all(prefix + '/api/push/*', group(pushRoutes));
  for (const [name, handler] of Object.entries({ tokens: tokensRoutes, shares: sharesRoutes, supporters: supportersRoutes })) {
    const root = prefix + '/api/' + name;
    app.all(root, group(handler));
    app.all(root + '/*', group(handler));
  }
  app.all(prefix + '/api/*', group(recordsRoutes));
  app.all(prefix + '/*', group(publicRoutes));
  if (prefix) app.all(prefix, group(publicRoutes));
  app.setNotFoundHandler((_request, reply) => fail(reply.raw, 404, 'not found'));

  app.setErrorHandler((error, _request, reply) => {
    const res = reply.raw;
    if (res.headersSent) return res.destroy();
    if (error instanceof RequestBodyTooLarge) {
      res.setHeader('Connection', 'close');
      fail(res, 413, error.message);
      return;
    }
    if (error instanceof InvalidJsonBody) return fail(res, 400, error.message);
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
