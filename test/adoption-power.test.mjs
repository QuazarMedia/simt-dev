import assert from 'node:assert/strict';
import { test } from 'node:test';

import { R10_MARGIN } from '../src/index/adoption-guard.mjs';
import {
  adoptionRate, armsAdopt, newGuardAdopts, oldGuardAdopts, sequenceAdopts, simulateGain, simulateLinearArms,
  simulateNoise, simulateOvershoot,
} from './adoption-sim.mjs';

/**
 * RV10 accept bar: at a true ReciprocalRank gain of 0.04 the guard adopts at least 80% of the time,
 * and on noise at most 2.5%. A series is the 258 commits a rolling-origin evaluation pools on a
 * repository with this one's history; the moved-commit spread is the one the guards saw on its
 * index (`MOVED`). `ADOPTION_SIM_SERIES=3000` reproduces the calibration-spread figures in dev:ADR-308; the
 * default keeps the run to seconds.
 */
const SERIES = Number(process.env.ADOPTION_SIM_SERIES ?? 200);
// A power of 0.82 estimated from 200 series is 0.77 to 0.87, so the power claim uses more.
const POWER_SERIES = Math.max(SERIES, 600);
// The size is 2.8% against a nominal 2.5%; 1,000 to 1,500 series read 3.0% to 3.1% by chance, so it takes 3,000.
const SIZE_SERIES = Math.max(SERIES, 3000);
const COMMITS = 258;
const CALIBRATION = { r10Sd: 0.085 };
const RANKER = { r10Sd: 0.024 };

const newGuard = (columns) => newGuardAdopts(columns, { margin: R10_MARGIN });

test('RV10 a real gain of 0.04 reciprocal rank is adopted at least 80% of the time', () => {
  // Calibration has the wider Recall@10 spread, so the harder test; the ranker's is narrower and only easier.
  const power = adoptionRate((rng) => simulateGain(rng, COMMITS, CALIBRATION), newGuard, POWER_SERIES, 11);
  assert.ok(power >= 0.8, `power ${power}`);
});

test('RV10 noise is adopted at most 2.5% of the time', () => {
  for (const spread of [CALIBRATION, RANKER]) {
    const rate = adoptionRate((rng) => simulateNoise(rng, COMMITS, spread), newGuard, SERIES, 5000);
    assert.ok(rate <= 0.025, `false-adoption rate ${rate} at Recall@10 spread ${spread.r10Sd}`);
  }
});

test('RV10 noise with no severe loss, so only the MRR and Recall@10 tests protect, stays near the nominal level', () => {
  const rate = adoptionRate((rng) => simulateNoise(rng, COMMITS, { ...CALIBRATION, severeFree: true }), newGuard, SIZE_SERIES, 9000);
  // The percentile bootstrap of 258 commits, three quarters of them unmoved, is a little liberal: 2.8% +/- 0.3%.
  assert.ok(rate <= 0.03, `false-adoption rate ${rate}`);
});

const ARM_SERIES = SERIES;
const sequence = (arms) => sequenceAdopts(arms, { margin: R10_MARGIN });
const corrected = (arms) => armsAdopt(arms, { margin: R10_MARGIN });

test('RV10 the five shrinkage arms keep at least 80% power at a real gain and adopt noise at most 2.5% of the time', () => {
  const gain = adoptionRate((rng) => simulateLinearArms(simulateGain(rng, COMMITS, RANKER)), corrected, ARM_SERIES, 11);
  assert.ok(gain >= 0.8, `power ${gain}`);
  const noise = adoptionRate((rng) => simulateLinearArms(simulateNoise(rng, COMMITS, RANKER)), corrected, ARM_SERIES, 11);
  assert.ok(noise <= 0.025, `false-adoption rate ${noise}`);
  const quiet = adoptionRate((rng) => simulateLinearArms(simulateNoise(rng, COMMITS, { ...RANKER, severeFree: true })), corrected, ARM_SERIES, 11);
  assert.ok(quiet <= 0.03, `false-adoption rate without severe losses ${quiet}`);
});

test('RV10 a ranker that over-corrects is adopted at a smaller arm, which a largest-first sequence never reaches', () => {
  const now = adoptionRate((rng) => simulateOvershoot(rng, COMMITS), corrected, ARM_SERIES, 11);
  const before = adoptionRate((rng) => simulateOvershoot(rng, COMMITS), sequence, ARM_SERIES, 11);
  assert.ok(now >= 0.8, `power ${now}`);
  assert.ok(before <= 0.05, `the sequence adopted ${before}`);
});

test('RV10 the guards this replaces had almost no power at the same gain', () => {
  const calibration = adoptionRate((rng) => simulateGain(rng, COMMITS, CALIBRATION), (c) => oldGuardAdopts(c, { kind: 'calibration' }), SERIES, 11);
  const ranker = adoptionRate((rng) => simulateGain(rng, COMMITS, RANKER), (c) => oldGuardAdopts(c, { kind: 'ranker' }), SERIES, 11);
  assert.ok(calibration <= 0.1, `old calibration power ${calibration}`);
  assert.ok(ranker <= 0.5, `old ranker power ${ranker}`);
});
