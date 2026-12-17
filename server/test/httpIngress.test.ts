import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { setConfigForTesting } from '../src/config.ts';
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
