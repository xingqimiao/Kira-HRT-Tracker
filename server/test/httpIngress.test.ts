import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request, type ClientRequest, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { AccountService } from '../src/accounts.ts';
import { CapacityExceeded } from '../src/capacity.ts';
import { resetVersionCacheForTesting } from '../src/http/public.ts';
import { RecordService } from '../src/records.ts';
import type { AuthContext } from '../src/types.ts';
import { getConfig, resourceLimits, setConfigForTesting } from '../src/config.ts';
import { createApp, startServer, resetRateLimits } from '../src/http.ts';

function configureIngress() {
    setConfigForTesting({
        publicOrigin: 'https://hrt.test',
        apiOrigin: 'https://api.hrt.test',
        apiBaseUrl: 'https://api.hrt.test',
        basePath: '',
        port: 0,
        databaseUrl: '',
        kms: null,
        google: null,
        x: null,
        fcm: null,
        turnstile: null,
        sessionTtlMinutes: 30,
        rateLimits: { login: 2, register: 10, windowMs: 60_000 },
    });
    resetRateLimits();
}

test('JSON validation preserves authentication order and public error envelopes', async () => {
    configureIngress();
    const app = createApp();
    try {
        const denied = await app.inject({ method: 'POST', url: '/api/records/batch', payload: '{' });
        assert.equal(denied.statusCode, 401, 'authentication must run before body parsing');

        const badLogin = await app.inject({
            method: 'POST', url: '/auth/login',
            payload: { username: 'example', password: ['PRIVATE_MARKER'] },
        });
        assert.equal(badLogin.statusCode, 401);
        assert.deepEqual(badLogin.json(), {
            code: 'INVALID_CREDENTIALS', message: 'invalid credentials', error: 'invalid credentials',
        });

        const badShare = await app.inject({
            method: 'POST', url: '/api/shares/access', payload: { token: {} },
        });
        assert.equal(badShare.statusCode, 404);
        assert.equal(badShare.json().code, 'SHARE_NOT_FOUND');
    } finally {
        await app.close();
        resetRateLimits();
    }
});

test('HTTP ingress enforces identity boundaries and consistently reports oversized bodies', async t => {
    configureIngress();
    t.mock.method(AccountService, 'resolveApiContext', async () => null);
    const app = await startServer(0, '127.0.0.1');
    const server = app.server;
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    try {
        for (const path of ['/HEALTH', '/health/', '/api/tokens-extra']) {
            const response = await fetch(base + path);
            assert.equal(response.status, 404, path);
            assert.equal(response.headers.has('x-powered-by'), false);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            await response.json();
        }

        for (const provider of ['x', 'google']) {
            for (const [method, path] of [
                ['GET', `/auth/${provider}/start?purpose=link`],
                ['POST', `/auth/oauth/${provider}/unlink`],
            ]) {
                const response = await fetch(base + path, {
                    method,
                    headers: { authorization: 'Bearer hrt_test-only' },
                });
                assert.equal(response.status, 403, path);
                await response.text();
            }
        }

        const invalidJson = await fetch(base + '/auth/login', { method: 'POST', body: '{' });
        assert.equal(invalidJson.status, 400);
        await invalidJson.text();

        for (const status of [401, 401, 429]) {
            const response = await fetch(base + '/auth/keys/rotate', {
                method: 'POST',
                headers: { authorization: `Bearer ks_invalid-${status}-${Math.random()}` },
            });
            assert.equal(response.status, status);
            await response.text();
        }

        for (const headers of [
            { 'Content-Length': '17000' },
            { 'Transfer-Encoding': 'chunked' },
        ]) {
            const result = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
                const req = request(base + '/api/shares/access', { method: 'POST', headers }, res => {
                    res.setEncoding('utf8');
                    let body = '';
                    res.on('data', chunk => { body += chunk; });
                    res.on('end', () => resolve({ status: res.statusCode, body }));
                    res.on('error', reject);
                });
                req.on('error', reject);
                req.end('x'.repeat(17_000));
            });
            assert.equal(result.status, 413);
            assert.match(result.body, /PAYLOAD_TOO_LARGE/);
        }
    } finally {
        await app.close();
        resetRateLimits();
    }
});

