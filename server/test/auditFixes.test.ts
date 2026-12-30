import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import { xorKeys, issueOneTimeCode, redeemOneTimeCode } from '../src/session.ts';
import { wrapWithKms, unwrapWithKms, setKmsClientForTesting, KMS_SCHEME_V2 } from '../src/kms.ts';
import { normalizeClientIp } from '../src/clientIp.ts';
import { isBlockedHost, resolveSafeHost } from '../src/urlGuard.ts';
import { afdianSignatureMatches } from '../src/supporters.ts';
import { findHormoneValues } from '../../src/utils/ocr/ocrParse.ts';
import { nextPlanOccurrences, type MedPlan } from '../../shared/medPlan.ts';
import { hasAdvancedGelExtras } from '../../shared/gelModel.ts';
import { Ester, Route, normalizePkEngine } from '../../logic.ts';

test('xorKeys rejects identical halves and all-zero outputs', () => {
  const key = randomBytes(32).toString('base64');
  assert.throws(() => xorKeys(key, key), /distinct/);
});

test('OCI KMS v2 binds purpose into associatedData so dek/pad envelopes cannot be swapped', async () => {
  const store = new Map<string, { plaintext: string; aad: string }>();
  setKmsClientForTesting({
    async encrypt({ encryptDataDetails }) {
      const token = randomBytes(16).toString('hex');
      store.set(token, {
        plaintext: encryptDataDetails.plaintext,
        aad: JSON.stringify(encryptDataDetails.associatedData),
      });
      return { encryptedData: { ciphertext: token } };
    },
    async decrypt({ decryptDataDetails }) {
      const row = store.get(decryptDataDetails.ciphertext);
      if (!row || row.aad !== JSON.stringify(decryptDataDetails.associatedData)) {
        throw new Error('AAD mismatch');
      }
      return { decryptedData: { plaintext: row.plaintext } };
    },
  });
  try {
    const kms = { keyId: 'ocid1.key.test', cryptoEndpoint: 'https://test-crypto.kms.us-ashburn-1.oraclecloud.com' };
    const secret = randomBytes(32).toString('base64');
    const wrappedDek = await wrapWithKms(secret, 'user-1', kms, 'dek');
    assert.equal(wrappedDek.scheme, KMS_SCHEME_V2);
    assert.equal(await unwrapWithKms(wrappedDek, 'user-1', kms, 'dek'), secret);
    assert.equal(await unwrapWithKms(wrappedDek, 'user-1', kms, 'pad'), null);
  } finally {
    setKmsClientForTesting(null);
  }
});

test('normalizeClientIp aggregates IPv6 to /64 and unwraps IPv4-mapped IPv6', () => {
  assert.equal(normalizeClientIp('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(
    normalizeClientIp('2001:db8:abcd:1234::1'),
    normalizeClientIp('2001:db8:abcd:1234:ffff:ffff:ffff:fffe'),
  );
  assert.equal(normalizeClientIp('2001:db8:abcd:1234::1'), '2001:db8:abcd:1234::/64');
});

test('isBlockedHost blocks IPv6 transition and site-local ranges embedding private IPv4', () => {
  assert.equal(isBlockedHost('[64:ff9b::169.254.169.254]'), true);
  assert.equal(isBlockedHost('[64:ff9b::a9fe:a9fe]'), true);
  assert.equal(isBlockedHost('[2002:7f00:0001::]'), true);
  assert.equal(isBlockedHost('[fec0::1]'), true);
  assert.equal(isBlockedHost('[100::1]'), true);
  assert.equal(isBlockedHost('0:0:0:0:0:0:0:1'), true);
  assert.equal(isBlockedHost('[2606:4700:4700::1111]'), false);
});

test('resolveSafeHost pins public IPs and fails closed on DNS rebinding / mixed private answers', async () => {
  const pub = await resolveSafeHost('cdn.example.com', async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.deepEqual(pub, { address: '93.184.216.34', family: 4 });

  // Mixed public + loopback/metadata answer must be rejected outright.
  const mixed = await resolveSafeHost('rebind.example.com', async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '169.254.169.254', family: 4 },
  ]);
  assert.equal(mixed, null);

  // DNS failure must fail closed (null), not open.
  const failed = await resolveSafeHost('nx.example.com', async () => { throw new Error('ENOTFOUND'); });
  assert.equal(failed, null);
});

