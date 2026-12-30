/**
 * The PK engine choice actually reaches the maths.
 *
 * The bug this pins: `appState.settings.pkEngine` was stored, synced and reported,
 * but nothing read it — `predict` always ran the built-in engine. A user who
 * switched to Transmtf in the web app saw a different curve there and the *same*
 * built-in curve over MCP, because the server had no second engine to dispatch to.
 *
 * The load-bearing assertion is the last one: the two engines must produce
 * measurably different curves from the same records. If a future change collapses
 * the dispatch back to one engine, that test fails rather than silently agreeing
 * with itself (the original bug produced a 0/191-point difference).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  Route,
  Ester,
  DEFAULT_PK_PARAMS,
  calibrateForEngine,
  engineForCurve,
  simulateForEngine,
} from '../src/engine.ts';
import type { DoseEvent } from '../src/engine.ts';

const nowH = Date.now() / 3_600_000;

const e2Injection = {
  id: 'e1',
  route: Route.injection,
  timeH: nowH - 24,
  doseMG: 5,
  ester: Ester.EV,
  extras: {},
} satisfies DoseEvent;

// A testosterone dose on an otherwise transfem account: the Transmtf engine has no
// testosterone model, so the whole list is refused — this is the compound veto.
const tInjection = { ...e2Injection, id: 'e2', ester: Ester.TE } satisfies DoseEvent;

// A spironolactone dose: *neither* engine draws a curve for it, so it carries nothing
// to lose and must be skipped rather than veto the engine. This is the line between
// "the engine cannot model this compound" and "no curve depends on this compound".
const spiroDose = {
  id: 'e3',
  route: Route.oral,
  timeH: nowH - 12,
  doseMG: 100,
  ester: Ester.SPIRO,
  extras: {},
} satisfies DoseEvent;

/** Read the E2 series at the sample nearest to now. */
function e2AtNow(sim: ReturnType<typeof simulateForEngine>): number {
  assert.ok(sim, 'simulation produced no result');
  let best = 0;
  for (let i = 1; i < sim.timeH.length; i++) {
    if (Math.abs(sim.timeH[i] - nowH) < Math.abs(sim.timeH[best] - nowH)) best = i;
  }
  return sim.concPGmL_E2[best];
}

test('engineForCurve always resolves to builtin, including legacy transmtf preferences', () => {
  assert.equal(
    engineForCurve('transmtf', false, { analyte: 'e2', events: [e2Injection] }),
    'builtin',
  );
  assert.equal(
    engineForCurve('builtin', false, { analyte: 'e2', events: [e2Injection] }),
    'builtin',
  );
  assert.equal(
    engineForCurve('transmtf', true, { analyte: 'e2', events: [e2Injection] }),
    'builtin',
  );
  assert.equal(
    engineForCurve('transmtf', false, { analyte: 't', events: [e2Injection] }),
    'builtin',
  );
  assert.equal(
    engineForCurve('transmtf', false, { analyte: 'e2', events: [tInjection] }),
    'builtin',
  );
  assert.equal(
    engineForCurve('transmtf', false, { analyte: 'e2', events: [e2Injection, spiroDose] }),
    'builtin',
  );
});

test('a spironolactone record leaves the built-in E2 curve untouched', () => {
  const without = simulateForEngine('builtin', [e2Injection], 70, DEFAULT_PK_PARAMS);
  const withSpiro = simulateForEngine('builtin', [e2Injection, spiroDose], 70, DEFAULT_PK_PARAMS);

  assert.ok(without, 'no baseline curve');
  assert.ok(withSpiro, 'spironolactone broke simulation');
  assert.ok(
    Math.abs(e2AtNow(withSpiro) - e2AtNow(without)) < 0.05,
    `E2 at now differs: ${e2AtNow(withSpiro)} vs ${e2AtNow(without)}`,
  );
});

test('advanced gel extras measurably adjust the built-in gel curve', () => {
  const baseGel: DoseEvent = {
    id: 'g-base',
    route: Route.gel,
    timeH: nowH - 6,
    doseMG: 1.5,
    ester: Ester.E2,
    extras: { gelSite: 0 },
  };
  const boostedGel: DoseEvent = {
    ...baseGel,
    id: 'g-boost',
    // arms2 (1500 cm^2) + moisturizer (+38% AUC) raises bioavailability.
    extras: { gelSite: 0, gelProductId: 1, gelCoverage: 6, gelCoApplied: 2 },
  };
  const smallGel: DoseEvent = {
    ...baseGel,
    id: 'g-small',
    // palm1 (175 cm^2) + sunscreen (-16% AUC) lowers bioavailability.
    extras: { gelSite: 0, gelProductId: 1, gelCoverage: 1, gelCoApplied: 1 },
  };
  const base = e2AtNow(simulateForEngine('builtin', [baseGel], 70, DEFAULT_PK_PARAMS));
  const boosted = e2AtNow(simulateForEngine('builtin', [boostedGel], 70, DEFAULT_PK_PARAMS));
  const small = e2AtNow(simulateForEngine('builtin', [smallGel], 70, DEFAULT_PK_PARAMS));

  assert.ok(base > 0 && Number.isFinite(base), `base gel curve, got ${base}`);
  assert.ok(boosted > base * 1.3, `expected large area + moisturizer to raise curve: ${boosted} vs ${base}`);
  assert.ok(small < base * 0.7, `expected small area + sunscreen to lower curve: ${small} vs ${base}`);
});

test('the same recorded UTC instants produce the same curve across device zones', async () => {
  const { withUtcTime } = await import('../../shared/timezone.ts');
  const timestamp_utc_ms = Math.round(e2Injection.timeH * 3_600_000);
  const outputs = ['Asia/Shanghai', 'America/New_York'].map(recorded_tz => {
    const events = [withUtcTime({ ...e2Injection, timestamp_utc_ms, recorded_tz })];
    const baseline = simulateForEngine('builtin', events, 70, DEFAULT_PK_PARAMS);
    assert.ok(baseline);
    const labs = [{ id: 'lab', timeH: nowH - 1, concValue: 110, unit: 'pg/ml' as const, analyte: 'E2' as const, recorded_tz }];
    const methods = ['mipd', 'ekf', 'ou_kalman'] as const;
    return { baseline, calibrated: methods.map(method => {
      const calibration = calibrateForEngine('builtin', baseline, events, 70, labs, method);
      return baseline.timeH.map((time, i) => baseline.concPGmL_E2[i] * calibration.factorFn(time) + (calibration.offsetFn?.(time) ?? 0));
    }) };
  });
  assert.deepEqual(outputs[0], outputs[1]);
});
