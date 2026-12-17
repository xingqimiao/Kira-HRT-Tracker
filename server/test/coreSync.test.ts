/**
 * The client's sync transport, tested against a real Core.
 *
 * `src/services/coreSync.ts` is the client half of the web app's record transport.
 * The risk this file exists to catch is that the two halves disagree about the
 * payload: the client adapter is written against the app's format while the server
 * produces it, and a mismatch would only surface as silently missing records in the
 * UI.
 *
 * So the round trip is exercised end to end — real Postgres, real HTTP, the app's
 * real merge engine — rather than asserting the shapes independently.
 */
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import type { Server } from 'node:http';

import { bootPostgres, useDatabase, startApiServer, teardown, call, type PostgresHandle } from './pg.ts';
import { registerAccount , TEST_KMS_CONFIG} from './helpers.ts';
import { getConfig, setConfigForTesting } from '../src/config.ts';
import { emptySyncState, mergeSyncStates, normalizeSyncState } from '../../src/utils/backup/syncMerge.ts';

let pg: PostgresHandle;
let server: Server | undefined;
let base = '';

before(async () => {
  setConfigForTesting({
    publicOrigin: 'https://hrt.test',
    apiOrigin: 'https://api.hrt.test',
    // Root mount: these suites exercise the routes, not the prefix. `mount.test.ts`
    // owns the prefix behaviour with a non-empty basePath.
    basePath: '',
    apiBaseUrl: 'https://api.hrt.test',
    port: 0,
    databaseUrl: '',
    kms: TEST_KMS_CONFIG,
    google: null,
    // v1 platform key: records seal under each account's DEK now, but this keeps any
    // legacy row readable and matches the other record suites.
    turnstile: null,
    fcm: null,
    x: null,
    sessionTtlMinutes: 30,
    rateLimits: { register: 1000, login: 1000, windowMs: 60_000 },
    // This suite exercises the replacement protocol; the default is off and the
    // dedicated test below turns it off again to prove that.
    restoreEnabled: true,
  });
  pg = await bootPostgres({ dir: './.pgdata-coresync', port: 55437, database: 'hrt_coresync' });
  await useDatabase(pg);
  ({ server, base } = await startApiServer());
}, { timeout: 180_000 });

after(async () => {
  await teardown(server, pg);
});

/** `apiFetch` resolves relative URLs, so a fetch wrapper injects the test origin. */
function installFetchOrigin(origin: string): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input;
    return original(url as RequestInfo, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function newAccount(): Promise<string> {
  const account = await registerAccount(base, { password: 'coresync-password' });
  return account.token;
}

/**
 * The same origin shim, plus a count of every request that went out.
 *
 * A sync's cost is measured in round trips, and a round trip is a network event
 * rather than a line of code — so it is counted at the only place that can see
 * one. Composed here rather than in each test so the two shims cannot disagree.
 */
function instrumentFetch(origin: string): { calls: () => number; restore: () => void } {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input;
    return original(url as RequestInfo, init);
  }) as typeof fetch;
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const nowH = () => Date.now() / 3_600_000;

/** `POST` with a JSON body, the shape `call` wants. */
const json = (body: unknown, token?: string): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

/**
 * Capture the batch writes a sync makes, so "what was uploaded" is an observable.
 *
 * Counting round trips cannot answer it — the delta is about the *body* of the one
 * request, and the difference between "one record" and "the whole history" is exactly
 * what has to be asserted.
 */