test('large-body limits share early admission and hold capacity until admitted work ends', { timeout: 5_000 }, async t => {
    configureIngress();
    setConfigForTesting({
        ...getConfig(),
        restoreEnabled: true,
        resources: { ...resourceLimits(), largeBodyConcurrency: 1 },
    });
    t.mock.method(AccountService, 'resolveApiContext', async () => ({ userId: 'test-user', recordKey: 'test-only' }));
    t.mock.method(AccountService, 'hasBoundCredentials', async () => true);
    let started = Promise.withResolvers<void>();
    let finish = Promise.withResolvers<void>();
    t.mock.method(RecordService, 'putMany', async () => {
        started.resolve();
        await finish.promise;
        return { ok: true, written: [], rejected: [] };
    });
    t.mock.method(RecordService, 'replaceForRestore', async () => ({ syncVersion: '1', restoreGeneration: '1' }));

    const app = createApp();
    let intake = Promise.withResolvers<ServerResponse>();
    app.addHook('preParsing', async (req, reply) => {
        if (req.url === '/api/records/batch') intake.resolve(reply.raw);
    });
    app.post('/small-upload', async () => ({ ok: true }));
    const clients: ClientRequest[] = [];
    t.after(async () => {
        for (const client of clients) client.destroy();
        finish.resolve();
        await app.close();
    });
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const authorization = 'Bearer hrt_test';
    const batch = JSON.stringify({ records: [], echoState: false });
    const openBatch = () => {
        const client = request(base + '/api/records/batch', {
            method: 'POST',
            headers: { authorization, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(batch) },
        });
        client.on('error', () => {});
        clients.push(client);
        return client;
    };
    const restore = (payload = JSON.stringify({ expectedVersion: '0', records: [] }), authenticated = true) => app.inject({
        method: 'POST', url: '/api/restore', payload,
        headers: { 'Content-Type': 'application/json', ...(authenticated ? { authorization } : {}) },
    });

    const upload = openBatch();
    upload.flushHeaders();
    const uploadClosed = once(await intake.promise, 'close');
    const busy = await restore('{');
    assert.equal(busy.statusCode, 503, 'admission must run before JSON parsing');
    assert.equal(busy.headers['retry-after'], '1');
    assert.equal(busy.json().code, 'UNAVAILABLE');
    assert.equal((await restore('{', false)).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/small-upload', payload: {} })).statusCode, 200);
    assert.equal((await app.inject({ url: '/health' })).statusCode, 200);

    upload.destroy();
    await uploadClosed;
    assert.equal((await restore('{')).statusCode, 400, 'an aborted upload must free its slot');
    assert.equal((await restore()).statusCode, 200, 'a parse error must free its slot');

    for (const outcome of ['fulfilled', 'rejected']) {
        intake = Promise.withResolvers<ServerResponse>();
        started = Promise.withResolvers<void>();
        finish = Promise.withResolvers<void>();
        const handling = openBatch();
        handling.end(batch);
        const handlerClosed = once(await intake.promise, 'close');
        await started.promise;
        handling.destroy();
        await handlerClosed;
        assert.equal((await restore()).statusCode, 503, 'disconnected handlers can still retain the body');
        if (outcome === 'rejected') finish.reject(new CapacityExceeded());
        else finish.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal((await restore()).statusCode, 200, `${outcome} handlers must free their slot`);
    }

});

test('session-only routes refuse agent credentials before resolving a key or reading the body', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    const resolve = t.mock.method(AccountService, 'resolveApiContext', async () => null);
    for (const url of ['/auth/password', '/auth/keys/rotate', '/auth/account/delete', '/auth/sessions/revoke',
        '/api/settings/device-timezone', '/api/tokens', '/auth/oauth/google/unlink']) {
        const response = await app.inject({
            method: 'POST', url, headers: { authorization: 'Bearer hrt_test' }, payload: '{',
        });
        assert.equal(response.statusCode, 403, url);
        assert.equal(response.json().code, 'FORBIDDEN');
    }
    assert.equal(resolve.mock.callCount(), 0);
});

