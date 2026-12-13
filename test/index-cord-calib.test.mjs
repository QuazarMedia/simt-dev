import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  evaluateConformalCoverage,
  fitConformalThreshold,
} from '../src/brief/conformal.mjs';
import {
  cordScaleProbabilities,
  extractTop1Features,
  expectedCalibrationError,
  fitChannelCalibration,
  predictTop1Cord,
} from '../src/index/calibrate.mjs';
import {
  NonFiniteProbabilityError,
  clampProb,
  fitPlattMarginLogistic,
  recalibrateRecentBlock,
  recentPriorShare,
  round4,
  sigmoid,
} from '../src/index/cord-calibrate.mjs';

function makeRegimeShiftExamples(count = 600, seed = 29) {
  let rng = seed >>> 0;
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  const examples = [];
  const trainCount = Math.floor(count * 0.6);
  for (let chronoIdx = 0; chronoIdx < count; chronoIdx += 1) {
    const fold = chronoIdx < trainCount ? 'train' : 'holdout';
    const oofFold = fold === 'train' ? Math.min(4, Math.floor((chronoIdx * 5) / trainCount)) : null;
    const isOldRegime = chronoIdx < Math.floor(trainCount * 0.72);
    const poolSize = isOldRegime ? 8 : 36;
    const topBoost = rand() * 0.6;
    const tier1 = rand() < 0.3 ? 1 : 0;
    const bmTop = 9 + rand() * 5;
    const pTrue = 1 / (1 + Math.exp(-(
      (isOldRegime ? 1.5 : -1.1) + 1.8 * topBoost + 0.8 * tier1 + 0.1 * (bmTop - 10)
    )));
    const goldAt1 = rand() < pTrue;
    const u = rand();
    const goldIdx = goldAt1 ? 0 : (u < 0.70 ? 1 : u < 0.88 ? 2 : 3 + Math.floor(rand() * 3));
    const candidates = Array.from({ length: poolSize }, (_, c) => {
      const isGold = c === goldIdx;
      const bmRank = c + 1;
      const bmScore = Math.max(0.2, c === 0 ? bmTop : 8 - c * 0.35);
      return {
        path: `src/f-${c}.mjs`,
        label: isGold ? 1 : 0,
        baseScore: 12 - c * 0.25 + (c === 0 ? topBoost : 0),
        channels: {
          bm25f: { rank: bmRank, score: bmScore },
          commit_ir: { rank: isGold ? 1 : ((c % 6) + 2), score: isGold ? 4 : 1 },
        },
        features: { tier1Anchor: c === 0 ? tier1 : 0 },
      };
    });
    examples.push({
      sha: `shift-${chronoIdx}`,
      chronoIdx,
      fold,
      oofFold,
      positives: [`src/f-${goldIdx}.mjs`],
      channelQpp: {
        bm25f: { phi: 0.8 + rand() * 0.6 },
        commit_ir: { phi: 0.7 },
      },
      candidates,
    });
  }
  return examples;
}

test('LF12 CORD extracts 6 covariates including bm25fTop1Margin and logPoolSizeNorm, and preserves legacy 5-weight compat', () => {
  const smallPool = [
    { score: 10, familyCount: 3, tier1Anchor: true, channels: { bm25f: { score: 20 } } },
    { score: 6, familyCount: 1, tier1Anchor: false, channels: { bm25f: { score: 5 } } },
  ];
  const largePool = [
    ...smallPool,
    ...Array.from({ length: 198 }, (_, i) => ({ score: 5 - i * 0.01, familyCount: 1, tier1Anchor: false })),
  ];
  const fSmall = extractTop1Features(smallPool);
  const fLarge = extractTop1Features(largePool);
  assert.equal(fSmall.length, 6);
  assert.equal(fLarge.length, 6);
  assert.ok(fSmall[4] > 0.7, `expected bm25fTop1Margin > 0.7, got ${fSmall[4]}`);
  assert.ok(fLarge[5] > fSmall[5], 'logPoolSizeNorm increases with candidate pool size');
  assert.ok(fLarge[5] >= 0.99 && fLarge[5] <= 1.0);

  const legacyProb = predictTop1Cord([-1, 0.5, 0.2, 0.3, 0.4], fSmall);
  assert.ok(legacyProb > 0 && legacyProb < 1);
});