function captureWrites(origin: string): { writes: () => { records?: { id?: string }[] }[]; restore: () => void } {
  const original = globalThis.fetch;
  const writes: { records?: { id?: string }[] }[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input;
    if (
      String(url).includes('/api/records/batch')
      && init?.method === 'POST'
      && typeof init.body === 'string'
    ) {
      try {
        writes.push(JSON.parse(init.body));
      } catch {
        // Not our body shape; the sync would have failed on it anyway.
      }
    }
    return original(url as RequestInfo, init);
  }) as typeof fetch;
  return {
    writes: () => writes,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** One dose in the app's shape, with a fixed time so two calls hold the same record. */
function dose(id: string, timeH: number, doseMG = 5, updatedAt = 1) {
  return { id, route: 'injection', ester: 'EV', doseMG, timeH, extras: {}, updatedAt };
}

/** A payload carrying exactly `events`, in the shape `buildPayload` produces. */
function payloadOf(events: ReturnType<typeof dose>[], weight = 70) {
  const block = (rows: unknown[]) => ({
    events: rows, labResults: [], doseTemplates: [], quickDoses: [], journal: [],
    deletions: { events: {}, labResults: {}, doseTemplates: {}, journal: {}, quickDoses: {} },
  });
  return {
    version: 3,
    weight,
    weightUpdatedAt: 1,
    modes: { transfem: block(events), transmasc: block([]) },
  };
}

/** A payload carrying `count` doses, otherwise in the app's own shape. */
function payloadWith(count: number) {
  const t = nowH();
  const events = Array.from({ length: count }, (_, i) => ({
    id: `rt-${i}`, route: 'injection', ester: 'EV', doseMG: 5, timeH: t - i, extras: {}, updatedAt: Date.now(),
  }));
  const block = (rows: unknown[]) => ({
    events: rows, labResults: [], doseTemplates: [], quickDoses: [], journal: [],
    deletions: { events: {}, labResults: {}, doseTemplates: {}, journal: {} },
  });
  return {
    version: 3,
    weight: 70,
    modes: { transfem: block(events), transmasc: block([]) },
  };
}

/** A payload in the app's own shape, as `buildExportPayload` would emit. */
function appPayload() {
  const t = nowH();
  return {
    version: 3,
    weight: 72.5,
    modes: {
      transfem: {
        events: [
          { id: 'cs-e1', route: 'injection', ester: 'EV', doseMG: 5, timeH: t - 168, extras: {}, updatedAt: Date.now() },
          { id: 'cs-e2', route: 'injection', ester: 'EV', doseMG: 5, timeH: t - 336, extras: {}, updatedAt: Date.now() },
        ],
        labResults: [{ id: 'cs-l1', concValue: 190, unit: 'pg/ml', timeH: t - 100, updatedAt: Date.now() }],
        doseTemplates: [],
        quickDoses: [],
        journal: [{
          id: 'cs-j1',
          timeH: t - 50,
          updatedAt: Date.now(),
          urinaryTolerance: 3,
          symptoms: { liver: [], meningioma: ['tinnitus'], hyperkalemia: [] },
        }],
        deletions: { events: {}, labResults: {}, doseTemplates: {}, journal: {} },
      },
      transmasc: { events: [], labResults: [], doseTemplates: [], quickDoses: [], journal: [], deletions: { events: {}, labResults: {}, doseTemplates: {}, journal: {} } },
    },
  };
}

test('the client adapter pushes and reads back through the real server', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();

    const result = await syncWithCore(token, appPayload());
    assert.equal(result.state.version, 3);
    assert.equal(result.state.weight, 72.5, 'weight round-trips');
    const modes = result.state.modes as any;
    assert.equal(modes.transfem.events.length, 2, 'both doses came back');
    assert.equal(modes.transfem.labResults.length, 1, 'the lab came back');
    // A journal entry takes the new category through the real store and back. If
    // the head were unrecognised it would be counted into the unknown counter and
    // dropped here, rather than on a page.
    assert.equal(modes.transfem.journal.length, 1, 'the check-in came back');
    assert.equal(modes.transfem.journal[0].urinaryTolerance, 3);
    assert.deepEqual(modes.transfem.journal[0].symptoms.meningioma, ['tinnitus']);

    // And the app's own reader accepts what the Core returned — the actual
    // interop claim, not just that the JSON parses.
    const asState = normalizeSyncState(result.state);
    assert.equal(asState.modes.transfem.events.length, 2);
    assert.equal(asState.modes.transfem.labResults.length, 1);
    assert.equal(asState.modes.transfem.journal.length, 1);
    assert.equal(asState.weight, 72.5);
  } finally {
    restore();
  }
});