test('parallel account requests each resolve once and retain their own restore generation', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    const resolve = t.mock.method(AccountService, 'resolveApiContext', async (token: string) => {
        await new Promise<void>(done => setImmediate(done));
        return { userId: token.slice(4), recordKey: 'test-only' };
    });
    t.mock.method(AccountService, 'getSettings', async (ctx: AuthContext) => ({
        user: ctx.userId, generation: ctx.restoreGeneration,
    }));
    t.mock.method(AccountService, 'hasBoundCredentials', async () => false);
    await Promise.all(['one', 'two', 'three'].map(async (user, index) => {
        const response = await app.inject({
            method: 'GET', url: '/api/settings',
            headers: { authorization: 'Bearer hrt_' + user, 'x-hrt-restore-generation': String(index) },
        });
        assert.deepEqual(response.json(), { user, generation: String(index) });
    }));
    assert.equal(resolve.mock.callCount(), 3);
    const gated = await app.inject({
        method: 'POST', url: '/api/records', payload: '{', headers: { authorization: 'Bearer hrt_one' },
    });
    assert.equal(gated.statusCode, 403);
    assert.equal(gated.json().code, 'ACCOUNT_INCOMPLETE');
    assert.equal(resolve.mock.callCount(), 4);
});

test('OAuth starts share an IP limit across providers and reserve the session check for linking', async t => {
    configureIngress();
    setConfigForTesting({ ...getConfig(), rateLimits: { ...getConfig().rateLimits, register: 2 } });
    const app = createApp();
    t.after(() => app.close());
    const start = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: 'Bearer hrt_test' } });
    // Ordinary login reaches the provider configuration check.
    assert.equal((await start('/auth/google/start')).json().code, 'NOT_CONFIGURED');
    assert.equal((await start('/auth/x/start?purpose=link')).statusCode, 403);
    assert.equal((await start('/auth/google/start?purpose=link')).statusCode, 429);
    const register = await app.inject({ method: 'POST', url: '/auth/register', payload: '{' });
    assert.equal(register.statusCode, 400, 'registration has its own counter');
});

test('rotation charges IP before authentication and account after body validation', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    const resolve = t.mock.method(AccountService, 'resolveApiContext', async () => ({
        userId: 'same-account', recordKey: 'test-only',
    }));
    const rotate = t.mock.method(AccountService, 'rotateKeys', async () => ({
        ok: false, error: 'password is incorrect',
    }));
    const attempt = (ip: string, payload = '{"password":"invalid-test"}') => app.inject({
        method: 'POST', url: '/auth/keys/rotate', remoteAddress: ip,
        headers: { authorization: 'Bearer ks_example' }, payload,
    });
    assert.equal((await attempt('192.0.2.1', '{')).statusCode, 400);
    assert.equal((await attempt('192.0.2.1')).statusCode, 400);
    assert.equal((await attempt('192.0.2.1')).statusCode, 429);
    assert.equal(resolve.mock.callCount(), 2);
    assert.equal((await attempt('192.0.2.2')).statusCode, 400);
    assert.equal((await attempt('192.0.2.3')).statusCode, 429);
    assert.equal(rotate.mock.callCount(), 2);
});

test('denied requests never reach preHandler even when onSend is delayed', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    let entered = 0;
    app.addHook('preHandler', async () => { entered++; });
    app.addHook('onSend', async (_req, reply, payload) => {
        await new Promise<void>(resolve => setImmediate(resolve));
        reply.header('x-send-hook', 'ran');
        return payload;
    });
    const response = await app.inject({
        method: 'POST', url: '/api/tokens', headers: { authorization: 'Bearer hrt_test' }, payload: {},
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers['x-send-hook'], 'ran');
    assert.equal(entered, 0);
});

test('reject ambiguous query and header values before business logic', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    const resolve = t.mock.method(AccountService, 'resolveApiContext', async () => null);
    for (const url of ['/auth/google/start?purpose=link&purpose=login', '/version?nonce=a%0Ab']) {
        const response = await app.inject({ url });
        assert.equal(response.statusCode, 400, url);
        assert.equal(response.headers['x-probe-nonce'], undefined);
    }
    for (const headers of [
        { authorization: 'Bearer hrt_test', 'x-hrt-restore-generation': '1, 2' },
        { authorization: 'Bearer hrt_test, Bearer hrt_other' },
    ]) {
        assert.equal((await app.inject({ url: '/api/records', headers })).statusCode, 400);
    }
    assert.equal(resolve.mock.callCount(), 0);
});

