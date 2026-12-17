import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Capacity, CapacityExceeded, runPasswordWork } from '../src/capacity.ts';
import { ConfigError, loadConfig, setConfigForTesting } from '../src/config.ts';
import { createApp } from '../src/http.ts';
import { hashPassword } from '../src/accounts/crypto.ts';
import { createUserKeyMaterial, unwrapDek } from '../src/session.ts';
import { exchangeGoogleCode, fetchProfile } from '../src/oauth.ts';
import { getPool, isPoolTimeout } from '../src/db.ts';
import { bootPostgres, teardown, useDatabase } from './pg.ts';

const env = {
  PUBLIC_ORIGIN: 'https://hrt.test',
  API_ORIGIN: 'https://api.hrt.test',
  DATABASE_URL: 'postgres://localhost/unused',
  BASE_PATH: '/hrt',
};

function configure(overrides: Record<string, string>) {
  setConfigForTesting(loadConfig({ ...env, ...overrides }));
}

test('resource limits reject invalid and overflowing values at startup', () => {
  for (const key of ['HTTP_MAX_IN_FLIGHT', 'HTTP_REQUEST_TIMEOUT_MS', 'PASSWORD_MAX_CONCURRENT',
    'DB_CONNECTION_TIMEOUT_MS', 'OAUTH_TIMEOUT_MS', 'OAUTH_MAX_CONCURRENT']) {
    for (const value of ['0', '-1', '1.5', '2147483648']) {
      assert.throws(() => configure({ [key]: value }), ConfigError);
    }
  }
});

test('a capacity slot is released exactly once, including on exception', async () => {
  const capacity = new Capacity();
  const release = capacity.acquire(1);
  assert.throws(() => capacity.acquire(1), CapacityExceeded);
  release();
  release();
  await assert.rejects(capacity.run(1, async () => {
    assert.throws(() => capacity.acquire(1), CapacityExceeded);
    throw new Error('work failed');
  }), /work failed/);
  assert.equal(await capacity.run(1, async () => 42), 42);
});

test('overload preserves probes and preflight, then admits work again', async t => {
  configure({ HTTP_MAX_IN_FLIGHT: '1', HTTP_REQUEST_TIMEOUT_MS: '45000' });
  const app = createApp();
  t.after(() => app.close());
  assert.equal(app.server.requestTimeout, 45000);
  assert.ok(app.server.headersTimeout <= 45000);

  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  app.get('/hrt/hold', async () => {
    started.resolve();
    await finish.promise;
    return { ok: true };
  });
  const first = app.inject({ method: 'GET', url: '/hrt/hold' }).then(response => response.statusCode);
  try {
    await started.promise;
    const busy = await app.inject({ method: 'GET', url: '/hrt/api/settings' });
    assert.equal(busy.statusCode, 503);
    assert.equal(busy.headers['retry-after'], '1');
    assert.equal(busy.json().code, 'UNAVAILABLE');
    for (const url of ['/hrt/health', '/hrt/mcp/health']) {
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 200);
    }
    const preflight = await app.inject({
      method: 'OPTIONS', url: '/hrt/api/settings', headers: { origin: env.PUBLIC_ORIGIN },
    });
    assert.equal(preflight.statusCode, 204);
  } finally {
    finish.resolve();
  }
  assert.equal(await first, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/hrt/api/settings' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/hrt/version' })).statusCode, 200);
});

test('password hashing and key derivation share a budget and overload stays distinct from wrong credentials', async t => {
  configure({ PASSWORD_MAX_CONCURRENT: '1' });
  const app = createApp();
  t.after(() => app.close());
  const key = await createUserKeyMaterial('example-password', 'example');
  await runPasswordWork(async () => {
    await assert.rejects(hashPassword('example-password'), CapacityExceeded);
    await assert.rejects(unwrapDek(key.wrappedDek, 'example-password', 'example'), CapacityExceeded);
    const response = await app.inject({
      method: 'POST', url: '/hrt/auth/register',
      payload: { username: 'example', password: 'example-password' },
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, 'UNAVAILABLE');
  });
  assert.equal(await unwrapDek(key.wrappedDek, 'example-password', 'example'), key.dek);
});

test('OAuth limits isolate providers and cancel stalled or oversized response bodies', async t => {
  configure({ OAUTH_MAX_CONCURRENT: '1', OAUTH_TIMEOUT_MS: '100' });
  const started = Promise.withResolvers<void>();
  const google = { clientId: 'example', clientSecret: 'example', redirectUri: 'https://hrt.test/callback' };
  let calls = 0;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls++;
    if (calls === 1) {
      return new Response(new ReadableStream({
        start(controller) {
          init.signal!.addEventListener('abort', () => controller.error(new Error('private transport detail')));
          started.resolve();
        },
      }));
    }
    if (calls === 2) return new Response('{}', { status: 400 });
    if (calls === 3) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); },
      cancel() { cancelled = true; },
    }));
    return Response.json({ data: { id: 'user' } });
  });
  const stalled = assert.rejects(fetchProfile('token'), { message: 'OAuth provider unavailable; please start sign-in again' });
  await started.promise;
  await assert.rejects(fetchProfile('token'), CapacityExceeded);
  await assert.rejects(exchangeGoogleCode(google, { code: 'code', nonce: 'nonce' }), /Google token exchange failed/);
  // AbortSignal.timeout uses an unreferenced timer.
  await Promise.race([stalled, delay(1500).then(() => { throw new Error('deadline missed'); })]);
  await assert.rejects(fetchProfile('token'), /OAuth provider unavailable/);
  assert.equal(cancelled, true);
  assert.equal((await fetchProfile('token')).id, 'user');
  assert.equal(calls, 4);
});

test('pool acquisition expires without leaking a waiter or interrupting a checked-out client', async () => {
  configure({ DB_CONNECTION_TIMEOUT_MS: '500' });
  const pg = await bootPostgres({ dir: './.pgdata-capacity', port: 55519, database: 'hrt_capacity' });
  try {
    getPool({ url: `postgres://postgres:postgres@127.0.0.1:${pg.port}/${pg.database}`, max: 1 });
    await useDatabase(pg);
    const pool = getPool();
    const held = await pool.connect();
    try {
      await assert.rejects(pool.connect(), isPoolTimeout);
      assert.equal(pool.waitingCount, 0);
    } finally {
      held.release();
    }
    const recovered = await pool.connect();
    recovered.release();
  } finally {
    await teardown(undefined, pg);
  }
});
