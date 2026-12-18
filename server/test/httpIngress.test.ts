import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { AccountService } from '../src/accounts.ts';
import type { AuthContext } from '../src/types.ts';
import { getConfig, setConfigForTesting } from '../src/config.ts';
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

test('HTTP ingress enforces identity boundaries and consistently reports oversized bodies', async () => {
    configureIngress();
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
                headers: { authorization: `Bearer invalid-${status}-${Math.random()}` },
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

test('session-only routes refuse agent credentials before resolving a key or reading the body', async t => {
    configureIngress();
    const app = createApp();
    t.after(() => app.close());
    const resolve = t.mock.method(AccountService, 'resolveApiContext', async () => null);
    for (const url of ['/auth/password', '/auth/account/delete', '/auth/sessions/revoke',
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
        headers: { authorization: 'Bearer hrt_example' }, payload,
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
            headers: { authorization: 'Bearer hrt_test' },
        });
        assert.equal(response.statusCode, status);
    }
    assert.equal(resolve.mock.callCount(), 2);
});