test('a sync costs a constant number of round trips, not one per record', async () => {
  const { syncWithCore } = await import('../../src/services/coreSync.ts');
  const token = await newAccount();

  const one = instrumentFetch(base);
  const oneStart = Date.now();
  await syncWithCore(token, payloadWith(1));
  const oneMs = Date.now() - oneStart;
  const oneCalls = one.calls();
  one.restore();

  const many = instrumentFetch(base);
  const manyStart = Date.now();
  await syncWithCore(token, payloadWith(20));
  const manyMs = Date.now() - manyStart;
  const manyCalls = many.calls();
  many.restore();

  console.log(`[measure] 1 record: ${oneCalls} round trips, ${oneMs}ms`);
  console.log(`[measure] 20 records: ${manyCalls} round trips, ${manyMs}ms`);

  assert.equal(manyCalls, oneCalls, 'a sync must not add a round trip per record');
  assert.ok(manyCalls <= 3, `expected a constant few round trips, got ${manyCalls}`);
});

test('an app-only settings change reaches the account and a second device', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore, readCoreState } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();
    const stamp = 1_700_000_000_000;

    // The shape `useCoreSync` pushes: `toLocalPayload(merged)`, whose `appState` is
    // the blob `toAppState` builds. Spelled out rather than built with the client
    // helper, so this stays a test of the server's absorption of that shape.
    const pushed = await syncWithCore(token, {
      ...appPayload(),
      appState: {
        modes: {
          transfem: { doseTemplates: [], quickDoses: [] },
          transmasc: { doseTemplates: [], quickDoses: [] },
        },
        settings: { theme: 'dark', lang: 'ja', calMethod: 'adaptive' },
        settingsUpdatedAt: stamp,
      },
    });

    // The account side: the server's own settings reader sees it.
    const server = await call(base, '/api/settings', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(server.body.appState.settings.theme, 'dark', 'the settings never reached the account');
    // `state` is no longer the server's echo — reassembling it decrypts the whole
    // history, which the delta exists to avoid. It is the payload this call pushed,
    // which is the account's state once everything was accepted.
    const pushedAppState = pushed.state!.appState as { settings?: { theme?: string } } | undefined;
    assert.equal(pushedAppState?.settings?.theme, 'dark', 'the result did not describe what was written');

    // The second device holds only the records, and the app's own reader has to find
    // the settings there — this is the claim the record transport was silently breaking.
    const asState = normalizeSyncState((await readCoreState(token)).payload);
    assert.equal(asState.appSettings?.theme, 'dark', 'the second device did not see the theme');
    assert.equal(asState.appSettings?.lang, 'ja');
    assert.equal(asState.appSettings?.calMethod, 'adaptive');
    assert.equal(asState.appSettingsUpdatedAt, stamp, 'the stamp did not survive the round trip');

    // And a merge of the two picks the account's copy rather than flip-flopping.
    const merged = mergeSyncStates(normalizeSyncState(appPayload()), asState);
    assert.equal(merged.merged.appSettings?.theme, 'dark');
  } finally {
    restore();
  }
});

/**
 * A bag the server has no use for still has to come back whole.
 *
 * `user_settings.app_state` is a plaintext projection on the way *in* — it keeps
 * only the keys a server-side reader needs, so a database dump cannot show
 * `hrtStartDate`. But the same column is the app's read path for its preferences,
 * and a projection is lossy. If the write half filters and the read half emits the
 * column, then every preference outside the whitelist is silently dropped from the
 * payload — and the client's whole-bag merge rule turns that drop into a
 * *deletion*, so the next device to sync erases the setting for good.
 *
 * The failure is invisible in a bag of one or two keys, which is what the existing
 * test above happens to use. This one states the round trip for the keys the
 * filter exists to hide.
 */