test('OAuth one-time codes enforce provider and PKCE client_verifier binding', () => {
  const verifier = 'test-client-verifier-0123456789abcdef';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const code = issueOneTimeCode('user-42', { provider: 'google', clientChallenge: challenge });

  assert.equal(redeemOneTimeCode(code, { provider: 'x', clientVerifier: verifier }), null);
  assert.equal(redeemOneTimeCode(code, { provider: 'google', clientVerifier: 'wrong-verifier' }), null);
  assert.equal(redeemOneTimeCode(code, { provider: 'google', clientVerifier: verifier }), 'user-42');
  assert.equal(redeemOneTimeCode(code, { provider: 'google', clientVerifier: verifier }), null);
});

test('afdianSignatureMatches rejects malformed amount or field characters', () => {
  assert.equal(
    afdianSignatureMatches({ outTradeNo: '202612300001', userId: 'user 1', planId: '', totalAmount: '5.00' }, 'ZmFrZQ=='),
    false,
  );
  assert.equal(
    afdianSignatureMatches({ outTradeNo: '202612300001', userId: 'user1', planId: '', totalAmount: 'not-a-number' }, 'ZmFrZQ=='),
    false,
  );
});

test('ocrParse preserves thousands separators and does not merge numbered row prefixes', () => {
  const thousands = findHormoneValues('雌二醇 1,234 pmol/L');
  assert.ok(thousands.some((c) => c.analyte === 'E2' && c.value === 1234 && c.unit === 'pmol/l'));

  const numberedDecimal = findHormoneValues('1. 45.2 pg/mL 雌二醇');
  assert.ok(numberedDecimal.some((c) => c.analyte === 'E2' && c.value === 45.2 && c.unit === 'pg/ml'));

  const numberedInt = findHormoneValues('1. 45 pg/mL 雌二醇');
  assert.ok(numberedInt.some((c) => c.analyte === 'E2' && c.value === 45 && c.unit === 'pg/ml'));
});

test('medPlan nextOverrideUtcMs respects ignoredDue and preserves subsequent occurrences', () => {
  const overrideAt = Date.UTC(2026, 11, 30, 8, 0, 0);
  const plan: MedPlan = {
    id: 'p1',
    ester: Ester.E2,
    route: Route.oral,
    dose: '2 mg',
    firstHour: 20,
    firstMinute: 0,
    mode: 'times',
    doseTimes: [{ hour: 20, minute: 0 }],
    enabled: true,
    nextOverrideUtcMs: overrideAt,
  };
  // After overrideAt elapses, future regular occurrences must still be returned.
  const afterElapsed = nextPlanOccurrences(plan, { nowUtcMs: overrideAt + 60_000, deviceTimezone: 'UTC' }, 2);
  assert.ok(afterElapsed.length >= 1, 'subsequent regular occurrences must not be dropped');
  assert.ok(afterElapsed[0]! > overrideAt);

  // Ignoring nextOverrideUtcMs must dismiss it even before it elapses.
  const ignoredPlan: MedPlan = { ...plan, ignoredDue: [overrideAt] };
  const afterIgnore = nextPlanOccurrences(ignoredPlan, { nowUtcMs: overrideAt - 60_000, deviceTimezone: 'UTC' }, 2);
  assert.ok(!afterIgnore.includes(overrideAt), 'ignored override must not be returned');
});

test('normalizePkEngine coerces legacy transmtf to builtin and hasAdvancedGelExtras detects overrides', () => {
  assert.equal(normalizePkEngine('transmtf'), 'builtin');
  assert.equal(normalizePkEngine(undefined), 'builtin');
  assert.equal(hasAdvancedGelExtras(undefined), false);
  assert.equal(hasAdvancedGelExtras({ gelProductId: 1 }), false);
  assert.equal(hasAdvancedGelExtras({ gelProductId: 4 }), true);
  assert.equal(hasAdvancedGelExtras({ gelWashAfterH: 1 }), true);
});