test('preflight follows the router mount even for unregistered paths', async t => {
    configureIngress();
    setConfigForTesting({ ...getConfig(), basePath: '/hrt' });
    const app = createApp();
    t.after(() => app.close());
    const check = (url: string) => app.inject({
        method: 'OPTIONS', url, headers: { origin: 'https://hrt.test' },
    });
    for (const url of ['/hrt', '/hrt/', '/hrt/unknown?path=/outside', '/hrt/health']) {
        assert.equal((await check(url)).statusCode, 204, url);
    }
    for (const url of ['/hrt-other/auth/login', '/outside?path=/hrt']) {
        assert.equal((await check(url)).statusCode, 404, url);
    }
});

test('IP budget stops credential lookup before parsing a rotation body', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    const resolve = t.mock.method(AccountService, 'resolveApiContext', async () => null);
    for (const status of [401, 401, 429]) {
        const response = await app.inject({
            method: 'POST', url: '/auth/keys/rotate', payload: '{',
            headers: { authorization: 'Bearer ks_test' },
        });
        assert.equal(response.statusCode, status);
    }
    assert.equal(resolve.mock.callCount(), 2);
});

test('every registered route declares access control or belongs to the audited public allowlist', async t => {
    configureIngress();
    const app = createApp();
    const collected: { method: string; url: string; access?: string; methodNotAllowed?: boolean }[] = [];
    app.addHook('onRoute', route => {
        const methods = Array.isArray(route.method) ? route.method : [route.method];
        for (const method of methods) {
            collected.push({
                method,
                url: route.url,
                access: route.config?.access,
                methodNotAllowed: route.config?.methodNotAllowed,
            });
        }
    });
    t.after(() => app.close());
    await app.ready();

    assert.ok(collected.length >= 50, `expected full route table, got only ${collected.length}`);

    const PUBLIC_ROUTES = new Set([
        'GET /health',
        'HEAD /health',
        'GET /version',
        'GET /mcp/health',
        'GET /stats',
        'POST /auth/register',
        'POST /auth/login',
        'POST /auth/logout',
        'GET /auth/google/start',
        'GET /auth/google/callback',
        'POST /auth/google/exchange',
        'GET /auth/x/start',
        'GET /auth/x/callback',
        'POST /auth/x/exchange',
        'GET /auth/avatar/:id(^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)',
        'POST /api/shares/access',
        'GET /api/supporters',
        'POST /api/supporters/apply',
        'POST /api/supporters/kofi',
        'POST /api/supporters/bmc',
        'POST /api/supporters/afdian',
        'POST /mcp',
    ]);

    for (const route of collected) {
        if (route.method === 'OPTIONS' || route.methodNotAllowed) continue;
        if (route.access) continue;
        if (route.url.startsWith('/api/supporters/admin/')) continue;
        const key = `${route.method} ${route.url}`;
        assert.ok(
            PUBLIC_ROUTES.has(key),
            `unclassified route without config.access: ${key}`,
        );
    }
});

test('/health accepts only GET and HEAD and rejects POST before parsing body', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
    const head = await app.inject({ method: 'HEAD', url: '/health' });
    assert.equal(head.statusCode, 200);
    assert.equal(head.body, '');
    const post = await app.inject({ method: 'POST', url: '/health', payload: '{' });
    assert.equal(post.statusCode, 405);
    assert.equal(post.json().code, 'METHOD_NOT_ALLOWED');
});

test('/mcp enforces stricter IP limit for anonymous requests while keeping authenticated bucket separate', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const headers = { 'content-type': 'application/json', accept: 'application/json' };

    for (let i = 0; i < 20; i++) {
        const res = await app.inject({ method: 'POST', url: '/mcp', remoteAddress: '198.51.100.10', headers, payload });
        assert.equal(res.statusCode, 200, `anon request ${i + 1}`);
    }
    const blocked = await app.inject({ method: 'POST', url: '/mcp', remoteAddress: '198.51.100.10', headers, payload });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers['retry-after'], '60');

    // A caller with a Bearer token from the same IP uses the authenticated bucket.
    const authed = await app.inject({
        method: 'POST', url: '/mcp', remoteAddress: '198.51.100.10',
        headers: { ...headers, authorization: 'Bearer hrt_example_token' },
        payload,
    });
    assert.equal(authed.statusCode, 200);
});