test('a filtered-out preference still survives the round trip', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore, readCoreState } = await import('../../src/services/coreSync.ts');
    const { userId, token } = await registerAccount(base, { password: 'coresync-password' });
    const stamp = 1_700_000_000_000;

    await syncWithCore(token, {
      ...appPayload(),
      appState: {
        modes: {
          transfem: { doseTemplates: [], quickDoses: [] },
          transmasc: { doseTemplates: [], quickDoses: [] },
        },
        settings: {
          theme: 'dark',
          lang: 'ja',
          hrtStartDate: '2024-03-14',          recheckIntervals: 'aggressive',
          aaChartMode: 'absolute',
          ocrModelTier: 'accurate',
          pkEngine: 'mihari',
        },
        settingsUpdatedAt: stamp,
      },
    });

    // The account's own reader, which is what the app consumes on boot.
    const asState = normalizeSyncState((await readCoreState(token)).payload);
    assert.equal(asState.appSettings?.hrtStartDate, '2024-03-14',
      'the HRT start date did not come back — the read half emitted the filtered column');
    assert.equal(asState.appSettings?.recheckIntervals, 'aggressive');
    assert.equal(asState.appSettings?.aaChartMode, 'absolute');
    assert.equal(asState.appSettings?.ocrModelTier, 'accurate');
    assert.equal(asState.appSettings?.pkEngine, 'mihari',
      'the engine preference did not come back, so the app would redraw on the other model');
    assert.equal(asState.appSettingsUpdatedAt, stamp, 'the bag stamp did not survive');

    // The database must not hold the health fact in the clear, even though the app
    // gets it back — this is the half the whitelist exists for. Read the column
    // itself rather than a route: the settings route assembles the sealed bag back
    // over the projection, so it deliberately *does* show these.
    const { getPool } = await import('../src/db.ts');
    const { rows } = await getPool().query<{ app_state: { settings?: Record<string, unknown> } | null }>(
      'SELECT app_state FROM user_settings WHERE user_id = $1',
      [userId],
    );
    const onDisk = rows[0]?.app_state?.settings ?? {};
    assert.equal(onDisk.hrtStartDate, undefined,
      'the HRT start date is sitting unencrypted in app_state');
    assert.equal(onDisk.theme, undefined, 'the theme is sitting unencrypted in app_state');
    assert.equal(onDisk.recheckIntervals, undefined, 'the re-check intervals are in the clear');
    assert.equal(onDisk.pkEngine, 'mihari',
      'the engine pref is read server-side, so it belongs in the plaintext projection');
  } finally {
    restore();
  }
});

test('a locked account reports locked rather than a generic failure', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore, CoreSyncError } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();
    await syncWithCore(token, appPayload());

    await call(base, '/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
    });

    // The distinction matters in the UI: `locked` prompts for a password, while a
    // generic failure would sign the user out or look like a network problem.
    await assert.rejects(
      () => syncWithCore(token, appPayload()),
      (error: unknown) =>
        error instanceof CoreSyncError && error.locked === true && error.status === 401,
    );
  } finally {
    restore();
  }
});

/**
 * An agent's settings write and a device's are one value seen by two readers.
 *
 * `hrt_update_settings` writes the `user_settings` columns; the browser reads
 * records. Before the settings row rode with the records read, an agent could
 * change the HRT mode or a PK override and the app would never hear — the gap
 * these drive end to end through the client's real transport.
 */
test('an agent settings change is visible to the app read', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { readCoreState } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();

    const set = await call(base, '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        hrt_mode: 'transmasc',
        calibration_method: 'ekf',
        calibration_history: 'forward',
        pk_params: { e2_kClear: 0.42 },
      }),
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));

    const asState = normalizeSyncState((await readCoreState(token)).payload);
    assert.equal(asState.appSettings?.hrtMode, 'transmasc', 'the browser read did not see the agent mode');
    assert.equal(asState.appSettings?.calMethod, 'ekf', 'the browser read did not see the agent calibration');
    assert.equal(asState.appSettings?.calHistoryMode, 'forward');
    assert.ok((asState.appSettingsUpdatedAt ?? 0) > 0, 'the bag stamp did not survive the read');
    assert.deepEqual(asState.pkParams, { e2_kClear: 0.42 }, 'the browser read did not see the agent override');
    assert.ok((asState.pkParamsUpdatedAt ?? 0) > 0, 'the override stamp did not survive the read');
  } finally {
    restore();
  }
});

