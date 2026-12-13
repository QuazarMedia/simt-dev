import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MODELS, newGatePasses, oldGatePasses, passRate } from './confidence-sim.mjs';

/**
 * RV13 accept bar: a perfectly calibrated simulated model passes the confidence gate at least 80%
 * of the time at the pooled size, and a model whose probabilities are off by 0.05 (too high, too
 * low) or whose logit slope is 0.6 fails at least 80% of the time. A series is one repository's
 * pooled commits: the 258 a rolling-origin evaluation holds (four folds of 42 and the 90 of the
 * holdout), or the 210 floor; the old gate is also run on the 90 the holdout alone gave. `CONFIDENCE_SIM_SERIES=1000` reproduces the figures
 * in dev:ADR-311; the default keeps the run to seconds.
 */
const SERIES = Number(process.env.CONFIDENCE_SIM_SERIES ?? 40);
// A pass rate of 0.85 estimated from 100 series is 0.78 to 0.92, so the claim that it is at least 0.8 uses more; the holdout size is the closer one and costs a third.
const POWER_SERIES = { 258: Math.max(SERIES, 80), 210: Math.max(SERIES, 120), 90: 0 };
const SHOCKS = [0, 0.5];
const POOLED = 258;
const HOLDOUT = 90;
const FLOOR = 210;

test('RV13 a calibrated model passes the gate at least 80% of the time, at the pooled size and at the floor, with labels independent or moving together within a commit', () => {
  for (const commits of [POOLED, FLOOR]) {
    for (const shock of SHOCKS) {
      const rate = passRate(MODELS.calibrated, commits, newGatePasses, POWER_SERIES[commits], 7, { shock });
      assert.ok(rate >= 0.8, `pass rate ${rate} at ${commits} commits, shock ${shock}`);
    }
  }
});

test('RV13 a model off by 0.05, or overconfident, fails the gate at least 80% of the time, at the pooled size and at the floor', () => {
  for (const commits of [POOLED, FLOOR]) {
    for (const name of ['tooHigh', 'tooLow', 'overconfident']) {
      const rate = passRate(MODELS[name], commits, newGatePasses, name === 'tooHigh' ? Math.max(SERIES, 120) : SERIES, 7);
      assert.ok(rate <= 0.2, `${name} passed ${rate} at ${commits} commits`);
    }
  }
});

test('RV13 the gate it replaces passed a calibrated model in at most 10% of series, at either size', () => {
  for (const commits of [POOLED, HOLDOUT]) {
    const rate = passRate(MODELS.calibrated, commits, oldGatePasses, SERIES, 7);
    assert.ok(rate <= 0.1, `old gate passed ${rate} at ${commits} commits`);
  }
});

test('RV13 fewer pooled commits than the floor never pass, however well calibrated', () => {
  assert.equal(passRate(MODELS.calibrated, FLOOR - 1, newGatePasses, 20, 7), 0);
});