test('public auth/version routes enforce IP limits and /version deduplicates concurrent GitHub fetches', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());

    // OAuth exchange shares the login-sized IP bucket (configured as 2 in configureIngress).
    t.mock.method(AccountService, 'completeProviderSignIn', async () => ({
        ok: false, error: 'this sign-in link expired or was already used',
    }));
    for (const status of [400, 400, 429]) {
        const res = await app.inject({
            method: 'POST', url: '/auth/google/exchange', remoteAddress: '198.51.100.20',
            payload: { code: 'bad' },
        });
        assert.equal(res.statusCode, status);
    }

    // /version coalesces concurrent upstream GitHub release fetches (singleflight).
    const prevCheck = process.env.SELF_HOST_UPDATE_CHECK;
    const prevVersion = process.env.APP_VERSION;
    process.env.SELF_HOST_UPDATE_CHECK = '1';
    process.env.APP_VERSION = '2.6.0';
    resetVersionCacheForTesting();
    t.after(() => {
        if (prevCheck === undefined) delete process.env.SELF_HOST_UPDATE_CHECK;
        else process.env.SELF_HOST_UPDATE_CHECK = prevCheck;
        if (prevVersion === undefined) delete process.env.APP_VERSION;
        else process.env.APP_VERSION = prevVersion;
        resetVersionCacheForTesting();
    });

    let fetchCount = 0;
    const releaseFetch = Promise.withResolvers<void>();
    t.mock.method(globalThis, 'fetch', async () => {
        fetchCount++;
        await releaseFetch.promise;
        return Response.json([{ tag_name: 'self-host-v2.6.2', draft: false, html_url: 'https://github.com/example/r/2.6.2' }]);
    });

    const pending = Array.from({ length: 5 }, () =>
        app.inject({ method: 'GET', url: '/version', remoteAddress: '198.51.100.21' }),
    );
    await new Promise(resolve => setImmediate(resolve));
    releaseFetch.resolve();
    const responses = await Promise.all(pending);
    assert.equal(fetchCount, 1);
    for (const res of responses) {
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().latest, '2.6.2');
        assert.equal(res.json().updateAvailable, true);
    }
});

test('OAuth callbacks redirect back to the app on CapacityExceeded or DB pool timeout instead of returning raw JSON 503', async t => {
    configureIngress();
    setConfigForTesting({
        ...getConfig(),
        resources: { ...resourceLimits(), httpConcurrency: 1 },
    });
    const app = createApp();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    app.get('/hold-callback-test', async () => {
        started.resolve();
        await finish.promise;
        return { ok: true };
    });
    t.after(() => app.close());

    // 1) Provider/callback throws CapacityExceeded or pg-pool timeout inside handler.
    t.mock.method(AccountService, 'completeGoogleCallback', async () => {
        throw new CapacityExceeded();
    });
    t.mock.method(AccountService, 'completeXCallback', async () => {
        throw new Error('timeout exceeded when trying to connect');
    });

    const googleRes = await app.inject({ method: 'GET', url: '/auth/google/callback?code=abc' });
    assert.equal(googleRes.statusCode, 302);
    assert.match(String(googleRes.headers.location), /^https:\/\/hrt\.test\/auth\/google\/callback\?error=service\+busy/);

    const xRes = await app.inject({ method: 'GET', url: '/auth/x/callback?code=abc' });
    assert.equal(xRes.statusCode, 302);
    assert.match(String(xRes.headers.location), /^https:\/\/hrt\.test\/auth\/x\/callback\?error=service\+busy/);

    // 2) Global httpConcurrency full in preHandler also redirects back to the app.
    const holder = app.inject({ method: 'GET', url: '/hold-callback-test' });
    try {
        await started.promise;
        const saturated = await app.inject({ method: 'GET', url: '/auth/google/callback?code=abc' });
        assert.equal(saturated.statusCode, 302);
        assert.match(String(saturated.headers.location), /^https:\/\/hrt\.test\/auth\/google\/callback\?error=service\+busy/);
    } finally {
        finish.resolve();
        await holder;
    }
});
