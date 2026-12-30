/**
 * The encrypted record store, driven through the routes the app actually calls.
 *
 * This suite exists because the failure it guards against is data loss, not a crash.
 * The app's `applyRemote` writes whatever the server sends, so a read that came back
 * empty would overwrite the local copy with nothing, and then push that emptying back
 * to the account. The records are gone and every step looked successful.
 *
 * So these assertions are about what comes back, and about not losing anything.
 */
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import type { Server } from 'node:http';

import {
  bootPostgres, useDatabase, startApiServer, teardown, call,
  type PostgresHandle,
} from './pg.ts';
import { registerAccount, registerAccountWithKey , TEST_KMS_CONFIG} from './helpers.ts';
import { DEK_SEALED_PREFIX } from '../src/payloadCrypto.ts';
import { setConfigForTesting } from '../src/config.ts';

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
  pg = await bootPostgres({ dir: './.pgdata-records-migration', port: 55462, database: 'hrt_records_migration' });
  await useDatabase(pg);
  ({ server, base } = await startApiServer());
}, { timeout: 180_000 });

after(async () => {
  await teardown(server, pg);
});

const json = (body: unknown, token?: string): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

/** Register and return a usable bearer token. `registerAccount` confirms enrolment. */
async function freshAccount(): Promise<{ token: string; userId: string }> {
  const account = await registerAccount(base);
  assert.ok(account.token, 'expected a bearer token from enrolment');
  return { token: account.token, userId: account.userId };
}

test('a new account reads empty', async () => {  const { token } = await freshAccount();

  const listed = await call(base, '/api/records', bearer(token));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.records, []);
});

test('a record written through the API is readable', async () => {
  const { token } = await freshAccount();
  const secret = 'MIGRATION_PROBE_8831';

  const wrote = await call(base, '/api/records', json({
    takenAt: Date.now(),
    category: 'dose',
    data: { med_name: secret, dosage: '2mg' },
  }, token));
  assert.equal(wrote.status, 201, `write failed: ${wrote.status}`);

  const listed = await call(base, '/api/records', bearer(token));
  const { records } = listed.body as { records: { data: { med_name: string } }[] };
  assert.equal(records.length, 1);
  assert.equal(records[0].data.med_name, secret, 'the payload did not survive the round trip');
});

