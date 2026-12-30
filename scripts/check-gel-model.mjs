/**
 * Runnable verification for the unified built-in PK engine and native
 * advanced estradiol gel modeling (`shared/gelModel.ts` + `logic.ts`).
 *
 *   node scripts/check-gel-model.mjs
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { load as tsLoad, resolve as tsResolve } from './lib/ts-extension-hook.mjs';

registerHooks({ resolve: tsResolve, load: tsLoad });

const L = await import(pathToFileURL('./logic.ts').href);
const G = await import(pathToFileURL('./shared/gelModel.ts').href);

const NOW_H = Date.now() / 3600000;
let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok   ' + name);
  } catch (error) {
    console.error('FAIL ' + name + '\n     ' + error.message);
    process.exitCode = 1;
  }
}

const ev = (route, ester, doseMG, agoH, extras = {}) => ({
  id: 'ev' + Math.random().toString(36).slice(2),
  route, ester, timeH: NOW_H - agoH, doseMG, extras,
});

const peakE2 = (sim) => Math.max(...sim.concPGmL_E2);

check('normalizePkEngine always coerces legacy transmtf to builtin', () => {
  assert.equal(L.normalizePkEngine('transmtf'), 'builtin');
  assert.equal(L.normalizePkEngine('builtin'), 'builtin');
  assert.equal(L.normalizePkEngine(undefined), 'builtin');
});

check('plain gel without advanced extras matches baseline identically (zero drift)', () => {
  const plain = L.runSimulation([ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 0 })], 60);
  const explicitDefault = L.runSimulation([
    ev(L.Route.gel, L.Ester.E2, 1.5, 24, {
      [L.ExtraKey.gelSite]: 0,
      [L.ExtraKey.gelProductId]: 1,
      [L.ExtraKey.gelCoverage]: 0,
      [L.ExtraKey.gelCoApplied]: 0,
    }),
  ], 60);
  assert.ok(plain && explicitDefault);
  assert.equal(peakE2(plain), peakE2(explicitDefault));
});

check('gel coverage area shifts absorption (larger area beats smaller palm)', () => {
  const gel = (coverage) => [ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 0, [L.ExtraKey.gelCoverage]: coverage })];
  const palm = peakE2(L.runSimulation(gel(1), 60));
  const arms = peakE2(L.runSimulation(gel(6), 60));
  assert.ok(arms > palm, `expected both arms (${arms}) > 1 palm (${palm})`);
});

check('scrotal site remains area-invariant', () => {
  const palm = peakE2(L.runSimulation([ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 2, [L.ExtraKey.gelCoverage]: 1 })], 60));
  const arms = peakE2(L.runSimulation([ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 2, [L.ExtraKey.gelCoverage]: 6 })], 60));
  assert.equal(palm, arms);
});

check('gel product, co-application, and 1h wash-off move the curve in clinical directions', () => {
  const gel = (extras) => [ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 0, ...extras })];
  const plain = peakE2(L.runSimulation(gel({}), 60));
  const divigel = peakE2(L.runSimulation(gel({ [L.ExtraKey.gelProductId]: 4 }), 60));
  const diy = peakE2(L.runSimulation(gel({ [L.ExtraKey.gelProductId]: 5 }), 60));
  const sunscreen = peakE2(L.runSimulation(gel({ [L.ExtraKey.gelCoApplied]: 1 }), 60));
  const moisturiser = peakE2(L.runSimulation(gel({ [L.ExtraKey.gelCoApplied]: 2 }), 60));
  const washed1h = peakE2(L.runSimulation(gel({ [L.ExtraKey.gelWashAfterH]: 1 }), 60));
  assert.ok(divigel > plain, 'Divigel should exceed Oestrogel baseline');
  assert.ok(diy < plain, 'DIY gel should be lower than Oestrogel baseline');
  assert.ok(Math.abs(sunscreen / plain - 0.84) < 0.02, `sunscreen ratio ${sunscreen / plain}`);
  assert.ok(Math.abs(moisturiser / plain - 1.38) < 0.02, `moisturiser ratio ${moisturiser / plain}`);
  const washRatio = washed1h / plain;
  assert.ok(washRatio > 0.65 && washRatio < 0.85, `1h wash retention ratio ${washRatio} out of clinical 0.65..0.85 band`);
});

check('custom gel catalogue (id >= 1000) is scoped and isolated', () => {
  const customEv = [ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 0, [L.ExtraKey.gelProductId]: 1001 })];
  const fallback = peakE2(L.runSimulation(customEv, 60));
  const highBio = G.withGelProductCatalogue([
    { id: 1001, name: 'High Bio', concentrationMGmL: 1.0, defaultAreaCM2: 400, refDoseMG: 1.5, kPenBase: 0.28, kLoss: 1.12, kRel: 0.022 },
  ], () => peakE2(L.runSimulation(customEv, 60)));
  const afterRestore = peakE2(L.runSimulation(customEv, 60));
  assert.ok(highBio > fallback * 1.5, `custom gel should raise peak (${highBio} vs ${fallback})`);
  assert.equal(afterRestore, fallback, 'catalogue must restore after scoped run');
});

check('calibration recovers ~1.0 and ~1.2 on built-in engine', () => {
  const events = [];
  for (let w = 8; w >= 0; w--) events.push(ev(L.Route.injection, L.Ester.EV, 5, w * 168));
  const base = L.runSimulation(events, 56);
  const labs1 = [7 * 24, 3 * 24, 1 * 24].map((ago, i) => ({
    id: 'l' + i, timeH: NOW_H - ago, concValue: L.interpolateConcentration_E2(base, NOW_H - ago), unit: 'pg/ml', analyte: 'E2',
  }));
  const labs12 = labs1.map(l => ({ ...l, concValue: l.concValue * 1.2 }));
  for (const method of ['ekf', 'ou_kalman', 'mipd']) {
    const c1 = L.computeCalibration(base, events, 56, labs1, method, 'retrospective');
    assert.ok(Math.abs(c1.scale - 1) < 0.08, `${method} scale ~1, got ${c1.scale}`);
  }
  const c12 = L.computeCalibration(base, events, 56, labs12, 'mipd', 'retrospective');
  assert.ok(Math.abs(c12.scale - 1.2) < 0.12, `mipd scale ~1.2, got ${c12.scale}`);
});

console.log(`check-gel-model: ${passed} checks passed`);