test('a device PK override and weight reach the account the model reads', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore, toLocalPayload } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();
    const stamp = Date.now();

    // Exactly what `useCoreSync` hands the transport after a merge.
    await syncWithCore(token, toLocalPayload({
      ...emptySyncState(),
      weight: 64,
      weightUpdatedAt: stamp,
      pkParams: { e2_kClear: 0.42 },
      pkParamsUpdatedAt: stamp,
    }));

    const server = await call(base, '/api/settings', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(server.body.bodyWeightKg, 64, 'the weight never reached the setting the model reads');
    assert.equal(server.body.bodyWeightUpdatedAt, stamp, 'the weight stamp did not reach the setting');
    assert.deepEqual(server.body.pkParams, { e2_kClear: 0.42 }, 'the override never reached the setting');
    assert.equal(server.body.pkParamsUpdatedAt, stamp, 'the override stamp did not reach the setting');
  } finally {
    restore();
  }
});

// --- incremental push -------------------------------------------------------
//
// The push is a delta: the merged payload minus what the account's read already holds.
// A sync currently uploads the whole merged state, which is a write per record per
// sync — on a 353-record account, a few hundred KB for a single new dose. These tests
// are the reason `changedRecords` exists, and they are written against the real server
// so the two halves cannot drift.

test('a sync with nothing new sends no write at all', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();
    const t = nowH();
    const payload = payloadOf([dose('idle-1', t, 5), dose('idle-2', t - 24, 6)]);

    const first = captureWrites(base);
    try {
      await syncWithCore(token, payload);
    } finally {
      first.restore();
    }
    assert.equal(first.writes().length, 1, 'the first sync has to write');

    // The same account, read back and pushed again with fresh `updatedAt` stamps — the
    // bookkeeping the merge deliberately ignores. Nothing the server holds has changed.
    const again = captureWrites(base);
    try {
      await syncWithCore(token, payloadOf([dose('idle-1', t, 5, 9_999), dose('idle-2', t - 24, 6, 9_999)]));
    } finally {
      again.restore();
    }
    assert.equal(again.writes().length, 0, 'an unchanged account must not be rewritten');
  } finally {
    restore();
  }
});

test('a sync uploads only the records the account does not hold', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();
    const t = nowH();
    await syncWithCore(token, payloadOf([dose('delta-1', t, 5), dose('delta-2', t - 24, 6)]));

    const cap = captureWrites(base);
    try {
      // Two known doses with new bookkeeping stamps, plus one the account has never seen.
      await syncWithCore(token, payloadOf([
        dose('delta-1', t, 5, 9_999),
        dose('delta-2', t - 24, 6, 9_999),
        dose('delta-3', t - 48, 4),
      ]));
    } finally {
      cap.restore();
    }

    const writes = cap.writes();
    assert.equal(writes.length, 1, 'one batched request, not one per record');
    assert.deepEqual(
      writes[0].records?.map((r) => r.id),
      ['dose:transfem:delta-3'],
      'only the new record travelled',
    );
  } finally {
    restore();
  }
});

test('an edited dose is uploaded and its neighbours are not', async () => {
  const restore = installFetchOrigin(base);
  try {
    const { syncWithCore } = await import('../../src/services/coreSync.ts');
    const token = await newAccount();
    const t = nowH();
    await syncWithCore(token, payloadOf([dose('edit-1', t, 5), dose('edit-2', t - 24, 6)]));

    const cap = captureWrites(base);
    try {
      await syncWithCore(token, payloadOf([dose('edit-1', t, 8, 5), dose('edit-2', t - 24, 6, 5)]));
    } finally {
      cap.restore();
    }

    const writes = cap.writes();
    assert.equal(writes.length, 1);
    assert.deepEqual(
      writes[0].records?.map((r) => r.id),
      ['dose:transfem:edit-1'],
      'the edited dose, and only that one',
    );
  } finally {
    restore();
  }
});

test('a batch write can skip echoing the whole state', async () => {
  const token = await newAccount();
  const withState = await call(base, '/api/records/batch', json({
    records: [{ id: 'echo-1', takenAt: Date.now(), category: 'dose', data: { med_name: 'ECHO' } }],
  }, token));
  assert.deepEqual(withState.body.written, ['echo-1']);
  assert.ok(withState.body.state, 'the default still returns the state other callers read');

  const withoutState = await call(base, '/api/records/batch', json({
    records: [{ id: 'echo-2', takenAt: Date.now(), category: 'dose', data: { med_name: 'ECHO2' } }],
    echoState: false,
  }, token));
  assert.deepEqual(withoutState.body.written, ['echo-2']);
  assert.equal(withoutState.body.state, undefined, 'the state was skipped, not merely emptied');
  assert.deepEqual(withoutState.body.rejected, []);
});