test('the DELETE route accepts a full-length URL-encoded record ID', async () => {
  const { token } = await freshAccount();
  const id = 'a:'.repeat(100);
  const wrote = await call(base, '/api/records', json({
    id, takenAt: Date.now(), category: 'dose', data: { med_name: 'boundary' },
  }, token));
  assert.equal(wrote.status, 201);
  const removed = await call(base, '/api/records/' + encodeURIComponent(id), {
    ...bearer(token), method: 'DELETE',
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, true);
});

test('an unauthenticated caller gets no account information', async () => {
  assert.equal((await call(base, '/api/records')).status, 401, 'the record route must require credentials');
});

test('records are refused until a fallback credential is bound', async () => {
  // The requirement this pins: a social signup must bind an account name and password
  // before it can use records. Without that, losing the provider loses the history,
  // which is the whole reason binding exists.
  const { token, userId } = await freshAccount();
  const { getPool } = await import('../src/db.ts');

  // Stand in for an OAuth-only account: a password was never set.
  await getPool().query(
    `UPDATE users SET password_hash = NULL, password_set_at = NULL WHERE id = $1`,
    [userId],
  );

  const blocked = await call(base, '/api/records', bearer(token));
  assert.equal(blocked.status, 403, 'an unbound account must not reach records');
  assert.equal(
    blocked.body.code,
    'ACCOUNT_INCOMPLETE',
    'the app routes to the binding screen on the code rather than on the prose',
  );
  // Installed clients still compare this token, so it has to keep its exact value.
  assert.equal(blocked.body.error, 'account_incomplete', 'the legacy token must survive the contract change');

  // The endpoints that let someone *become* complete must stay reachable, or the gate
  // would be a lockout rather than a prompt.
  const methods = await call(base, '/auth/login-methods', bearer(token));
  assert.equal(methods.status, 200, 'the login-methods screen must remain reachable');
  assert.equal(methods.body.has_password, false);

  const bound = await call(base, '/auth/credentials/bind', json({
    username: `gated_${Date.now().toString(36)}`,
    password: 'a-real-password-1',
  }, token));
  assert.equal(bound.status, 200, `binding failed: ${JSON.stringify(bound.body)}`);

  const allowed = await call(base, '/api/records', bearer(token));
  assert.equal(allowed.status, 200, 'binding must unlock records immediately');

  const after = await call(base, '/auth/login-methods', bearer(token));
  assert.equal(after.body.has_password, true);
  assert.equal(after.body.recovery_risk, false, 'a bound account is no longer at risk');
});

test('a record is sealed under its own account, not the platform key', async () => {
  // The property that matters here cannot be seen through the API: a store that
  // "encrypted" every row under one shared key would pass every round trip. So this
  // reads the column directly and tries the wrong keys against it. One leaked account
  // key must not open another account's record, and the deployment's key must not
  // open either.
  const a = await registerAccountWithKey(base, {});
  const b = await registerAccountWithKey(base, {});
  const secret = 'PER_ACCOUNT_SEAL_PROBE_5520';

  const wrote = await call(base, '/api/records', json({
    id: 'dose:transfem:seal-probe',
    takenAt: Date.now(),
    category: 'dose',
    data: { med_name: secret },
  }, a.token));
  assert.equal(wrote.status, 201, `write failed: ${wrote.status}`);

  const { getPool } = await import('../src/db.ts');
  const { rows } = await getPool().query<{ taken_at: Date; category: string; payload_encrypted: string }>(
    `SELECT taken_at, category, payload_encrypted FROM records WHERE user_id = $1 AND id = $2`,
    [a.userId, 'dose:transfem:seal-probe'],
  );
  assert.ok(rows[0], 'the row was written');
  const sealed = rows[0].payload_encrypted;
  const { DEK_SEALED_PREFIX_V3, openPayload, recordPayloadAad } = await import('../src/payloadCrypto.ts');
  assert.ok(
    sealed.startsWith(DEK_SEALED_PREFIX_V3),
    `expected a v3 tag, got ${sealed.slice(0, 12)}`,
  );

  const aad = recordPayloadAad({
    userId: a.userId,
    id: 'dose:transfem:seal-probe',
    category: rows[0].category,
    takenAt: rows[0].taken_at.getTime(),
  });
  const opened = openPayload(sealed, Buffer.from(a.dek, 'base64'), aad) as { med_name: string };
  assert.equal(opened.med_name, secret, "the owner's key did not open the row");
  assert.throws(
    () => openPayload(sealed, Buffer.alloc(32, 0x2a), aad),
    'an unrelated key opened a per-account row',
  );
  assert.throws(
    () => openPayload(sealed, Buffer.from(b.dek, 'base64'), aad),
    "another account's key opened the row",
  );
  assert.throws(
    () => openPayload(sealed, Buffer.from(a.dek, 'base64'), recordPayloadAad({
      userId: a.userId,
      id: 'dose:transfem:swapped-id',
      category: rows[0].category,
      takenAt: rows[0].taken_at.getTime(),
    })),
    'swapping record id AAD must fail GCM authentication',
  );
});

test('an untagged legacy row is refused rather than mis-read', async () => {
  // The only untagged rows this service ever wrote were sealed under the retired
  // deployment-wide key, which no longer exists. A row in that shape must be reported
  // unreadable rather than guessed at: opening it as if it were DEK-sealed would at
  // best fail authentication and at worst attach one account's data to another's row.
  const account = await registerAccountWithKey(base, {});
  const { getPool } = await import('../src/db.ts');
  const { encryptPayload } = await import('../src/payloadCrypto.ts');
  const legacy = encryptPayload({ med_name: 'LEGACY_PROBE' }, Buffer.alloc(32, 0x2a));

  await getPool().query(
    `INSERT INTO records (user_id, taken_at, category, payload_encrypted, id)
     VALUES ($1, now(), 'dose', $2, 'dose:transfem:legacy-probe')`,
    [account.userId, legacy],
  );

  const listed = await call(base, '/api/records', bearer(account.token));
  const { records, unreadable } = listed.body as {
    records: { data: { med_name: string } }[];
    unreadable: number;
  };
  assert.equal(unreadable, 1, 'an untagged row must be reported unreadable, not silently dropped');
  assert.ok(
    !records.some((r) => r.data?.med_name === 'LEGACY_PROBE'),
    'the untagged row must not appear as readable data',
  );
});

test('batch input validation rejects malformed envelopes before writing any rows', async () => {
  const { token } = await freshAccount();
  const row = { id: 'never-written', takenAt: Date.now(), data: { med_name: 'PRIVATE_MARKER' } };
  for (const [input, message] of [
    [{ records: row }, 'records: must be an array'],
    [{ records: [row], echoState: 'false' }, 'echoState: must be a boolean'],
  ] as const) {
    const response = await call(base, '/api/records/batch', json(input, token));
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { code: 'INVALID_REQUEST', error: message, message });
  }
  const listed = await call(base, '/api/records', bearer(token));
  assert.deepEqual(listed.body.records, []);
});

