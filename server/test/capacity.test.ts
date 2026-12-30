import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Capacity, CapacityExceeded, runPasswordWork } from '../src/capacity.ts';
import { ConfigError, loadConfig, setConfigForTesting } from '../src/config.ts';
import { createApp, resetRateLimits } from '../src/http.ts';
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
  for (const key of ['HTTP_MAX_IN_FLIGHT', 'HTTP_MAX_LARGE_BODIES_IN_FLIGHT', 'HTTP_REQUEST_TIMEOUT_MS', 'PASSWORD_MAX_CONCURRENT',
    'PASSWORD_QUEUE_TIMEOUT_MS', 'DB_CONNECTION_TIMEOUT_MS', 'OAUTH_TIMEOUT_MS', 'OAUTH_MAX_CONCURRENT']) {
    for (const value of ['0', '-1', '1.5', '2147483648']) {
      assert.throws(() => configure({ [key]: value }), ConfigError);
    }
  }
  for (const value of ['-1', '1.5', '2147483648']) {
    assert.throws(() => configure({ PASSWORD_QUEUE_MAX: value }), ConfigError);
  }
  const zeroQueue = loadConfig({ ...env, PASSWORD_QUEUE_MAX: '0' });
  assert.equal(zeroQueue.resources?.largeBodyConcurrency, 12);
  assert.equal(zeroQueue.resources?.passwordQueueMax, 0);
  assert.equal(zeroQueue.resources?.requestTimeoutMs, 30_000);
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

test('overload preserves probes, preflight, and early auth rejections, then admits work again', async t => {
  configure({ HTTP_MAX_IN_FLIGHT: '1', HTTP_REQUEST_TIMEOUT_MS: '45000' });
  resetRateLimits();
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
    // Unauthenticated requests to protected routes still fail fast in onRequest (401).
    assert.equal((await app.inject({ method: 'GET', url: '/hrt/api/settings' })).statusCode, 401);
    // Requests reaching preHandler are shed with 503 + Retry-After.
    const busy = await app.inject({ method: 'GET', url: '/hrt/version' });
    assert.equal(busy.statusCode, 503);
    assert.equal(busy.headers['retry-after'], '1');
    assert.equal(busy.json().code, 'UNAVAILABLE');
    for (const [method, url] of [['GET', '/hrt/health'], ['HEAD', '/hrt/health'], ['GET', '/hrt/mcp/health']] as const) {
      assert.equal((await app.inject({ method, url })).statusCode, 200);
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

test('slow request bodies on REST and /mcp must not exhaust global capacity for other routes', async t => {
  configure({ HTTP_MAX_IN_FLIGHT: '8', HTTP_REQUEST_TIMEOUT_MS: '30000' });
  resetRateLimits();
  const app = createApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as net.AddressInfo;
  const sockets: net.Socket[] = [];
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await app.close();
  });

  // Open more slow connections than HTTP_MAX_IN_FLIGHT across both REST and /mcp.
  const targets = ['/hrt/auth/x/exchange', '/hrt/mcp'];
  for (const target of targets) {
    for (let i = 0; i < 10; i++) {
      const s = net.connect(port, '127.0.0.1');
      s.on('error', () => {});
      s.write(
        `POST ${target} HTTP/1.1\r\n` +
        'Host: api.hrt.test\r\n' +
        'Content-Type: application/json\r\n' +
        'Content-Length: 1000\r\n\r\n{"partial',
      );
      sockets.push(s);
    }
  }
  await delay(250);

  const res = await fetch(`http://127.0.0.1:${port}/hrt/version`);
  assert.equal(res.status, 200);
});

test('password hashing and key derivation share a budget and overload stays distinct from wrong credentials', async t => {
  configure({ PASSWORD_MAX_CONCURRENT: '1', PASSWORD_QUEUE_MAX: '0' });
  resetRateLimits();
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

test('password work queues brief bursts, rejects queue overflow, and times out stalled waiters cleanly', async () => {
  configure({ PASSWORD_MAX_CONCURRENT: '1', PASSWORD_QUEUE_MAX: '1', PASSWORD_QUEUE_TIMEOUT_MS: '120' });
  const hold = Promise.withResolvers<void>();
  const activeEntered = Promise.withResolvers<void>();

  const first = runPasswordWork(async () => {
    activeEntered.resolve();
    await hold.promise;
    return 'first';
  });
  await activeEntered.promise;

  // One waiter fits in the bounded queue; a second waiter overflows immediately.
  const queued = runPasswordWork(async () => 'queued');
  await assert.rejects(runPasswordWork(async () => 'overflow'), CapacityExceeded);

  hold.resolve();
  assert.equal(await first, 'first');
  assert.equal(await queued, 'queued');

  // A waiter that exceeds PASSWORD_QUEUE_TIMEOUT_MS rejects without leaking a slot.
  const stall = Promise.withResolvers<void>();
  const stallEntered = Promise.withResolvers<void>();
  const stalled = runPasswordWork(async () => {
    stallEntered.resolve();
    await stall.promise;
    return 'done';
  });
  await stallEntered.promise;
  await assert.rejects(runPasswordWork(async () => 'timed-out'), CapacityExceeded);
  stall.resolve();
  assert.equal(await stalled, 'done');
  assert.equal(await runPasswordWork(async () => 'recovered'), 'recovered');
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