test('LF12 recency-weighted 7x7 IRLS + post-OOF recalibration achieves holdoutTop1Ece <= 0.040, holdoutEce <= 0.025, TPCR === 0, and coverage in [0.88, 0.94] under regime shift', () => {
  const examples = makeRegimeShiftExamples(600, 29);
  const cal = fitChannelCalibration(examples, { channels: ['bm25f', 'commit_ir'] });
  assert.equal(cal.cord.weights.length, 7);
  assert.ok(cal.cord.recalibration, 'expected post-OOF recent-block recalibration metadata');
  assert.equal(cal.metrics.tpcr, 0);
  assert.ok(
    cal.metrics.holdoutTop1Ece <= 0.040,
    `expected holdoutTop1Ece <= 0.040 under regime shift, got ${cal.metrics.holdoutTop1Ece}`,
  );
  assert.ok(
    cal.metrics.holdoutEce <= 0.025,
    `expected holdoutEce <= 0.025 under regime shift, got ${cal.metrics.holdoutEce}`,
  );

  // Split-conformal calibration over first half of holdout -> evaluate on second half
  const holdout = examples.filter((e) => e.fold === 'holdout');
  const probFor = (ex) => {
    const sorted = [...ex.candidates]
      .map((c) => ({ ...c, score: Number(c.baseScore ?? 0) }))
      .sort((a, b) => b.score - a.score);
    const p1 = predictTop1Cord(cal.cord.weights, extractTop1Features(sorted));
    const probs = cordScaleProbabilities(sorted.map((c) => c.score), p1, cal.cord.alphaT);
    return new Map(sorted.map((c, idx) => [c.path, probs[idx]]));
  };
  const mid = Math.floor(holdout.length / 2);
  const calibSlice = holdout.slice(0, mid);
  const evalSlice = holdout.slice(mid);
  const cache = new WeakMap();
  const getP = (cand, ex) => {
    let m = cache.get(ex);
    if (!m) {
      m = probFor(ex);
      cache.set(ex, m);
    }
    return m.get(cand.path) ?? 0;
  };
  const fitted = fitConformalThreshold(calibSlice, { alpha: 0.1, getCandidateProb: getP });
  const evalCov = evaluateConformalCoverage(evalSlice, fitted.tau, getP);
  assert.ok(
    evalCov.coverage >= 0.88 && evalCov.coverage <= 0.94,
    `expected split-conformal coverage in [0.88, 0.94], got ${evalCov.coverage}`,
  );
});


test('holdout labels and duplicate commit views cannot change the fitted calibration', () => {
  const examples = makeRegimeShiftExamples(120);
  const fit = (rows) => fitChannelCalibration(rows, { channels: ['bm25f', 'commit_ir'] });
  const original = fit(examples);
  const mutated = fit(examples.flatMap((ex) => {
    const row = ex.fold === 'holdout' ? {
      ...ex, candidates: ex.candidates.map((candidate) => ({ ...candidate, label: Number(!candidate.label) })),
    } : ex;
    return [row, { ...row, view: 'body' }];
  }));

  assert.deepEqual(mutated.curves, original.curves);
  assert.deepEqual(mutated.shrinkage, original.shrinkage);
  assert.deepEqual(mutated.cord.weights, original.cord.weights);
  assert.equal(mutated.metrics.trainingCommits, original.metrics.trainingCommits);
  assert.equal(mutated.metrics.holdoutCommits, original.metrics.holdoutCommits);
  assert.equal(mutated.metrics.trainingViews, original.metrics.trainingViews * 2);
  assert.equal(mutated.metrics.holdoutViews, original.metrics.holdoutViews * 2);
  assert.notEqual(mutated.metrics.holdoutTop1Ece, original.metrics.holdoutTop1Ece);
});

test('Q04: rolling OOF L2 preserves margin slope and recent-block prior shrinks toward base prediction without 1.35 ceiling', () => {
  // 1. Causal L2 avoids slope crushing when margin_1_2 carries genuine signal across 5 chronological folds
  const oofRows = [];
  for (let i = 0; i < 150; i += 1) {
    const fold = Math.min(4, Math.floor((i * 5) / 150));
    const margin = (i % 10) * 0.4;
    const p = 1 / (1 + Math.exp(-(-1.2 + 0.95 * margin)));
    const y = ((i * 37) % 100) / 100 < p ? 1 : 0;
    oofRows.push({ sha: `r-${i}`, oofFold: fold, weight: 1, x: [margin, 0.5, 0.5, 0, 0.2, 0.5], y });
  }
  const wCausal = fitPlattMarginLogistic(oofRows, { l2: null });
  const wHeavy = fitPlattMarginLogistic(oofRows, { l2: 32 });
  assert.ok(wCausal[1] > wHeavy[1] * 1.5, `expected causal margin weight ${wCausal[1]} >> heavy l2=32 weight ${wHeavy[1]}`);

  // 2. Prior-weight inversion check: upward hit-rate shift aligned with base prediction does NOT pull deltaIntercept negative
  const shiftRows = [];
  for (let i = 0; i < 150; i += 1) {
    const fold = Math.min(4, Math.floor((i * 5) / 150));
    const margin = fold === 4 ? 2.5 : 0.4;
    const p = 1 / (1 + Math.exp(-(-0.8 + 0.8 * margin)));
    const y = ((i * 29) % 100) / 100 < p ? 1 : 0;
    shiftRows.push({ sha: `s-${i}`, oofFold: fold, weight: 1, x: [margin, 0.5, 0.5, 0, 0.2, 0.5], y });
  }
  const base = [-0.8, 0.8, 0, 0, 0, 0, 0];
  const recal = recalibrateRecentBlock(shiftRows, base);
  assert.ok(recal.meta.recentHitRate > recal.meta.priorHitRate + 0.15);
  assert.ok(recal.meta.deltaIntercept >= -0.08, `expected no negative prior-inversion pull, got ${recal.meta.deltaIntercept}`);

  // 3. Temperature ceiling relaxed beyond 1.35 when recent fold has steeper under-confident slope
  const steepRows = [];
  for (let i = 0; i < 150; i += 1) {
    const fold = Math.min(4, Math.floor((i * 5) / 150));
    const high = i % 2 === 0;
    const margin = high ? 3.0 : -1.0;
    const y = fold === 4 ? (high ? 1 : 0) : (i % 3 === 0 ? 1 : 0);
    steepRows.push({ sha: `t-${i}`, oofFold: fold, weight: 1, x: [margin, 0, 0, 0, 0, 0], y });
  }
  const recalSteep = recalibrateRecentBlock(steepRows, [-0.5, 0.8, 0, 0, 0, 0, 0]);
  assert.ok(recalSteep.meta.temp > 1.35, `expected temp > 1.35 without artificial cap, got ${recalSteep.meta.temp}`);
});