test('batch validation accepts extensions and leaves per-row failures to the record service', async () => {
  const { token } = await freshAccount();
  const result = await call(base, '/api/records/batch', json({
    records: [
      { id: 'compatible', takenAt: Date.now(), data: { med_name: 'ok' } },
      { id: 'bad-date', takenAt: {}, data: {} },
    ],
    echoState: false,
    futureClientField: true,
  }, token));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.written, ['compatible']);
  assert.equal(result.body.rejected[0].id, 'bad-date');
  assert.equal('state' in result.body, false);
});

test('a batch write reports the records it refused instead of dropping them', async () => {
  const { token } = await freshAccount();

  const wrote = await call(base, '/api/records/batch', json({
    records: [
      { id: 'batch-ok-1', takenAt: Date.now(), category: 'dose', data: { med_name: 'BATCH_OK' } },
      { id: 'batch-bad-1', takenAt: 'not a date', category: 'dose', data: { med_name: 'BATCH_BAD' } },
      { id: 'batch-bad-2', takenAt: Date.now(), category: 'nonsense', data: { med_name: 'BATCH_BAD_2' } },
    ],
  }, token));
  assert.equal(wrote.status, 200, JSON.stringify(wrote.body));
  assert.deepEqual(wrote.body.written, ['batch-ok-1'], 'only the valid record was written');

  const refused = wrote.body.rejected as { id: string; reason: string }[];
  assert.deepEqual(
    refused.map((r) => r.id).sort(),
    ['batch-bad-1', 'batch-bad-2'],
    'each refused record is reported by id',
  );
  assert.ok(
    refused.every((r) => typeof r.reason === 'string' && r.reason !== ''),
    'every refusal names a reason',
  );

  const listed = await call(base, '/api/records', bearer(token));
  const ids = (listed.body.records as { id: string }[]).map((r) => r.id);
  assert.ok(ids.includes('batch-ok-1'), 'the accepted record landed');
  assert.ok(!ids.includes('batch-bad-1'), 'the refused record was not stored');
});

test('the same id is a different record on each account', async () => {
  const owner = await freshAccount();
  const other = await freshAccount();
  // Not just any id: this is the shape that exposed the bug. The scalars carry fixed
  // names rather than a uuid, so before the key was `(user_id, id)` the first account
  // to sync claimed them globally and every account after it was refused.
  const shared = 'scalar:weight';

  const first = await call(base, '/api/records', json({
    id: shared, takenAt: Date.now(), category: 'setting', data: { value: 56, stamp: 1 },
  }, owner.token));
  assert.equal(first.status, 201, 'seeding the owner record failed: ' + JSON.stringify(first.body));

  // The second account writes the SAME id. It must land, and it must not be a refusal:
  // that refusal is what the app reported as "同步失败" on every retry.
  const second = await call(base, '/api/records/batch', json({
    records: [{ id: shared, takenAt: Date.now(), category: 'setting', data: { value: 70, stamp: 2 } }],
  }, other.token));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(second.body.written, [shared], 'each account may hold its own copy of the id');
  assert.deepEqual(second.body.rejected, [], 'nothing is refused for sharing a name');

  // Each account reads back its own value: one id, two records.
  const ownerList = await call(base, '/api/records', bearer(owner.token));
  const ownerRow = (ownerList.body.records as { id: string; data: { value: number } }[])
    .find((r) => r.id === shared);
  assert.equal(ownerRow?.data.value, 56, 'the first account keeps its own value');

  const otherList = await call(base, '/api/records', bearer(other.token));
  const otherRow = (otherList.body.records as { id: string; data: { value: number } }[])
    .find((r) => r.id === shared);
  assert.equal(otherRow?.data.value, 70, 'the second account reads back its own value');
});
/**
 * The weight a device syncs and the weight a prediction reads are two copies.
 *
 * The app keeps body weight in its own payload and travels it as the `scalar:weight`
 * record; the PK model reads `user_settings.body_weight_kg`. These assertions pin the
 * bridge between them — without it a device could sync a weight faithfully while
 * `hrt_predict_levels` still refused for want of one.
 */
test('a synced weight reaches the setting the prediction reads', async () => {
  const { token } = await freshAccount();
  const stamp = Date.now();

  const wrote = await call(base, '/api/records/batch', json({
    records: [{ id: 'scalar:weight', takenAt: stamp, category: 'setting', data: { value: 56, stamp } }],
  }, token));
  assert.equal(wrote.status, 200, JSON.stringify(wrote.body));

  const after = await call(base, '/api/settings', bearer(token));
  assert.equal(after.body.bodyWeightKg, 56, 'the synced weight did not reach the setting');
  // The write response is the state the client merges, so it has to agree with the
  // setting rather than trail it by a sync.
  assert.equal(wrote.body.state.weight, 56, 'the write response did not carry the new weight');
});

