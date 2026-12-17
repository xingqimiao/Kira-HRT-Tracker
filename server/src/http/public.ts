import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getConfig } from '../config.ts';
import { buildServer, makeBearerResolver, MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, MCP_SERVER_VERSION } from '../mcp.ts';
import { AccountService } from '../accounts.ts';
import { isGoogleConfigured } from '../oauth.ts';
import { publicStats } from '../records.ts';
import { send, fail } from './response.ts';
import { clientIp, rateLimited } from './rateLimit.ts';
import { bearer } from './credentials.ts';

/**
 * Headers for the status page's probe, and the nonce it must echo.
 *
 * The probe reaches us through Cloudflare and has to prove it heard from the origin
 * rather than from something holding a copy. Two headers do that: this response may not
 * be stored, and the nonce the caller minted for this one request comes back. A cached
 * copy cannot contain a value it never saw, which is why the echo is worth more than the
 * directive: a directive asks for cooperation, the echo is evidence.
 *
 * Only the health routes call this. They are tokenless and say nothing about any account.
 */
function probeHeaders(req: IncomingMessage, res: ServerResponse): void {
  const nonce = new URL(req.url || '/', 'http://localhost').searchParams.get('nonce');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  if (nonce) res.setHeader('X-Probe-Nonce', nonce);
}

/**
 * Whether Google sign-in is configured, for the `/health` flag the app reads.
 *
 * Separate from `AccountService.xLoginAvailable` because the answer comes from config
 * rather than from a service method, and the health payload is where the app learns
 * whether to render a provider's button at all.
 */
function googleLoginAvailable(): boolean {
  return isGoogleConfigured(getConfig().google);
}

const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let versionCache: { expiresAt: number; latest: string | null; releaseUrl: string | null } | null = null;

function compareSemver(a: string, b: string): number {
  const parse = (v: string) => v.trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function getLatestSelfHostRelease(): Promise<{ latest: string | null; releaseUrl: string | null }> {
  const now = Date.now();
  if (versionCache && now < versionCache.expiresAt) {
    return { latest: versionCache.latest, releaseUrl: versionCache.releaseUrl };
  }
  const repo = process.env.HRT_UPDATE_REPO || 'xingqimiao/Kira-HRT-Tracker';
  let latest: string | null = null;
  let releaseUrl: string | null = null;
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'kira-hrt-server' },
      signal: AbortSignal.timeout(4000),
    });
    if (response.ok) {
      const releases = await response.json();
      if (Array.isArray(releases)) {
        const pick = (pattern: RegExp) => {
          for (const release of releases) {
            if (!release || release.draft) continue;
            const match = pattern.exec(String(release.tag_name ?? ''));
            if (!match) continue;
            if (!latest || compareSemver(match[1], latest) > 0) {
              latest = match[1];
              releaseUrl = typeof release.html_url === 'string' ? release.html_url : null;
            }
          }
        };
        pick(/^self-host-v(\d+\.\d+\.\d+)$/);
        if (!latest) pick(/^v(\d+\.\d+\.\d+)$/);
      }
    }
  } catch {
    // Offline or GitHub unavailable — leave latest null without failing.
  }
  versionCache = { expiresAt: now + VERSION_CACHE_TTL_MS, latest, releaseUrl };
  return { latest, releaseUrl };
}

export async function publicRoutes(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  // --- MCP (Streamable HTTP) -------------------------------------------
  if (path === '/mcp') {
    if (req.method !== 'POST') {
      fail(res, 405, 'method not allowed; POST only on a stateless MCP endpoint');
      return;
    }
    const token = bearer(req);
    const generation = req.headers['x-hrt-restore-generation'];
    const server = buildServer(makeBearerResolver(() => token, () => typeof generation === 'string' ? generation : undefined));
    // Answer with a single JSON response rather than opening an SSE stream.
    //
    // Every tool here is one request, one answer -- initialize, tools/list,
    // tools/call -- so a stream buys the client nothing and costs compatibility
    // twice over. The spec lets a client send only `Accept: application/json`,
    // and this endpoint answered 406 for that; and between the client and here
    // sit proxies that treat `text/event-stream` as something to buffer, which
    // turns a 1.7 s reply into a timeout. A plain JSON body has neither problem,
    // and it is the shape every other call this server answers already has.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    // Accept either Accept header, then answer JSON either way.
    //
    // The SDK validates the header before the response mode is chosen, so a
    // client that sends only `application/json` -- which the spec permits -- was
    // still refused with 406 even though nothing about this server needs a
    // stream. Widening it here rather than upstream keeps the refusal for a
    // header that accepts neither, and changes nothing for a client that already
    // sends both.
    const accept = String(req.headers.accept || '');
    const namesJson = accept.includes('application/json');
    const namesSse = accept.includes('text/event-stream');
    if (namesJson !== namesSse) {
      req.headers.accept = 'application/json, text/event-stream';
    }
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
    return;
  }

  // --- Health ----------------------------------------------------------
  if (path === '/health') {
    probeHeaders(req, res);
    send(res, 200, {
      ok: true,
      service: 'hrt',
      mount: getConfig().basePath || '/',
      x_login: AccountService.xLoginAvailable(),
      google_login: googleLoginAvailable(),
    });
    return;
  }

  // --- Self-host version & update status -------------------------------
  if (path === '/version') {
    if (req.method !== 'GET') {
      fail(res, 405, 'method not allowed; GET on /version');
      return;
    }
    probeHeaders(req, res);
    const current = process.env.APP_VERSION?.trim() || null;
    if (process.env.SELF_HOST_UPDATE_CHECK !== '1') {
      send(res, 200, { version: current, latest: null, updateAvailable: false, releaseUrl: null });
      return;
    }
    const { latest, releaseUrl } = await getLatestSelfHostRelease();
    const updateAvailable = Boolean(current && latest && compareSemver(latest, current) > 0);
    send(res, 200, { version: current, latest, updateAvailable, releaseUrl });
    return;
  }

  // --- MCP readiness ---------------------------------------------------
  //
  // A status page has to answer "is the MCP endpoint up?" without holding an
  // agent token, and `/mcp` itself cannot answer it: it resolves a bearer
  // first, so an unauthenticated probe gets 401 and a probe with a token
  // would be reporting the *credential's* state rather than the service's.
  // This is the tokenless half — the adapter is mounted, and which protocol
  // version it speaks. It says nothing about any account.
  if (path === '/mcp/health') {
    if (req.method !== 'GET') {
      fail(res, 405, 'method not allowed; GET on the MCP health route');
      return;
    }
    probeHeaders(req, res);
    send(res, 200, {
      ok: true,
      service: 'hrt-mcp',
      mount: `${getConfig().basePath || ''}/mcp`,
      server: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
      protocol: MCP_PROTOCOL_VERSION,
    });
    return;
  }

  // --- Public aggregate -------------------------------------------------
  if (path === '/stats' && req.method === 'GET') {
    // Public and unauthenticated, so it needs its own ceiling: it costs a
    // handful of sequential scans, and an unthrottled endpoint that counts
    // every row in the table is a cheap way to load the database. Generous
    // enough that the status page's polling is nowhere near it.
    if (rateLimited(`stats:${clientIp(req)}`, 60, 60_000)) {
      return fail(res, 429, 'too many requests; try again shortly');
    }
    // No identifiers leave this route — see `publicStats` for what is and is
    // not in the body. The short cache is what keeps a status page's polling
    // from turning into a scan each time.
    res.setHeader('Cache-Control', 'public, max-age=60');
    return send(res, 200, await publicStats());
  }
  fail(res, 404, 'not found');
}
