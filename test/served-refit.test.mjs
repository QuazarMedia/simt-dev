import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fitModeLearning, fitMonotoneGam } from '../src/index/ranker.mjs';
import { allFoldsExamples, servedModels, servedRankerAdoption, servedRefitPlan } from '../src/index/served-refit.mjs';
import { createRng } from '../src/measure/stats.mjs';

/** Gold is a little above the distractors in the base score and carries a clear feature signal. */
function signalHistory(seed, count = 300) {
  const rng = createRng(seed);
  const trainCount = Math.floor(count * 0.7);
  return Array.from({ length: count }, (_, i) => {
    const train = i < trainCount;
    const goldIdx = Math.floor(rng() * 8);
    const candidates = Array.from({ length: 8 }, (_, c) => ({
      path: `src/mod-${c}.mjs`,
      label: c === goldIdx ? 1 : 0,
      inStage1: true,
      inV3Pool: true,
      baseScore: 1 + rng() * 1.5 + (c === goldIdx ? 0.1 : 0),
      channels: { bm25f: { rank: Math.floor(rng() * 8) + 1, score: rng() * 5 } },
      features: {
        kindPrior: rng() * 1.5,
        grammarConf: rng(),
        recency: rng(),
        commitCount: Math.floor(rng() * 50),
        keyConceptCoverage: c === goldIdx ? 0.8 + rng() * 0.2 : rng() * 0.6,
      },
    }));
    const order = [...candidates].sort((a, b) => b.baseScore - a.baseScore).map((c) => c.path);
    return {
      sha: `s-${seed}-${i}`,
      chronoIdx: i,
      fold: train ? 'train' : 'holdout',
      oofFold: train ? Math.floor((i * 5) / trainCount) : null,
      positives: [`src/mod-${goldIdx}.mjs`],
      stage1Order: order,
      v3Order: order,
      candidates,
    };
  });
}

test('RV14 the holdout joins the training folds as one newer fold, and nothing else changes', () => {
  const history = signalHistory(5, 100);
  const joined = allFoldsExamples(history);
  assert.ok(joined.every((ex) => ex.fold === 'train'));
  const holdoutFold = new Set(joined.filter((_, i) => history[i].fold === 'holdout').map((ex) => ex.oofFold));
  assert.deepEqual([...holdoutFold], [5]);
  assert.deepEqual(joined.filter((_, i) => history[i].fold === 'train'), history.filter((ex) => ex.fold === 'train'));
  assert.equal(allFoldsExamples(history.filter((ex) => ex.fold === 'train')), null, 'no holdout, nothing newer to add');
});

test('RV14 the calibration is refit only when no conformal threshold was measured against it', () => {
  assert.deepEqual(servedRefitPlan({ rankerAdopted: 1, calibrationAdopted: 1, confidenceServed: false }), { ranker: true, calibration: true });
  assert.deepEqual(servedRefitPlan({ rankerAdopted: 1, calibrationAdopted: 1, confidenceServed: true }), { ranker: true, calibration: false });
  assert.deepEqual(servedRefitPlan({ rankerAdopted: 0, calibrationAdopted: 0, confidenceServed: false }), { ranker: false, calibration: false });
});

test('RV14 a refit sees the newest fold, keeps the causal calibration metrics and leaves a plan-excluded model alone', () => {
  const history = signalHistory(5, 100);
  const causal = { calibration: { metrics: { holdoutEce: 0.01 }, curves: 'causal' }, ranker: { tables: 'causal' } };
  const seen = [];
  const fitters = {
    fitCalibration: (joined) => { seen.push(['calibration', joined]); return { curves: 'refit', metrics: { holdoutEce: 0.5 } }; },
    fitRanker: (joined) => { seen.push(['ranker', joined]); return { tables: 'refit' }; },
  };
  const both = servedModels(history, causal, { ranker: true, calibration: true }, fitters);
  assert.deepEqual(both.calibration, { curves: 'refit', metrics: { holdoutEce: 0.01 }, fittedOn: 'all-folds' });
  assert.deepEqual(both.ranker, { tables: 'refit', fittedOn: 'all-folds' });
  for (const [, joined] of seen) {
    assert.equal(joined.length, history.length, 'every commit, holdout included');
    assert.ok(joined.some((ex) => ex.sha === history.at(-1).sha && ex.fold === 'train'));
  }

  seen.length = 0;
  const none = servedModels(history, causal, { ranker: false, calibration: false }, fitters);
  assert.equal(none.calibration, causal.calibration);
  assert.equal(none.ranker, causal.ranker);
  assert.equal(seen.length, 0);
});

test('RV14 an adopted ranker is served refit on all folds while every verdict stays the causal one', () => {
  const history = signalHistory(5);
  const learned = fitModeLearning(history, { mode: 'v4' });
  assert.equal(learned.summary.adopted, 1, 'the fixture has a real gain to adopt');
  assert.equal(learned.ranker.fittedOn, 'all-folds');
  assert.equal(learned.causal.ranker.fittedOn, undefined);
  assert.deepEqual(learned.causal.ranker, fitMonotoneGam(history), 'the evidence is about the train-only fit');
  assert.notDeepEqual(learned.ranker.tables, learned.causal.ranker.tables);

  const holdoutShas = new Set(history.filter((ex) => ex.fold === 'holdout').map((ex) => ex.sha));
  assert.ok(holdoutShas.size > 0);
  assert.notDeepEqual(learned.ranker.precisionPriors, learned.causal.ranker.precisionPriors, 'the newest commits move the precision priors');

  assert.deepEqual(learned.conformal.cord, learned.causal.calibration.cord, 'the threshold stays with the model it was measured on');
  assert.deepEqual(learned.calibration, learned.causal.calibration, 'a calibration that was not adopted is not refit');
});

test('RV14 a ranker that was not adopted stays the train-only fit', () => {
  const history = signalHistory(5).map((ex) => ({
    ...ex,
    candidates: ex.candidates.map((c) => ({ ...c, features: { ...c.features, keyConceptCoverage: 0.5 } })),
  }));
  const learned = fitModeLearning(history, { mode: 'v4' });
  assert.equal(learned.summary.adopted, 0);
  assert.equal(learned.ranker, learned.causal.ranker);
  assert.equal(learned.ranker.fittedOn, undefined);
});

test('a v4 ranker judged on stage-1 scores is not served over an adopted calibrated fusion', () => {
  const judged = { adopted: 1, eta: 0.5, deltaMrrLower95: 0.01, reason: 'adopted' };
  const refused = servedRankerAdoption(judged, { mode: 'v4', calibrationAdopted: 1 });
  assert.equal(refused.adopted, 0);
  assert.equal(refused.eta, 0);
  assert.equal(refused.judgedEta, 0.5);
  assert.equal(refused.reason, 'calibrated-base-unjudged');
  assert.equal(refused.deltaMrrLower95, 0.01);
  assert.equal(servedRefitPlan({ rankerAdopted: refused.adopted, calibrationAdopted: 1, confidenceServed: false }).ranker, false);

  assert.equal(servedRankerAdoption(judged, { mode: 'v4', calibrationAdopted: 0 }), judged);
  assert.equal(servedRankerAdoption(judged, { mode: 'v5', calibrationAdopted: 1 }), judged);
  const rejected = { adopted: 0, eta: 0, reason: 'no-significant-gain' };
  assert.equal(servedRankerAdoption(rejected, { mode: 'v4', calibrationAdopted: 1 }), rejected);
});