test('an older payload does not overwrite a newer setting', async () => {
  const { token } = await freshAccount();

  // A weight set through the settings screen — how `hrt_update_settings` writes it.
  const set = await call(base, '/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ body_weight_kg: 70 }),
  });
  assert.equal(set.status, 200, JSON.stringify(set.body));

  // An export taken before that.
  const old = Date.now() - 3_600_000;
  await call(base, '/api/records/batch', json({
    records: [{ id: 'scalar:weight', takenAt: old, category: 'setting', data: { value: 56, stamp: old } }],
  }, token));

  const after = await call(base, '/api/settings', bearer(token));
  assert.equal(after.body.bodyWeightKg, 70, 'an older export reverted a newer setting');
});

test('a payload that says nothing about weight leaves the setting alone', async () => {
  const { token } = await freshAccount();

  const set = await call(base, '/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ body_weight_kg: 70 }),
  });
  assert.equal(set.status, 200, JSON.stringify(set.body));

  // A device with no opinion: a batch carrying no weight at all, and one carrying a
  // `scalar:weight` whose value is explicitly absent. Neither may clear the setting.
  const now = Date.now();
  await call(base, '/api/records/batch', json({
    records: [
      { id: 'no-weight-dose', takenAt: now, category: 'dose', data: { med_name: 'X' } },
      { id: 'scalar:weight', takenAt: now, category: 'setting', data: { value: null, stamp: now } },
    ],
  }, token));

  const after = await call(base, '/api/settings', bearer(token));
  assert.equal(after.body.bodyWeightKg, 70, 'a payload with no weight cleared the setting');
});

/**
 * The medication plan: an empty copy must not erase the account's.
 *
 * `medPlan: []` is ambiguous — "this device has no plan" and "the user removed every
 * plan" — so the app sends a clear marker (`clearedAt`) only for the second. A write
 * with neither a plan nor a marker is silence, and the guard must treat it as such.
 * Without it, a device that had never held a plan could empty the account just by
 * carrying a newer timestamp, which is exactly how the plan disappeared from every
 * device at once.
 */
const PLAN = [{
  id: 'plan-1', ester: 'E2', hrtMode: 'transfem', route: 'oral', dose: '2mg',
  mode: 'times', doseTimes: [{ hour: 20, minute: 0 }],
  tzOffsetMinutes: -480, firstHour: 8, firstMinute: 0, enabled: true,
}];

async function storedPlan(token: string): Promise<{ value: unknown[]; stamp: number; clearedAt?: number } | undefined> {
  const list = await call(base, '/api/records', bearer(token));
  return (list.body.records as { id: string; data: { value: unknown[]; stamp: number; clearedAt?: number } }[])
    .find((r) => r.id === 'scalar:medPlan')?.data;
}

test('an empty plan with no clear marker does not erase the stored one', async () => {
  const { token } = await freshAccount();
  const stamp = Date.now();
  await call(base, '/api/records/batch', json({
    records: [{ id: 'scalar:medPlan', takenAt: stamp, category: 'setting', data: { value: PLAN, stamp } }],
  }, token));

  // Exactly the write a device with no plan used to send.
  const wipe = await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:medPlan', takenAt: stamp + 1000, category: 'setting',
      data: { value: [], stamp: stamp + 1000 },
    }],
  }, token));
  assert.equal(wipe.status, 200, JSON.stringify(wipe.body));

  const after = await storedPlan(token);
  assert.equal(after?.value.length, PLAN.length, 'the empty plan replaced the stored one');
  assert.equal(after?.stamp, stamp, 'the silent write moved the plan stamp');
});

test('a labelled clear does erase the stored plan', async () => {
  const { token } = await freshAccount();
  const stamp = Date.now();
  await call(base, '/api/records/batch', json({
    records: [{ id: 'scalar:medPlan', takenAt: stamp, category: 'setting', data: { value: PLAN, stamp } }],
  }, token));

  const clearAt = stamp + 1000;
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:medPlan', takenAt: clearAt, category: 'setting',
      data: { value: [], stamp: clearAt, clearedAt: clearAt },
    }],
  }, token));

  const after = await storedPlan(token);
  assert.equal(after?.value.length, 0, 'a deliberate clear was ignored');
});

test('a silent empty write does not strip the clear marker', async () => {
  // An older client keeps sending "[] @ now". It must not turn a deliberate clear
  // back into silence: that marker is what keeps a device holding the old plan from
  // resurrecting it.
  const { token } = await freshAccount();
  const stamp = Date.now();
  await call(base, '/api/records/batch', json({
    records: [{ id: 'scalar:medPlan', takenAt: stamp, category: 'setting', data: { value: PLAN, stamp } }],
  }, token));
  const clearAt = stamp + 1000;
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:medPlan', takenAt: clearAt, category: 'setting',
      data: { value: [], stamp: clearAt, clearedAt: clearAt },
    }],
  }, token));

  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:medPlan', takenAt: clearAt + 1000, category: 'setting',
      data: { value: [], stamp: clearAt + 1000 },
    }],
  }, token));

  const after = await storedPlan(token);
  assert.equal(after?.value.length, 0);
  assert.equal(after?.clearedAt, clearAt, 'the silent write stripped the clear marker');
});