test('skipping the state does not hide a refusal', async () => {
  // The client surfaces `rejected` as a failed sync and retries; losing it here would
  // make a refused record look like a clean sync.
  const token = await newAccount();
  const response = await call(base, '/api/records/batch', json({
    records: [{ id: 'skip-bad', takenAt: 'not a date', category: 'dose', data: { med_name: 'BAD' } }],
    echoState: false,
  }, token));
  assert.deepEqual(response.body.written, []);
  assert.equal(response.body.rejected?.[0]?.id, 'skip-bad');
  assert.ok(response.body.rejected?.[0]?.reason, 'the reason still travels');
});

test('a failed settings projection rolls back the entire batch', async () => {
  const token = await newAccount();
  const response = await call(base, '/api/records/batch', json({
    records: [
      { id: 'dose:transfem:rollback', takenAt: Date.now(), category: 'dose', data: { dose: 1 } },
      { id: 'scalar:weight', takenAt: Date.now(), category: 'setting', data: { value: 70, stamp: 1e100 } },
    ],
    echoState: false,
  }, token));
  assert.equal(response.status, 500);
  const read = await call(base, '/api/records', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(read.status, 200);
  assert.ok(!read.body.records.some((r: { id: string }) => r.id === 'dose:transfem:rollback'));
});

test('after a restore, old clients cannot write records or settings', async () => {
  const account = await registerAccount(base, { password: 'coresync-password' });
  const { getPool } = await import('../src/db.ts');
  await getPool().query('UPDATE users SET restore_generation = 1 WHERE id = $1', [account.userId]);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  const record = { id: 'dose:transfem:guarded', takenAt: Date.now(), category: 'dose', data: { dose: 1 } };
  for (const [path, method, body] of [
    ['/api/records', 'POST', record],
    ['/api/records/batch', 'POST', { records: [record], echoState: false }],
    ['/api/records/dose%3Atransfem%3Aguarded', 'DELETE', undefined],
    ['/api/settings', 'PATCH', { body_weight_kg: 70 }],
  ] as const) {
    const refused = await call(base, path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(refused.status, 409, `${method} ${path} must reject a missing generation`);
  }
  const accepted = await call(base, '/api/records/batch', {
    method: 'POST', headers: { ...headers, 'X-HRT-Restore-Generation': '1' },
    body: JSON.stringify({ records: [record], echoState: false }),
  });
  assert.equal(accepted.status, 200);
});

/** A wire record shaped the way `payloadToRecords` produces one. */
function wireDose(appId: string, doseMG: number) {
  return {
    id: `dose:transfem:${appId}`,
    takenAt: Date.now(),
    category: 'dose',
    data: { id: appId, doseMG, updatedAt: Date.now() },
  };
}

async function seed(token: string, records: unknown[]) {
  const response = await call(base, '/api/records/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ records, echoState: false }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.rejected, []);
}

test('a restore replaces the account with the snapshot and advances both counters', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  await seed(account.token, [
    wireDose('old-a', 1),
    wireDose('old-b', 2),
    { id: 'scalar:weight', takenAt: Date.now(), category: 'setting', data: { value: 70, stamp: Date.now() } },
  ]);

  const read = await call(base, '/api/records', { headers });
  assert.equal(read.status, 200);
  assert.equal(read.body.restoreGeneration, '0');

  const restored = await call(base, '/api/restore', {
    method: 'POST',
    headers,
    body: JSON.stringify({ expectedVersion: read.body.syncVersion, records: [wireDose('new-only', 3)] }),
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.restoreGeneration, '1');
  assert.ok(Number(restored.body.syncVersion) > read.body.syncVersion);

  const after = await call(base, '/api/records', { headers });
  assert.deepEqual(after.body.records.map((r: { id: string }) => r.id), ['dose:transfem:new-only']);
  assert.equal(after.body.restoreGeneration, '1');
  // The settings row is part of the replaced state: a weight the snapshot does not carry
  // is gone rather than surviving the restore.
  assert.equal(after.body.settings?.weight, undefined);
});

test('a restore made against a stale read is refused and changes nothing', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  await seed(account.token, [wireDose('kept', 1)]);
  const read = await call(base, '/api/records', { headers });

  // Another device writes after this caller's read. The snapshot alone does not know it.
  await seed(account.token, [wireDose('late-write', 2)]);

  const refused = await call(base, '/api/restore', {
    method: 'POST',
    headers,
    body: JSON.stringify({ expectedVersion: read.body.syncVersion, records: [wireDose('replacement', 3)] }),
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'restore version mismatch');

  const after = await call(base, '/api/records', { headers });
  assert.deepEqual(
    after.body.records.map((r: { id: string }) => r.id).sort(),
    ['dose:transfem:kept', 'dose:transfem:late-write'],
  );
  assert.equal(after.body.restoreGeneration, '0', 'a refused restore must not advance the epoch');
});

test('a malformed snapshot is refused before anything is deleted', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  await seed(account.token, [wireDose('survivor', 1)]);
  const read = await call(base, '/api/records', { headers });

  const attempt = async (records: unknown[]) => {
    const response = await call(base, '/api/restore', {
      method: 'POST',
      headers,
      body: JSON.stringify({ expectedVersion: read.body.syncVersion, records }),
    });
    assert.equal(response.status, 400, JSON.stringify(records));
  };
  // The payload's own id must agree with the id it is filed under, or the app can never
  // read it back.
  await attempt([{ id: 'dose:transfem:x', category: 'dose', data: { id: 'y' } }]);
  await attempt([{ id: 'dose:unknown:x', category: 'dose', data: { id: 'x' } }]);
  await attempt([{ id: 'dose:transfem:x', category: 'lab', data: { id: 'x' } }]);
  await attempt([wireDose('dup', 1), wireDose('dup', 2)]);
  await attempt([{ id: 'scalar:weight', category: 'setting', data: { value: 70, stamp: 'now' } }]);

  const after = await call(base, '/api/records', { headers });
  assert.deepEqual(after.body.records.map((r: { id: string }) => r.id), ['dose:transfem:survivor']);
});

test('a restore refuses rather than dropping a record id this version cannot name', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  await seed(account.token, [wireDose('known', 1)]);
  // A single-record write accepts any id, so an account can hold one the app's sync
  // protocol would never produce.
  const legacy = await call(base, '/api/records', {
    method: 'POST', headers,
    body: JSON.stringify({ id: 'legacy-1', takenAt: Date.now(), category: 'dose', data: { dose: 1 } }),
  });
  assert.equal(legacy.status, 201);
  const read = await call(base, '/api/records', { headers });

  const refused = await call(base, '/api/restore', {
    method: 'POST',
    headers,
    body: JSON.stringify({ expectedVersion: read.body.syncVersion, records: [wireDose('replacement', 3)] }),
  });
  assert.equal(refused.status, 409);
  const after = await call(base, '/api/records', { headers });
  assert.equal(after.body.records.length, 2, 'nothing was deleted');
});

test('after a real restore, a device holding the old generation must re-read before it writes', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  await seed(account.token, [wireDose('before', 1)]);
  const read = await call(base, '/api/records', { headers });

  const restored = await call(base, '/api/restore', {
    method: 'POST', headers,
    body: JSON.stringify({ expectedVersion: read.body.syncVersion, records: [wireDose('after', 2)] }),
  });
  assert.equal(restored.status, 200);

  const stale = await call(base, '/api/records/batch', {
    method: 'POST',
    headers: { ...headers, 'X-HRT-Restore-Generation': '0' },
    body: JSON.stringify({ records: [wireDose('ghost', 3)], echoState: false }),
  });
  assert.equal(stale.status, 409);

  const relearned = await call(base, '/api/records', { headers });
  assert.equal(relearned.body.restoreGeneration, '1');
  const accepted = await call(base, '/api/records/batch', {
    method: 'POST',
    headers: { ...headers, 'X-HRT-Restore-Generation': relearned.body.restoreGeneration },
    body: JSON.stringify({ records: [wireDose('after-relearn', 4)], echoState: false }),
  });
  assert.equal(accepted.status, 200);
});

