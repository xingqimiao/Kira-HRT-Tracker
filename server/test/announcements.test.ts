import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import type { Server } from 'node:http';

import {
  deleteAnnouncement,
  setAnnouncementActive,
  upsertAnnouncement,
} from '../src/announcements.ts';
import { bootPostgres, useDatabase, startApiServer, teardown, call, type PostgresHandle } from './pg.ts';
import { setConfigForTesting } from '../src/config.ts';
import { TEST_KMS_CONFIG } from './helpers.ts';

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
  pg = await bootPostgres({ dir: './.pgdata-announcements', port: 55449, database: 'hrt_announcements' });
  await useDatabase(pg);
  ({ server, base } = await startApiServer());
}, { timeout: 180_000 });

after(async () => {
  await teardown(server, pg);
});

test('GET /announcements returns only active in-window announcements ordered by priority', async () => {
  const now = Date.now();
  await upsertAnnouncement({
    id: 'privacy-2026-12',
    kind: 'privacy',
    title: '隐私政策更新',
    body: '我们更新了第 26 节客户端与设备统计说明。',
    actionLabel: '查看隐私说明',
    actionUrl: 'https://kiramyao.com/privacy',
    minVersion: '2.7.0',
    platforms: ['app', 'web', 'pwa'],
    priority: 10,
  });
  await upsertAnnouncement({
    id: 'expired-one',
    title: 'Expired',
    body: 'Should not appear',
    expiresAt: new Date(now - 60_000),
    priority: 99,
  });
  await upsertAnnouncement({
    id: 'future-one',
    title: 'Future',
    body: 'Not yet',
    startsAt: new Date(now + 3_600_000),
    priority: 99,
  });

  const res = await call(base, '/announcements');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.announcements.length, 1);
  assert.equal(res.body.announcements[0].id, 'privacy-2026-12');
  assert.equal(res.body.announcements[0].kind, 'privacy');

  await setAnnouncementActive('privacy-2026-12', false);
  const afterDisable = await call(base, '/announcements');
  assert.equal(afterDisable.body.announcements.length, 0);

  assert.equal(await deleteAnnouncement('privacy-2026-12'), true);
});