test('an older-stamped plan still lands, so a poisoned account can be repaired', async () => {
  // The guard must not be a blanket "newer stamp only" rule: the device that still
  // holds the plan is precisely the one whose stamp may be older than the empty copy
  // that erased it, and that write is the repair.
  const { token } = await freshAccount();
  const now = Date.now();
  await call(base, '/api/records/batch', json({
    records: [{ id: 'scalar:medPlan', takenAt: now, category: 'setting', data: { value: [], stamp: now } }],
  }, token));

  const repair = await call(base, '/api/records/batch', json({
    records: [{ id: 'scalar:medPlan', takenAt: now - 5000, category: 'setting', data: { value: PLAN, stamp: now - 5000 } }],
  }, token));
  assert.equal(repair.status, 200, JSON.stringify(repair.body));

  const after = await storedPlan(token);
  assert.equal(after?.value.length, PLAN.length, 'the repair write was refused');
  assert.equal(after?.stamp, now - 5000);
});

/**
 * The app settings a device syncs and the app settings the server stores are two
 * copies.
 *
 * The app travels its whole `appState` blob as a `scalar:appSettings` record (see
 * `payloadToRecords` in src/services/recordDocs.ts); `hrt_get_settings` and `/api/export`
 * and `/api/export` read `user_settings.app_state`. These assertions pin the bridge —
 * without it a setting changed on one device never reaches the account at all, which is
 * how the display preferences came to persist nowhere but the browser that set them.
 */
test('a synced settings blob reaches the account the app reads back', async () => {
  const { token } = await freshAccount();
  const stamp = Date.now();

  const wrote = await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: stamp,
      category: 'setting',
      data: { value: { settings: { theme: 'dark', lang: 'ja' }, settingsUpdatedAt: stamp }, stamp },
    }],
  }, token));
  assert.equal(wrote.status, 200, JSON.stringify(wrote.body));

  const after = await call(base, '/api/settings', bearer(token));
  assert.deepEqual(
    after.body.appState.settings,
    { theme: 'dark', lang: 'ja' },
    'the synced settings did not reach the account setting',
  );
  // The write response is the state the client merges, so it has to agree with the
  // account rather than trail it by a sync.
  assert.deepEqual(
    wrote.body.state.appState.settings,
    { theme: 'dark', lang: 'ja' },
    'the write response did not carry the new settings',
  );
});

test('a partial settings write does not erase the collections it never read', async () => {
  const { token } = await freshAccount();
  const first = Date.now();

  // A device that read the templates writes the whole blob.
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: first,
      category: 'setting',
      data: {
        value: {
          modes: {
            transfem: { doseTemplates: [{ id: 'tpl-keep' }], quickDoses: [] },
            transmasc: { doseTemplates: [], quickDoses: [] },
          },
          settings: { theme: 'dark' },
          settingsUpdatedAt: first,
        },
        stamp: first,
      },
    }],
  }, token));

  // A later write that mentions only the settings bag — the exact shape that would
  // drop `app_state.modes` if the column were assigned whole.
  const second = first + 1000;
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: second,
      category: 'setting',
      data: { value: { settings: { theme: 'light' }, settingsUpdatedAt: second }, stamp: second },
    }],
  }, token));

  const after = await call(base, '/api/settings', bearer(token));
  assert.equal(after.body.appState.settings.theme, 'light', 'the newer settings did not win');
  // Audit contract (KHT-SEC-018): the plaintext column never carries `modes` — the
  // drug-bearing collections travel sealed in the scalar:appSettings record instead.
  assert.equal(
    after.body.appState.modes,
    undefined,
    'dose templates leaked into the plaintext settings column',
  );
});

test('a partial modes write leaves the settings bag alone', async () => {
  const { token } = await freshAccount();
  const first = Date.now();

  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: first,
      category: 'setting',
      data: {
        value: { settings: { theme: 'dark', lang: 'ja' }, settingsUpdatedAt: first },
        stamp: first,
      },
    }],
  }, token));

  const second = first + 1000;
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: second,
      category: 'setting',
      data: {
        value: {
          modes: { transfem: { doseTemplates: [{ id: 'tpl-new' }], quickDoses: [] } },
          settingsUpdatedAt: second,
        },
        stamp: second,
      },
    }],
  }, token));

  const after = await call(base, '/api/settings', bearer(token));
  assert.equal(
    after.body.appState.settings.lang,
    'ja',
    'the settings the later write never mentioned were dropped',
  );
  // Audit contract (KHT-SEC-018): a modes-only write carries no drug names into the
  // plaintext column; the templates travel sealed in the scalar:appSettings record.
  assert.equal(after.body.appState.modes, undefined, 'modes leaked into the settings column');
});

