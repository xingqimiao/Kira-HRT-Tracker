/**
 * Client platform, version, OS, and device analytics.
 */
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import type { Server } from 'node:http';

import { parseClientInfo } from '../src/clientInfo.ts';
import { clientStats, formatClientStatsReport } from '../src/clientStats.ts';
import { bootPostgres, useDatabase, startApiServer, teardown, call, type PostgresHandle } from './pg.ts';
import { setConfigForTesting } from '../src/config.ts';
import { registerAccount, TEST_KMS_CONFIG } from './helpers.ts';
import { getPool } from '../src/db.ts';

test('parseClientInfo classifies native app, web, PWA, legacy browsers, and agents', () => {
  const nativeApp = parseClientInfo(
    'KiraHRT/2.7.1 (Android SM-S918B)',
    'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36',
  );
  assert.equal(nativeApp.clientType, 'app');
  assert.equal(nativeApp.clientVersion, '2.7.1');
  assert.equal(nativeApp.deviceOs, 'Android');
  assert.equal(nativeApp.deviceForm, 'phone');
  assert.equal(nativeApp.deviceModel, 'Android SM-S918B');
  assert.equal(nativeApp.sessionUserAgent, 'KiraHRT/2.7.1 (Android SM-S918B)');

  const webWin = parseClientInfo(
    'KiraWeb/2.7.2 (Windows)',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
  );
  assert.equal(webWin.clientType, 'web');
  assert.equal(webWin.clientVersion, '2.7.2');
  assert.equal(webWin.deviceOs, 'Windows');
  assert.equal(webWin.deviceForm, 'desktop');
  assert.equal(webWin.deviceModel, 'Windows · Chrome');
  assert.match(webWin.sessionUserAgent ?? '', /Windows NT 10\.0/);

  const pwaIos = parseClientInfo(
    'KiraWeb/2.7.2 (PWA; iPhone)',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  );
  assert.equal(pwaIos.clientType, 'pwa');
  assert.equal(pwaIos.clientVersion, '2.7.2');
  assert.equal(pwaIos.deviceOs, 'iOS');
  assert.equal(pwaIos.deviceForm, 'phone');
  assert.equal(pwaIos.deviceModel, 'iPhone');

  const legacyIos = parseClientInfo(
    null,
    'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
  );
  assert.equal(legacyIos.clientType, 'web');
  assert.equal(legacyIos.clientVersion, null);
  assert.equal(legacyIos.deviceOs, 'iPadOS');
  assert.equal(legacyIos.deviceForm, 'tablet');
  assert.equal(legacyIos.deviceModel, 'iPad');

  const legacyAppFromUa = parseClientInfo(null, 'KiraHRT/2.6.4 (Android Pixel 8)');
  assert.equal(legacyAppFromUa.clientType, 'app');
  assert.equal(legacyAppFromUa.clientVersion, '2.6.4');
  assert.equal(legacyAppFromUa.deviceOs, 'Android');
  assert.equal(legacyAppFromUa.deviceModel, 'Android Pixel 8');

  const agent = parseClientInfo(null, 'Claude/1.0 MCP');
  assert.equal(agent.clientType, 'other');
  assert.equal(agent.deviceModel, 'Claude');
});

let pg: PostgresHandle;
let server: Server | undefined;
let base = '';

before(async () => {
  setConfigForTesting({
    publicOrigin: 'https://hrt.test',
    apiOrigin: 'https://api.hrt.test',
    basePath: '',
    apiBaseUrl: 'https://api.hrt.test',
    port: 0,
    databaseUrl: '',
    kms: TEST_KMS_CONFIG,
    google: null,
    turnstile: null,
    fcm: null,
    x: null,
    sessionTtlMinutes: 30,
    rateLimits: { register: 1000, login: 1000, windowMs: 60_000 },
  });
  pg = await bootPostgres({ dir: './.pgdata-client-stats', port: 55444, database: 'hrt_client_stats' });
  await useDatabase(pg);
  ({ server, base } = await startApiServer());
}, { timeout: 180_000 });

after(async () => {
  await teardown(server, pg);
});

test('sessions record upgraded app/web versions and clientStats aggregates without PII', async () => {
  const a1 = await registerAccount(base, { username: 'stats_app_user' });
  const a2 = await registerAccount(base, { username: 'stats_web_user' });
  const a3 = await registerAccount(base, { username: 'stats_pwa_user' });

  // User 1 starts on App 2.6.4, then upgrades to 2.7.2 on the same session.
  await call(base, '/auth/account', {
    headers: {
      Authorization: `Bearer ${a1.token}`,
      'X-Kira-Client': 'KiraHRT/2.6.4 (Android 23116PN5BC)',
    },
  });
  await call(base, '/auth/account', {
    headers: {
      Authorization: `Bearer ${a1.token}`,
      'X-Kira-Client': 'KiraHRT/2.7.2 (Android 23116PN5BC)',
    },
  });

  // User 2 uses Web on Windows Chrome.
  await call(base, '/auth/account', {
    headers: {
      Authorization: `Bearer ${a2.token}`,
      'X-Kira-Client': 'KiraWeb/2.7.2 (Windows)',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    },
  });

  // User 3 uses PWA on iPhone.
  await call(base, '/auth/account', {
    headers: {
      Authorization: `Bearer ${a3.token}`,
      'X-Kira-Client': 'KiraWeb/2.7.2 (PWA; iPhone)',
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    },
  });

  // Simulate a legacy session row with NULL structured columns to verify fallback parsing.
  const legacyUser = await registerAccount(base, { username: 'stats_legacy_user' });
  await getPool().query(
    `UPDATE sessions
        SET user_agent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
            client_type = NULL, client_version = NULL, device_os = NULL, device_form = NULL, device_model = NULL
      WHERE user_id = $1`,
    [legacyUser.userId],
  );

  const report = await clientStats({ days: 30 });
  assert.equal(report.active_users, 4);
  assert.equal(report.by_platform.app, 1);
  assert.equal(report.by_platform.web, 2);
  assert.equal(report.by_platform.pwa, 1);

  const app272 = report.by_version.find((v) => v.platform === 'app' && v.version === '2.7.2');
  const app264 = report.by_version.find((v) => v.platform === 'app' && v.version === '2.6.4');
  assert.equal(app272?.users, 1, 'upgraded APK session must report new version 2.7.2');
  assert.equal(app264, undefined, 'old version 2.6.4 must be replaced after upgrade');

  const legacyWeb = report.by_version.find((v) => v.platform === 'web' && v.version === 'unknown');
  assert.equal(legacyWeb?.users, 1, 'legacy session without X-Kira-Client falls back to web/unknown');

  const macOs = report.by_os.find((o) => o.os === 'macOS');
  assert.equal(macOs?.users, 1);

  // K-anonymity folding test: with minDeviceUsers = 3, single-user devices fold into coarse OS/form buckets.
  const kAnon = await clientStats({ days: 30, minDeviceUsers: 3 });
  assert.ok(
    !kAnon.by_device.some((d) => d.device.includes('23116PN5BC')),
    'rare model must fold when minDeviceUsers > 1',
  );

  // No PII anywhere in JSON or formatted output.
  const serialized = JSON.stringify(report) + formatClientStatsReport(report);
  for (const forbidden of ['stats_app_user', 'stats_web_user', 'stats_pwa_user', 'stats_legacy_user', a1.userId]) {
    assert.ok(!serialized.includes(forbidden), `report leaked identifier ${forbidden}`);
  }
});
