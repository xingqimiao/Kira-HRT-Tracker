/**
 * Runnable check for the Transmtf engine adapter (`src/pk/index.ts`).
 *
 * The adapter is where two independently-correct things meet, and every way it can
 * be wrong is invisible on screen: a mis-mapped ester silently simulates nothing, a
 * dropped field empties a whole curve (which reads as "no doses recorded"), and a
 * calibration that cannot recover a known answer produces a plausible-looking wrong
 * number. None of those throw. So the properties are asserted here instead.
 *
 *   node scripts/check-pk-engine.mjs
 *
 * `src/pk/index.ts` imports `../../logic` by extensionless path, which is a bundler
 * convention rather than a Node one, so the resolve hook below fills the extension
 * in — the same local hook `check-sync-merge.mjs` uses.
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

import { registerHooks } from 'node:module';
import { load as tsLoad, resolve as tsResolve } from './lib/ts-extension-hook.mjs';

// Synchronous, so it is in force before the first import below is resolved.
registerHooks({ resolve: tsResolve, load: tsLoad });

const A = await import(pathToFileURL('./src/pk/index.ts').href);
const R = await import(pathToFileURL('./src/engine/registry.ts').href);
const L = await import(pathToFileURL('./logic.ts').href);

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

// ---------------------------------------------------------------------------
// Which compounds the engine accepts
// ---------------------------------------------------------------------------
check('an estradiol ester is accepted', () => {
  assert.equal(A.canRunVendor([ev(L.Route.injection, L.Ester.EV, 4, 24)]), true);
});

check('every supported ester maps, including the BICAL/BICA rename', () => {
  for (const ester of [L.Ester.E2, L.Ester.EB, L.Ester.EV, L.Ester.EC, L.Ester.EN, L.Ester.EU, L.Ester.CPA, L.Ester.BICAL]) {
    assert.equal(A.canRunVendor([ev(L.Route.oral, ester, 1, 24)]), true, 'missing: ' + ester);
  }
});

check('testosterone esters are refused, not silently simulated', () => {
  for (const ester of [L.Ester.T, L.Ester.TC, L.Ester.TE, L.Ester.TU]) {
    assert.equal(A.canRunVendor([ev(L.Route.injection, ester, 100, 24)]), false, 'should refuse: ' + ester);
    assert.equal(A.runSimulation([ev(L.Route.injection, ester, 100, 24)], 56), null);
  }
});

check('one unsupported ester refuses the whole list', () => {
  const mixed = [ev(L.Route.injection, L.Ester.EV, 4, 24), ev(L.Route.injection, L.Ester.TU, 100, 48)];
  assert.equal(A.canRunVendor(mixed), false);
});

// ---------------------------------------------------------------------------
// Engine selection — the veto the app and the server must agree on
// ---------------------------------------------------------------------------
// `chooseEngine` is what the app runs to pick a curve engine; the server's
// `engineForCurve` applies the same rules. These pin the vetos, above all the
// compound one: without it the app drew a *blank* curve for an account whose history
// held an unsupported ester, while the server drew the built-in curve — the two
// disagreeing on exactly the account that could least tell why.
const evList = (ester) => [ev(L.Route.injection, ester, 4, 24)];

check('an explicit transmtf preference is honoured when it can serve', () => {
  assert.equal(R.chooseEngine('transmtf', false, evList(L.Ester.EV)), 'transmtf');
});

check('the built-in default stays the default', () => {
  assert.equal(R.chooseEngine('builtin', false, evList(L.Ester.EV)), 'builtin');
});

check('a transmasc account is kept on the built-in engine', () => {
  assert.equal(R.chooseEngine('transmtf', true, evList(L.Ester.EV)), 'builtin');
});

check('a compound a curve depends on vetoes the engine; a curveless one does not', () => {
  // A T ester in the history: the vendor would refuse the whole list, so the app
  // must fall back rather than ask it for a curve it will not draw.
  assert.equal(R.chooseEngine('transmtf', false, evList(L.Ester.TE)), 'builtin');
  // One such record vetoes the lot, matching `canRunVendor`.
  const mixed = [...evList(L.Ester.EV), ev(L.Route.injection, L.Ester.TU, 100, 48)];
  assert.equal(R.chooseEngine('transmtf', false, mixed), 'builtin');

  // Spironolactone is recorded by neither engine, so it is skipped rather than
  // vetoing — the E2 curve has nothing to lose from its absence.
  assert.equal(R.chooseEngine('transmtf', false, evList(L.Ester.SPIRO)), 'transmtf');
  const withSpiro = [...evList(L.Ester.EV), ev(L.Route.oral, L.Ester.SPIRO, 100, 24)];
  assert.equal(R.chooseEngine('transmtf', false, withSpiro), 'transmtf');
  // ...and the skipped record does not change the E2 curve it was skipped from.
  const bare = A.runSimulation(evList(L.Ester.EV), 70);
  const skipped = A.runSimulation(withSpiro, 70);
  assert.ok(bare && skipped, 'both lists must simulate');
  assert.deepEqual(skipped.concPGmL_E2, bare.concPGmL_E2);
});

check('an empty history does not veto — there is nothing unsupported in it', () => {
  // No events yet is not the same as an unsupported compound; the preference should
  // stand so the first dose is recorded straight onto the chosen engine.
  assert.equal(R.chooseEngine('transmtf', false, []), 'transmtf');
});

check('engineOverruled reports the veto for the UI', () => {
  assert.equal(R.engineOverruled('transmtf', false, evList(L.Ester.EV)), false);
  assert.equal(R.engineOverruled('transmtf', false, evList(L.Ester.TE)), true);
  assert.equal(R.engineOverruled('transmtf', true, evList(L.Ester.EV)), true);
});

// ---------------------------------------------------------------------------
// Result shape
// ---------------------------------------------------------------------------
check('the result carries every channel this app reads', () => {
  const sim = A.runSimulation([ev(L.Route.injection, L.Ester.EV, 4, 168)], 56);
  assert.ok(sim, 'no result');
  for (const field of ['timeH', 'concPGmL', 'concPGmL_E2', 'concPGmL_CPA', 'concNGdL_T', 'auc']) {
    assert.ok(field in sim, 'missing field: ' + field);
  }
  const n = sim.timeH.length;
  assert.ok(n > 0);
  for (const field of ['concPGmL', 'concPGmL_E2', 'concPGmL_CPA', 'concNGdL_T']) {
    assert.equal(sim[field].length, n, field + ' length must match timeH');
  }
  assert.ok(Number.isFinite(sim.auc) && sim.auc > 0, 'auc must be a positive number');
});

check('the testosterone channel is zero-filled, not absent', () => {
  const sim = A.runSimulation([ev(L.Route.injection, L.Ester.EV, 4, 168)], 56);
  assert.ok(sim.concNGdL_T.every(x => x === 0), 'testosterone must be all zeros here');
});

check('testosterone interpolation answers null rather than a wrong curve', () => {
  const sim = A.runSimulation([ev(L.Route.injection, L.Ester.EV, 4, 168)], 56);
  assert.equal(A.interpolateConcentration_T(sim, NOW_H), null);
});

// ---------------------------------------------------------------------------
// Physical sanity
// ---------------------------------------------------------------------------
check('a 4 mg EV injection peaks in the hundreds of pg/mL and decays', () => {
  const sim = A.runSimulation([ev(L.Route.injection, L.Ester.EV, 4, 168)], 56);
  const e2 = sim.concPGmL_E2;
  const peak = Math.max(...e2);
  const atEnd = e2[e2.length - 1];
  assert.ok(peak > 100 && peak < 1000, 'implausible peak: ' + peak);
  assert.ok(atEnd < peak, 'the curve must decay after the peak');
});

check('a bigger dose gives a bigger curve', () => {
  const small = A.runSimulation([ev(L.Route.injection, L.Ester.EV, 2, 24)], 56);
  const big = A.runSimulation([ev(L.Route.injection, L.Ester.EV, 8, 24)], 56);
  assert.ok(Math.max(...big.concPGmL_E2) > Math.max(...small.concPGmL_E2));
});

check('CPA is present on its own channel (the byCompound path)', () => {
  const sim = A.runSimulation([ev(L.Route.oral, L.Ester.CPA, 12.5, 24)], 56);
  const cpa = A.interpolateConcentration_CPA(sim, NOW_H);
  assert.ok(cpa !== null && cpa > 0, 'CPA must be interpolable, got ' + cpa);
});

check('a timed patch self-completes (patchWearH becomes a removal)', () => {
  const sim = A.runSimulation(
    [ev(L.Route.patchApply, L.Ester.E2, 0, 24 * 3, { releaseRateUGPerDay: 100, patchWearH: 48 })],
    56,
  );
  assert.ok(sim, 'no result');
  const e2 = sim.concPGmL_E2;
  // After the patch comes off the level must fall, not keep rising.
  const late = e2[e2.length - 1];
  const peak = Math.max(...e2);
  assert.ok(late < peak, 'the curve must fall after the patch is removed');
});

// ---------------------------------------------------------------------------
// Gel detail — the coverage bridge
// ---------------------------------------------------------------------------
check('gel coverage changes the curve (the bridge fills a gap in the engine)', () => {
  // The vendored engine records a coverage index but its simulation reads only a
  // plain area, and nothing in it turns one into the other — so the adapter does.
  // Without the bridge every coverage setting produces the same curve, which is
  // exactly what an unbridged port would silently do.
  const gel = (coverage) => [ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 0, [L.ExtraKey.gelCoverage]: coverage })];
  const palm = A.runSimulation(gel(1), 56);   // one palm: small, concentrated
  const defaultArea = A.runSimulation(gel(0), 56);
  const arms = A.runSimulation(gel(6), 56);   // both arms: large
  const peak = (sim) => Math.max(...sim.concPGmL_E2);
  assert.notEqual(peak(palm), peak(defaultArea), 'a chosen coverage must differ from the default');
  assert.notEqual(peak(palm), peak(arms), 'different coverages must differ from each other');
  assert.ok(peak(arms) > peak(palm), 'more skin absorbs more, so both arms beats one palm');
});

check('gel product and co-application change the curve', () => {
  const gel = (extras) => [ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 0, ...extras })];
  const peak = (sim) => Math.max(...sim.concPGmL_E2);
  const plain = peak(A.runSimulation(gel({}), 56));
  const other = peak(A.runSimulation(gel({ [L.ExtraKey.gelProductId]: 4 }), 56));
  const sunscreen = peak(A.runSimulation(gel({ [L.ExtraKey.gelCoApplied]: 1 }), 56));
  const moisturiser = peak(A.runSimulation(gel({ [L.ExtraKey.gelCoApplied]: 2 }), 56));
  const washed = peak(A.runSimulation(gel({ [L.ExtraKey.gelWashAfterH]: 1 }), 56));
  assert.notEqual(other, plain, 'a different product must change the curve');
  assert.ok(sunscreen < plain, 'sunscreen lowers absorption');
  assert.ok(moisturiser > plain, 'a moisturiser raises absorption');
  assert.ok(washed < plain, 'washing the site off early lowers absorption');
});

// ---------------------------------------------------------------------------
// Calibration
//
// Every fixture below carries `analyte: 'E2'`. Since 2.3.0 a lab result without
// one reads as "unconfirmed" and is excluded from every calibration — the release
// deliberately stopped guessing the analyte from the unit — so an E2 lab that
// omits it is not an E2 lab at all. Omitting it here did not make these checks
// fail loudly: `computeCalibration` returns the identity when no point survives
// filtering, so the "recovers ~1" case passed by doing nothing at all, and the
// "~1.2" case was the only one that noticed.
// ---------------------------------------------------------------------------
check('calibration off is the identity', () => {
  const events = [ev(L.Route.injection, L.Ester.EV, 5, 24 * 7)];
  const base = A.runSimulation(events, 56);
  const labs = [{ id: 'l1', timeH: NOW_H - 24, concValue: 150, unit: 'pg/ml', analyte: 'E2' }];
  const c = A.computeCalibration(base, events, 56, labs, 'off', 'retrospective');
  assert.equal(c.scale, 1);
  assert.equal(c.factorFn(NOW_H), 1);
});

check('calibrating against the model\'s own curve recovers ~1', () => {
  // The strongest available statement about the estimator adapters: fed the model's
  // own values, every one of them must say "no correction needed". A mis-wired
  // estimator cannot pass this and still look right in the UI.
  const events = [];
  for (let w = 8; w >= 0; w--) events.push(ev(L.Route.injection, L.Ester.EV, 5, w * 168));
  const base = A.runSimulation(events, 56);
  const labs = [7 * 24, 3 * 24, 1 * 24].map((ago, i) => ({
    id: 'l' + i, timeH: NOW_H - ago, concValue: A.interpolateConcentration_E2(base, NOW_H - ago), unit: 'pg/ml',
    analyte: 'E2',
  }));
  for (const method of ['ekf', 'ou_kalman', 'mipd']) {
    const c = A.computeCalibration(base, events, 56, labs, method, 'retrospective');
    assert.ok(Math.abs(c.scale - 1) < 0.05, method + ' scale should be ~1, got ' + c.scale.toFixed(3));
    assert.ok(Math.abs(c.factorFn(NOW_H) - 1) < 0.1, method + ' factor should be ~1');
  }
});

check('calibrating against labs 20% high recovers ~1.2', () => {
  const events = [];
  for (let w = 8; w >= 0; w--) events.push(ev(L.Route.injection, L.Ester.EV, 5, w * 168));
  const base = A.runSimulation(events, 56);
  const labs = [7 * 24, 3 * 24, 1 * 24].map((ago, i) => ({
    id: 'l' + i, timeH: NOW_H - ago,
    concValue: A.interpolateConcentration_E2(base, NOW_H - ago) * 1.2, unit: 'pg/ml',
    analyte: 'E2',
  }));
  for (const method of ['ekf', 'mipd']) {
    const c = A.computeCalibration(base, events, 56, labs, method, 'retrospective');
    assert.ok(Math.abs(c.scale - 1.2) < 0.1, method + ' should recover ~1.2, got ' + c.scale.toFixed(3));
  }
});

check('a calibration with no usable labs leaves the curve alone', () => {
  const events = [ev(L.Route.injection, L.Ester.EV, 5, 24 * 7)];
  const base = A.runSimulation(events, 56);
  // Testosterone-unit lab: not an E2 observation, so it must not be used.
  const c = A.computeCalibration(base, events, 56, [{ id: 'l', timeH: NOW_H - 24, concValue: 500, unit: 'ng/dl' }], 'mipd', 'retrospective');
  assert.equal(c.scale, 1);
  assert.equal(c.points.length, 0);
});

check('without a baseline simulation, calibration is the identity', () => {
  const c = A.computeCalibration(null, [ev(L.Route.injection, L.Ester.EV, 5, 24)], 56, [], 'mipd', 'retrospective');
  assert.equal(c.scale, 1);
  assert.equal(c.factorFn(NOW_H), 1);
});

// ---------------------------------------------------------------------------
// Per-route calibration isolation (3 macro-classes, ON by default, opt-out)
// ---------------------------------------------------------------------------
check('builtin: route isolation defaults ON, and passing false restores unified calibration', () => {
  const slEvents = [
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 10, { [L.ExtraKey.sublingualTier]: 2 }),
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 9, { [L.ExtraKey.sublingualTier]: 2 }),
  ];
  const gelEvents = [
    ev(L.Route.gel, L.Ester.E2, 1.5, 12, { [L.ExtraKey.gelSite]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 4, { [L.ExtraKey.gelSite]: 2 }),
  ];
  const events = [...slEvents, ...gelEvents];
  const sim = L.runSimulation(events, 71);
  const tSL = NOW_H - 24 * 9 + 2.5;
  const labs = [
    { id: 'sl1', timeH: tSL, concValue: L.interpolateConcentration_E2(sim, tSL) * 1.75, unit: 'pg/ml', analyte: 'E2' },
  ];
  const cDefault = L.computeCalibration(sim, events, 71, labs, 'mipd', 'retrospective');
  assert.ok(Math.abs(cDefault.factorFn(NOW_H) - 1) < 0.02, 'default ON isolates uncalibrated transdermal to ~1.0');
  const cUnified = L.computeCalibration(sim, events, 71, labs, 'mipd', 'retrospective', false);
  assert.ok(cUnified.factorFn(NOW_H) > 1.3, 'explicit false shares multiplier across routes');
  assert.equal(cUnified.routes?.length ?? 0, 0);
});

check('builtin: with routeIsolation ON, oral/sublingual does not leak onto transdermal', () => {
  const slEvents = [
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 10, { [L.ExtraKey.sublingualTier]: 2 }),
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 9, { [L.ExtraKey.sublingualTier]: 2 }),
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 8, { [L.ExtraKey.sublingualTier]: 2 }),
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 7, { [L.ExtraKey.sublingualTier]: 2 }),
  ];
  const gelEvents = [
    ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 12, { [L.ExtraKey.gelSite]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 4, { [L.ExtraKey.gelSite]: 2 }),
  ];
  const events = [...slEvents, ...gelEvents];
  const sim = L.runSimulation(events, 71);
  const labT1 = NOW_H - 24 * 8 + 2.5;
  const labT2 = NOW_H - 24 * 7 + 2.5;
  const labs = [
    { id: 'sl1', timeH: labT1, concValue: L.interpolateConcentration_E2(sim, labT1) * 1.75, unit: 'pg/ml', analyte: 'E2' },
    { id: 'sl2', timeH: labT2, concValue: L.interpolateConcentration_E2(sim, labT2) * 1.75, unit: 'pg/ml', analyte: 'E2' },
  ];
  for (const method of ['mipd', 'ekf', 'ou_kalman']) {
    for (const hm of ['retrospective', 'forward']) {
      const c = L.computeCalibration(sim, events, 71, labs, method, hm, true);
      assert.ok(c.factorFn(labT2) > 1.4, `${method}/${hm}: oral/sublingual should stay calibrated, got ${c.factorFn(labT2).toFixed(3)}`);
      assert.ok(Math.abs(c.factorFn(NOW_H) - 1) < 0.02, `${method}/${hm}: uncalibrated transdermal must stay ~1.0, got ${c.factorFn(NOW_H).toFixed(3)}`);
      assert.ok(c.uncalibratedRoutes?.includes('transdermal'), `${method}/${hm}: should flag transdermal as uncalibrated`);
    }
  }
});

check('builtin: two macro-classes with separate labs fit independently', () => {
  const slEvents = [
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 12, { [L.ExtraKey.sublingualTier]: 2 }),
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 11, { [L.ExtraKey.sublingualTier]: 2 }),
  ];
  const gelEvents = [
    ev(L.Route.gel, L.Ester.E2, 1.5, 48, { [L.ExtraKey.gelSite]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 24, { [L.ExtraKey.gelSite]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 8, { [L.ExtraKey.gelSite]: 2 }),
  ];
  const events = [...slEvents, ...gelEvents];
  const sim = L.runSimulation(events, 71);
  const tSL = NOW_H - 24 * 11 + 2;
  const tGel1 = NOW_H - 24 + 6;
  const tGel2 = NOW_H - 8 + 4;
  const labs = [
    { id: 'sl', timeH: tSL, concValue: L.interpolateConcentration_E2(sim, tSL) * 1.8, unit: 'pg/ml', analyte: 'E2' },
    { id: 'g1', timeH: tGel1, concValue: L.interpolateConcentration_E2(sim, tGel1) * 0.75, unit: 'pg/ml', analyte: 'E2' },
    { id: 'g2', timeH: tGel2, concValue: L.interpolateConcentration_E2(sim, tGel2) * 0.75, unit: 'pg/ml', analyte: 'E2' },
  ];
  const c = L.computeCalibration(sim, events, 71, labs, 'mipd', 'retrospective', true);
  const oralSummary = c.routes?.find(r => r.route === 'oral');
  const tdSummary = c.routes?.find(r => r.route === 'transdermal');
  assert.ok(oralSummary && oralSummary.calibrated && oralSummary.scale > 1.4, 'oral/sublingual should learn >1.4x, got ' + oralSummary?.scale);
  assert.ok(tdSummary && tdSummary.calibrated && tdSummary.scale < 0.9, 'transdermal should learn <0.9x, got ' + tdSummary?.scale);
  assert.equal(c.uncalibratedRoutes?.length ?? 0, 0, 'both active macro-classes are calibrated');
});

check('builtin: arm gel and scrotal gel share the transdermal class (no retest needed on site switch)', () => {
  const armEvents = [
    ev(L.Route.gel, L.Ester.E2, 1.5, 24 * 10, { [L.ExtraKey.gelSite]: 0 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 24 * 9, { [L.ExtraKey.gelSite]: 0 }),
  ];
  const scrotalEvents = [
    ev(L.Route.gel, L.Ester.E2, 1.5, 12, { [L.ExtraKey.gelSite]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 4, { [L.ExtraKey.gelSite]: 2 }),
  ];
  const events = [...armEvents, ...scrotalEvents];
  const sim = L.runSimulation(events, 70);
  const tArm = NOW_H - 24 * 9 + 6;
  const labs = [
    { id: 'a1', timeH: tArm, concValue: L.interpolateConcentration_E2(sim, tArm) * 1.6, unit: 'pg/ml', analyte: 'E2' },
  ];
  const c = L.computeCalibration(sim, events, 70, labs, 'mipd', 'retrospective', true);
  assert.ok(c.factorFn(NOW_H) > 1.3, 'arm and scrotal gel share transdermal class, got ' + c.factorFn(NOW_H).toFixed(3));
  assert.equal(c.uncalibratedRoutes?.length ?? 0, 0);
});

check('vendor: with routeIsolation ON, oral/sublingual does not leak onto transdermal', () => {
  const events = [
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 10, { [L.ExtraKey.sublingualTier]: 2 }),
    ev(L.Route.sublingual, L.Ester.EV, 1, 24 * 9, { [L.ExtraKey.sublingualTier]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 16, { [L.ExtraKey.gelSite]: 2 }),
    ev(L.Route.gel, L.Ester.E2, 1.5, 4, { [L.ExtraKey.gelSite]: 2 }),
  ];
  const sim = A.runSimulation(events, 71);
  const tSL = NOW_H - 24 * 9 + 2.5;
  const labs = [
    { id: 'sl1', timeH: tSL, concValue: A.interpolateConcentration_E2(sim, tSL) * 1.8, unit: 'pg/ml', analyte: 'E2' },
  ];
  const c = A.computeCalibration(sim, events, 71, labs, 'mipd', 'retrospective', true);
  assert.ok(c.factorFn(tSL) > 1.3, 'vendor oral/sublingual should be calibrated, got ' + c.factorFn(tSL).toFixed(3));
  assert.ok(Math.abs(c.factorFn(NOW_H) - 1) < 0.03, 'vendor uncalibrated transdermal must stay ~1.0, got ' + c.factorFn(NOW_H).toFixed(3));
  assert.ok(c.uncalibratedRoutes?.includes('transdermal'));
});

console.log('\npk engine adapter: ' + passed + ' checks passed');