/**
 * A deleted dose stops existing on the server, not merely in the app's view of it.
 *
 * The app records a delete as a tombstone and never sends a DELETE, which is right —
 * the tombstone is what stops a second device pushing the record back. But the row it
 * covers used to stay in `records` forever, so it was counted by the public aggregate
 * and written into every export while being invisible in the UI. That is the difference
 * between "removed from your history" and "removed", and the Privacy Policy promises
 * the second.
 */
test('a tombstone removes the row it covers, and a restore is left alone', async () => {
  const { token, userId } = await freshAccount();
  const now = Date.now();

  await call(base, '/api/records/batch', json({
    records: [
      { id: 'dose:transfem:keep', takenAt: now, category: 'dose', data: { id: 'keep', doseMG: 4, updatedAt: now } },
      { id: 'dose:transfem:gone', takenAt: now, category: 'dose', data: { id: 'gone', doseMG: 4, updatedAt: now } },
    ],
  }, token));

  // Delete `gone`. The tombstone is stamped later than the dose it covers.
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'del:transfem:events',
      takenAt: now + 1000,
      category: 'setting',
      data: { gone: now + 1000 },
    }],
  }, token));

  // Scoped to this account: every test in this file shares one database, so an
  // unscoped count would see the rows the other tests wrote.
  const { getPool } = await import('../src/db.ts');
  const rows = async () => (await getPool().query<{ id: string }>(
    `SELECT id FROM records WHERE user_id = $1 AND category = 'dose' ORDER BY id`,
    [userId],
  )).rows.map((r) => r.id);

  assert.deepEqual(await rows(), ['dose:transfem:keep'], 'the deleted dose is still on disk');

  // A restore: the record comes back stamped *after* the delete, and the tombstone is
  // re-sent unchanged. The sweep must not mistake it for the deleted copy.
  await call(base, '/api/records/batch', json({
    records: [
      { id: 'dose:transfem:gone', takenAt: now + 2000, category: 'dose', data: { id: 'gone', doseMG: 4, updatedAt: now + 2000 } },
      { id: 'del:transfem:events', takenAt: now + 2000, category: 'setting', data: { gone: now + 1000 } },
    ],
  }, token));

  assert.ok(
    (await rows()).includes('dose:transfem:gone'),
    'a record restamped past the tombstone was purged as if it were the deleted copy',
  );
});


/**
 * The settings a device syncs and the settings an agent writes are one value in two
 * places: the `user_settings` columns the PK model reads, and the app's own payload
 * the browser merges. The app's only read is `GET /api/records`, so a change that
 * lands only in a column is invisible there — the gap this pins shut.
 */
test('a synced PK override reaches the setting the model reads', async () => {
  const { token } = await freshAccount();
  const stamp = Date.now();

  const wrote = await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:pkParams',
      takenAt: stamp,
      category: 'setting',
      data: { value: { e2_kClear: 0.42 }, stamp },
    }],
  }, token));
  assert.equal(wrote.status, 200, JSON.stringify(wrote.body));

  const after = await call(base, '/api/settings', bearer(token));
  assert.deepEqual(
    after.body.pkParams,
    { e2_kClear: 0.42 },
    'the synced PK overrides did not reach the setting the model reads',
  );
  assert.equal(after.body.pkParamsUpdatedAt, stamp, 'the override stamp did not land');
  // The write response is the state the client merges, so it has to agree with
  // the setting rather than trail it by a sync.
  assert.deepEqual(
    wrote.body.state.pkParams,
    { e2_kClear: 0.42 },
    'the write response did not carry the new overrides',
  );
});

test('an older PK override does not overwrite a newer one', async () => {
  const { token } = await freshAccount();
  const newer = Date.now();
  const older = newer - 3_600_000;

  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:pkParams', takenAt: newer, category: 'setting',
      data: { value: { e2_kClear: 0.42 }, stamp: newer },
    }],
  }, token));
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:pkParams', takenAt: older, category: 'setting',
      data: { value: { e2_kClear: 0.9 }, stamp: older },
    }],
  }, token));

  const after = await call(base, '/api/settings', bearer(token));
  assert.deepEqual(
    after.body.pkParams,
    { e2_kClear: 0.42 },
    'an older export reverted a newer override',
  );
});