test('a delta read made after a restore returns every restored row', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  await seed(account.token, [wireDose('gone', 1)]);
  const read = await call(base, '/api/records', { headers });

  await call(base, '/api/restore', {
    method: 'POST', headers,
    body: JSON.stringify({
      expectedVersion: read.body.syncVersion,
      records: [wireDose('a', 1), wireDose('b', 2)],
    }),
  });

  // The old watermark must not skip the replacement: the restore stamped every row
  // above it, which is what makes a delta read the whole new set.
  const delta = await call(base, `/api/records?since=${read.body.syncVersion}`, { headers });
  assert.equal(delta.status, 200);
  assert.deepEqual(
    delta.body.records.map((r: { id: string }) => r.id).sort(),
    ['dose:transfem:a', 'dose:transfem:b'],
  );
  assert.equal(delta.body.restoreGeneration, '1');
});


test('a deployment that has not enabled restore refuses to replace an account', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  await seed(account.token, [wireDose('kept-disabled', 1)]);
  const read = await call(base, '/api/records', { headers });
  assert.equal(read.body.restoreEnabled, true, 'an enabled deployment advertises the capability');

  setConfigForTesting({ ...getConfig(), restoreEnabled: false });
  try {
    const hidden = await call(base, '/api/records', { headers });
    assert.equal(hidden.body.restoreEnabled, false, 'a disabled deployment hides the capability from the app');
    const refused = await call(base, '/api/restore', {
      method: 'POST',
      headers,
      body: JSON.stringify({ expectedVersion: read.body.syncVersion, records: [wireDose('nope', 2)] }),
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'restore is disabled on this deployment');
  } finally {
    setConfigForTesting({ ...getConfig(), restoreEnabled: true });
  }

  const after = await call(base, '/api/records', { headers });
  assert.deepEqual(after.body.records.map((r: { id: string }) => r.id), ['dose:transfem:kept-disabled']);
  assert.equal(after.body.restoreGeneration, '0', 'a refused restore must not advance the epoch');
});

