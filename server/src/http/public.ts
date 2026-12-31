import type { HttpPlugin } from './route.ts';
import { rejectOtherMethods } from './route.ts';
import type { FastifyReply } from 'fastify';
import { probeQuery } from './schemas/request.ts';
import { getConfig } from '../config.ts';
import { MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, MCP_SERVER_VERSION } from '../mcp.ts';
import { AccountService } from '../accounts.ts';
import { isGoogleConfigured } from '../oauth.ts';
import { publicStats } from '../publicStats.ts';
import { listActiveAnnouncements } from '../announcements.ts';
import { recordSelfHostPing, validateSelfHostPing } from '../selfHostTelemetry.ts';
import { send } from './response.ts';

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
function probeHeaders(nonce: string | undefined, res: FastifyReply): void {
  res.header('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.header('Pragma', 'no-cache');
  if (nonce) res.header('X-Probe-Nonce', nonce);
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
let versionInFlight: Promise<{ latest: string | null; releaseUrl: string | null }> | null = null;

export function resetVersionCacheForTesting(): void {
  versionCache = null;
  versionInFlight = null;
}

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
  if (versionInFlight) return versionInFlight;

  versionInFlight = (async () => {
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
    versionCache = { expiresAt: Date.now() + VERSION_CACHE_TTL_MS, latest, releaseUrl };
    return { latest, releaseUrl };
  })().finally(() => {
    versionInFlight = null;
  });

  return versionInFlight;
}

export const publicRoutes: HttpPlugin = async (app) => {
  // --- Health ----------------------------------------------------------
  rejectOtherMethods(app, '/health', ['GET', 'HEAD'], 'method not allowed; GET or HEAD on /health');
  app.route({
    method: ['GET', 'HEAD'],
    url: '/health',
    schema: { querystring: probeQuery },
    handler: async (req, res) => {
      probeHeaders(req.query.nonce, res);
      send(res, 200, {
        ok: true,
        service: 'hrt',
        mount: getConfig().basePath || '/',
        x_login: AccountService.xLoginAvailable(),
        google_login: googleLoginAvailable(),
      });
      return;
    },
  });

  // --- Self-host version & update status -------------------------------
  rejectOtherMethods(app, '/version', 'GET', 'method not allowed; GET on /version');
  app.get('/version', { config: { ipLimit: 'version' }, schema: { querystring: probeQuery } }, async (req, res) => {
    probeHeaders(req.query.nonce, res);
    const current = process.env.APP_VERSION?.trim() || null;
    if (process.env.SELF_HOST_UPDATE_CHECK !== '1') {
      send(res, 200, { version: current, latest: null, updateAvailable: false, releaseUrl: null });
      return;
    }
    const { latest, releaseUrl } = await getLatestSelfHostRelease();
    const updateAvailable = Boolean(current && latest && compareSemver(latest, current) > 0);
    send(res, 200, { version: current, latest, updateAvailable, releaseUrl });
    return;
  });

  // --- MCP readiness ---------------------------------------------------
  //
  // A status page has to answer "is the MCP endpoint up?" without holding an
  // agent token, and `/mcp` itself cannot answer it: it resolves a bearer
  // first, so an unauthenticated probe gets 401 and a probe with a token
  // would be reporting the *credential's* state rather than the service's.
  // This is the tokenless half — the adapter is mounted, and which protocol
  // version it speaks. It says nothing about any account.
  rejectOtherMethods(app, '/mcp/health', 'GET', 'method not allowed; GET on the MCP health route');
  app.get('/mcp/health', { schema: { querystring: probeQuery } }, async (req, res) => {
    probeHeaders(req.query.nonce, res);
    send(res, 200, {
      ok: true,
      service: 'hrt-mcp',
      mount: `${getConfig().basePath || ''}/mcp`,
      server: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
      protocol: MCP_PROTOCOL_VERSION,
    });
    return;
  });

  // --- Public announcements --------------------------------------------
  rejectOtherMethods(app, '/announcements', 'GET', 'method not allowed; GET on /announcements');
  app.get('/announcements', { config: { ipLimit: 'stats' } }, async (_req, res) => {
    res.header('Cache-Control', 'public, max-age=300');
    return send(res, 200, { ok: true, announcements: await listActiveAnnouncements() });
  });

  // --- Public aggregate -------------------------------------------------
  app.get('/stats', { config: { ipLimit: 'stats' } }, async (req, res) => {
    // No identifiers leave this route — see `publicStats` for what is and is
    // not in the body. The short cache is what keeps a status page's polling
    // from turning into a scan each time.
    res.header('Cache-Control', 'public, max-age=60');
    return send(res, 200, await publicStats());
  });

  // --- Anonymous self-hosted instance heartbeat -------------------------
  rejectOtherMethods(app, '/telemetry/self-host', 'POST', 'method not allowed; POST on /telemetry/self-host');
  app.post('/telemetry/self-host', { config: { ipLimit: 'stats' } }, async (req, res) => {
    const ping = validateSelfHostPing(req.body);
    if (!ping) return send(res, 400, { ok: false, error: 'invalid telemetry payload' });
    await recordSelfHostPing(ping);
    return send(res, 200, { ok: true });
  });
};