test('an agent settings change reaches the read the browser makes', async () => {
  const { token } = await freshAccount();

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

  const listed = await call(base, '/api/records', bearer(token));
  assert.equal(listed.status, 200);
  const settings = listed.body.settings as {
    pkParams?: unknown;
    appState?: { settings?: Record<string, unknown>; settingsUpdatedAt?: number };
  };
  assert.ok(settings, 'the records read carried no settings for the browser to merge');
  assert.equal(settings.appState?.settings?.hrtMode, 'transmasc', 'an agent HRT-mode change was invisible');
  assert.equal(settings.appState?.settings?.calMethod, 'ekf', 'an agent calibration change was invisible');
  assert.equal(settings.appState?.settings?.calHistoryMode, 'forward');
  assert.deepEqual(settings.pkParams, { e2_kClear: 0.42 }, 'an agent PK override was invisible');
  assert.ok(
    typeof settings.appState?.settingsUpdatedAt === 'number' && settings.appState.settingsUpdatedAt > 0,
    'the bag stamp did not move, so the app would keep whatever it already had',
  );
});

test('an app settings blob projects onto the model columns', async () => {
  const { token } = await freshAccount();
  const stamp = Date.now();

  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: stamp,
      category: 'setting',
      data: {
        value: {
          settings: {
            theme: 'dark',
            hrtMode: 'transmasc',
            calMethod: 'ou_kalman',
            calHistoryMode: 'forward',
            last_known_timezone: 'Asia/Tokyo',
            timezone: 'Asia/Tokyo',
          },
          settingsUpdatedAt: stamp,
        },
        stamp,
      },
    }],
  }, token));

  const after = await call(base, '/api/settings', bearer(token));
  assert.equal(after.body.hrtMode, 'transmasc', 'the app mode never reached the model column');
  assert.equal(after.body.calibrationMethod, 'ou_kalman');
  assert.equal(after.body.calibrationHistory, 'forward');
  assert.equal(after.body.timezone, null);
  assert.equal(after.body.appState.settings.last_known_timezone, 'Asia/Tokyo');
  assert.equal(after.body.appState.settings.theme, 'dark', 'the app-only keys were dropped');
});

test('a partial settings bag does not erase the settings keys it never read', async () => {
  const { token } = await freshAccount();
  const first = Date.now();

  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: first,
      category: 'setting',
      data: { value: { settings: { theme: 'dark', lang: 'ja' }, settingsUpdatedAt: first }, stamp: first },
    }],
  }, token));

  // A later blob that mentions only the mode — the shape a merge produces when
  // one side has only ever seen one key, and the shape that would replace the
  // whole `settings` object if the absorb merged only at the blob's top level.
  const second = first + 1000;
  await call(base, '/api/records/batch', json({
    records: [{
      id: 'scalar:appSettings',
      takenAt: second,
      category: 'setting',
      data: { value: { settings: { hrtMode: 'transmasc' }, settingsUpdatedAt: second }, stamp: second },
    }],
  }, token));

  const after = await call(base, '/api/settings', bearer(token));
  assert.equal(after.body.appState.settings.hrtMode, 'transmasc', 'the newer key did not land');
  assert.equal(
    after.body.appState.settings.theme,
    'dark',
    'the settings keys the later blob never read were dropped',
  );
  assert.equal(after.body.appState.settings.lang, 'ja');
});