function driftRows({ recentShift }) {
  const rows = [];
  for (let i = 0; i < 300; i += 1) {
    const fold = Math.min(4, Math.floor((i * 5) / 300));
    const margin = (i % 10) * 0.35;
    const logit = -1.2 + 0.9 * margin + (fold === 4 ? recentShift : 0);
    const y = ((i * 37) % 100) / 100 < 1 / (1 + Math.exp(-logit)) ? 1 : 0;
    rows.push({ sha: `d-${i}`, oofFold: fold, weight: 1, x: [margin, 0.5, 0.5, 0, 0.2, 0.5], y });
  }
  return rows;
}

test('RV14 the recent block keeps its prior continuously: no jump at the old 2 sigma step', () => {
  assert.equal(recentPriorShare(0), 1);
  assert.equal(recentPriorShare(1), 1, 'one standard error of drift is noise: the prior stays whole');
  assert.equal(recentPriorShare(4), 1);
  let previous = 1;
  for (let z2 = 0; z2 <= 100; z2 += 0.001) {
    const share = recentPriorShare(z2);
    assert.ok(share <= previous + 1e-12, `non-increasing at ${z2}`);
    assert.ok(previous - share < 0.005, `no step at ${z2}: ${previous} -> ${share}`);
    previous = share;
  }
  assert.ok(Math.abs(recentPriorShare(3.999) - recentPriorShare(4.001)) < 1e-3);
  assert.equal(4 * recentPriorShare(8), 1, 'the block weighs as much as its prior at z2 = 8');
  assert.ok(4 * recentPriorShare(64) < 1 / 50, 'an eight-sigma shift sheds almost all of the prior');
});

test('RV14 drift is measured against a model that never saw the recent fold', () => {
  const noDrift = driftRows({ recentShift: 0 });
  const drifted = driftRows({ recentShift: 1.6 });
  const base = (rows) => fitPlattMarginLogistic(rows, { l2: null });

  const quiet = recalibrateRecentBlock(noDrift, base(noDrift));
  const loud = recalibrateRecentBlock(drifted, base(drifted));
  assert.ok(quiet.meta.driftZ2 < 4, `no drift stays inside noise, got z2 ${quiet.meta.driftZ2}`);
  assert.equal(quiet.meta.priorWeight, round4(quiet.meta.recentCount * 4), 'no drift, no shed prior');
  assert.ok(loud.meta.driftZ2 > 16, `drift is seen, got z2 ${loud.meta.driftZ2}`);
  assert.ok(loud.meta.priorWeight < loud.meta.recentCount, 'the recent block outweighs its prior under drift');

  // The base fitted on every row has absorbed the drift: the in-sample measure sees less of it.
  const all = base(drifted);
  const recent = drifted.filter((row) => row.oofFold === 4);
  const hits = recent.reduce((sum, row) => sum + row.y, 0) / recent.length;
  const inSample = recent.reduce((sum, row) => sum + predictTop1Cord(all, row.x), 0) / recent.length;
  const sd = Math.sqrt(Math.max(0.01, inSample * (1 - inSample)) / recent.length);
  assert.ok(((hits - inSample) / sd) ** 2 < loud.meta.driftZ2, 'the held-out measure is the larger');
});

test('RV14 a probability that is not a finite number raises a named error', () => {
  for (const bad of [Number.NaN, Infinity, -Infinity, '0.5', null, undefined, {}]) {
    assert.throws(() => clampProb(bad), (error) => error instanceof NonFiniteProbabilityError && error.name === 'NonFiniteProbabilityError');
  }
  assert.equal(clampProb(0.5), 0.5);
  assert.equal(clampProb(2), 1 - 1e-4);
  assert.throws(() => expectedCalibrationError([0.4, Number.NaN], [1, 0]), NonFiniteProbabilityError);
  assert.throws(() => sigmoid(Number.NaN), NonFiniteProbabilityError);
});