test('disabling restore does not disable the generation gate', async () => {
  const account = await registerAccount(base, { password: 'restore-password' });
  const { getPool } = await import('../src/db.ts');
  await getPool().query('UPDATE users SET restore_generation = 1 WHERE id = $1', [account.userId]);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` };
  const record = wireDose('stale-writer', 1);

  setConfigForTesting({ ...getConfig(), restoreEnabled: false });
  try {
    const refused = await call(base, '/api/records/batch', {
      method: 'POST', headers,
      body: JSON.stringify({ records: [record], echoState: false }),
    });
    assert.equal(refused.status, 409, 'a stale epoch is refused even with the route disabled');
    const accepted = await call(base, '/api/records/batch', {
      method: 'POST',
      headers: { ...headers, 'X-HRT-Restore-Generation': '1' },
      body: JSON.stringify({ records: [record], echoState: false }),
    });
    assert.equal(accepted.status, 200);
  } finally {
    setConfigForTesting({ ...getConfig(), restoreEnabled: true });
  }
});

test('the device time zone is available to MCP and excluded from the plaintext settings projection', async () => {
  const account = await registerAccount(base, { password: 'time-context-test' });
  const response = await fetch(base + '/api/settings/device-timezone', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + account.token },
    body: JSON.stringify({ zone: 'Asia/Shanghai' }),
  });
  assert.equal(response.status, 200);
  const { AccountService } = await import('../src/accounts.ts');
  const ctx = await AccountService.resolveApiContext(account.token);
  assert.ok(ctx && !('denied' in ctx));
  const accountSettings = await AccountService.getSettings(ctx);
  assert.equal((accountSettings.appState?.settings as Record<string, unknown>)?.last_known_timezone, 'Asia/Shanghai');
  const { getPool } = await import('../src/db.ts');
  const { rows } = await getPool().query('SELECT app_state FROM user_settings WHERE user_id = $1', [account.userId]);
  assert.equal(rows[0].app_state?.settings?.last_known_timezone, undefined);
});