test('key rotation re-encrypts every record and retires the old record key', async () => {
  const account = await registerAccountWithKey(base, {});
  await call(base, '/api/records', json({
    id: 'dose:transfem:rotate-1', takenAt: Date.now(), category: 'dose', data: { med_name: 'ROTATE_A' },
  }, account.token));
  await call(base, '/api/records', json({
    id: 'dose:transfem:rotate-2', takenAt: Date.now(), category: 'dose', data: { med_name: 'ROTATE_B' },
  }, account.token));

  const rotated = await call(base, '/auth/keys/rotate', json({ password: account.password }, account.token));
  assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
  assert.deepEqual(rotated.body, { ok: true, records: 2, unreadable: 0 });

  // The same records read back through the API — sealed under a different key now.
  const listed = await call(base, '/api/records', bearer(account.token));
  const names = (listed.body as { records: { data?: { med_name?: string } }[] }).records
    .map((r) => r.data?.med_name).sort();
  assert.deepEqual(names, ['ROTATE_A', 'ROTATE_B']);

  const { getPool } = await import('../src/db.ts');
  const { rows } = await getPool().query<{ payload_encrypted: string }>(
    `SELECT payload_encrypted FROM records WHERE user_id = $1 AND id = 'dose:transfem:rotate-1'`,
    [account.userId],
  );
  const body = rows[0].payload_encrypted;
  const { DEK_SEALED_PREFIX_V3 } = await import('../src/payloadCrypto.ts');
  assert.ok(body.startsWith(DEK_SEALED_PREFIX_V3));
  const { decryptPayload } = await import('../src/payloadCrypto.ts');

  // The captured pre-rotation record key no longer opens the row…
  assert.throws(
    () => decryptPayload(body.slice(DEK_SEALED_PREFIX.length), Buffer.from(account.dek, 'base64')),
    'the pre-rotation record key still opened the row',
  );
  // …and neither does the bare DEK: under the split, records are sealed under
  // DEK ⊕ H, so a key captured from memory alone is a random string.
  const meta = await getPool().query<{ encryption_metadata: unknown }>(
    `SELECT encryption_metadata FROM users WHERE id = $1`, [account.userId],
  );
  const { readMetadata, unwrapWithPassword, xorKeys } = await import('../src/session.ts');
  const { unwrapWithKms } = await import('../src/kms.ts');
  const metadata = readMetadata(meta.rows[0].encryption_metadata);
  const bareDek = await unwrapWithPassword(metadata, account.password, account.userId);
  assert.ok(bareDek, 'the password wrapper still opens');
  assert.throws(
    () => decryptPayload(body.slice(DEK_SEALED_PREFIX.length), Buffer.from(bareDek!, 'base64')),
    'the bare DEK must not open a split-sealed row',
  );

  // Positive check of the split algebra: DEK ⊕ (H from the fresh pad) opens the row.
  const { TEST_KMS_CONFIG } = await import('./helpers.ts');
  const h = await unwrapWithKms(metadata.pad!, account.userId, TEST_KMS_CONFIG, 'pad');
  const recordKey = xorKeys(bareDek!, h!);
  const rowMeta = await getPool().query<{ taken_at: Date; category: string }>(
    `SELECT taken_at, category FROM records WHERE user_id = $1 AND id = 'dose:transfem:rotate-1'`,
    [account.userId],
  );
  const { openPayload, recordPayloadAad } = await import('../src/payloadCrypto.ts');
  const aad = recordPayloadAad({
    userId: account.userId,
    id: 'dose:transfem:rotate-1',
    category: rowMeta.rows[0].category,
    takenAt: rowMeta.rows[0].taken_at.getTime(),
  });
  const opened = openPayload(body, Buffer.from(recordKey, 'base64'), aad) as { med_name: string };
  assert.equal(opened.med_name, 'ROTATE_A');
});

test('key rotation refuses a wrong password and leaves the records untouched', async () => {
  const account = await registerAccountWithKey(base, {});
  await call(base, '/api/records', json({
    id: 'dose:transfem:rotkeep', takenAt: Date.now(), category: 'dose', data: { med_name: 'ROTATE_KEEP' },
  }, account.token));

  const refused = await call(base, '/auth/keys/rotate', json({ password: 'definitely-wrong-9' }, account.token));
  assert.equal(refused.status, 400, JSON.stringify(refused.body));

  const listed = await call(base, '/api/records', bearer(account.token));
  const names = (listed.body as { records: { data?: { med_name?: string } }[] }).records
    .map((r) => r.data?.med_name);
  assert.deepEqual(names, ['ROTATE_KEEP']);
});

test('records are sealed under the split record key, not the bare DEK', async () => {
  const account = await registerAccountWithKey(base, {});
  await call(base, '/api/records', json({
    id: 'dose:transfem:split-1', takenAt: Date.now(), category: 'dose', data: { med_name: 'SPLIT_A' },
  }, account.token));

  const { getPool } = await import('../src/db.ts');
  const meta = await getPool().query<{ encryption_metadata: unknown }>(
    `SELECT encryption_metadata FROM users WHERE id = $1`, [account.userId],
  );
  const { readMetadata, unwrapWithPassword } = await import('../src/session.ts');
  const metadata = readMetadata(meta.rows[0].encryption_metadata);
  assert.ok(metadata.pad, 'a KMS-configured deployment mints the pad');

  const { rows } = await getPool().query<{ payload_encrypted: string }>(
    `SELECT payload_encrypted FROM records WHERE user_id = $1 AND id = 'dose:transfem:split-1'`,
    [account.userId],
  );
  const { decryptPayload } = await import('../src/payloadCrypto.ts');
  const body = rows[0].payload_encrypted;

  // The bare DEK — the thing a compromised server could capture — does not open it.
  const bareDek = await unwrapWithPassword(metadata, account.password, account.userId);
  assert.throws(
    () => decryptPayload(body.slice(DEK_SEALED_PREFIX.length), Buffer.from(bareDek!, 'base64')),
    'the bare DEK opened a split-sealed row',
  );

  // The session's record key does, and the records read back through the API.
  const listed = await call(base, '/api/records', bearer(account.token));
  const names = (listed.body as { records: { data?: { med_name?: string } }[] }).records
    .map((r) => r.data?.med_name);
  assert.deepEqual(names, ['SPLIT_A']);
});
