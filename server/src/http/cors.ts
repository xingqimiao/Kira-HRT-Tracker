import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '../config.ts';
import { RequestDenied } from './response.ts';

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

// Root headers also cover errors and unmatched requests.
export function registerResponseHeaders(app: FastifyInstance) {
  app.addHook('onRequest', async (request, reply) => {
    reply.headers(SECURITY_HEADERS);
    const cors = corsHeaders(request.headers.origin);
    if (cors) reply.headers(cors);

    if (request.method !== 'OPTIONS') return;
    if (!request.routeOptions.url) throw new RequestDenied(404, 'not found');
    return preflight(request, reply);
  });
}

function preflight(_request: FastifyRequest, reply: FastifyReply) {
  if (!reply.hasHeader('Access-Control-Allow-Origin')) return reply.code(403).send();
  return reply.code(204).headers({
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Kira-Client, X-HRT-Restore-Generation',
    'Access-Control-Max-Age': '600',
  }).send();
}

// The router enforces the configured mount, including the mount root.
export const preflightRoutes: FastifyPluginAsync = async app => {
  app.options('/', preflight);
  app.options('/*', preflight);
};
