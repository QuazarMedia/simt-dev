import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BOOTSTRAP_DRAWS, R10_MARGIN, SEVERE_CAP, armStatistics, bootstrapMeans, lowerBound, rollingOriginSplits,
  selectArm, upperBound,
} from '../src/index/adoption-guard.mjs';
import { fitChannelCalibration } from '../src/index/calibrate.mjs';
import { fitModeLearning } from '../src/index/ranker.mjs';
import { createRng } from '../src/measure/stats.mjs';
import { makeHeadroomNoise } from './adoption-sim.mjs';

const constant = (n, value) => Array.from({ length: n }, () => value);
/** A series whose lower bound is clearly positive: every commit gains. */
const gaining = (n = 200) => ({ mrr: constant(n, 0.1), r10: constant(n, 0), severe: constant(n, 0) });
const arm = (eta, overrides = {}) => ({ eta, ...gaining(), ...overrides });

test('RV10 the bootstrap draws at least 10,000 times from the shared seeded generator', () => {
  assert.ok(BOOTSTRAP_DRAWS >= 10000);
  const column = Array.from({ length: 40 }, (_, i) => Math.sin(i) / 3);
  const [fast] = bootstrapMeans([column]);
  assert.equal(fast.length, BOOTSTRAP_DRAWS);

  // The reference draws `floor(u * n)` from `createRng`, one resample at a time.
  const reference = (values, draws) => {
    const rng = createRng(0x51a70007);
    const out = [];
    for (let b = 0; b < draws; b += 1) {
      let sum = 0;
      for (let i = 0; i < values.length; i += 1) sum += values[Math.floor(rng() * values.length)];
      out.push(sum / values.length);
    }
    return out.sort((a, b) => a - b);
  };
  assert.deepEqual([...fast], reference(column, BOOTSTRAP_DRAWS));
});

test('RV10 a pool too large to cache draws the same resamples as a cached one', () => {
  const big = Array.from({ length: 1100 }, (_, i) => Math.cos(i * 1.3));
  const [uncached] = bootstrapMeans([big], 8000);
  const rng = createRng(0x51a70007);
  const expected = [];
  for (let b = 0; b < 8000; b += 1) {
    let sum = 0;
    for (let i = 0; i < big.length; i += 1) sum += big[Math.floor(rng() * big.length)];
    expected.push(sum / big.length);
  }
  assert.deepEqual([...uncached], expected.sort((a, b) => a - b));
});

test('RV10 the same series gives the same statistics and the same decision, byte for byte', () => {
  const rng = createRng(99);
  const columns = {
    mrr: Array.from({ length: 258 }, () => (rng() < 0.3 ? rng() - 0.4 : 0)),
    r10: Array.from({ length: 258 }, () => (rng() - 0.5) * 0.1),
    severe: Array.from({ length: 258 }, () => Number(rng() < 0.01)),
  };
  const run = () => JSON.stringify(selectArm([{ eta: 1, ...columns }, { eta: 0.5, ...columns }]));
  assert.equal(run(), run());
});

test('RV10 every arm is tested and the largest passing, eligible arm is adopted', () => {
  const result = selectArm([arm(0.25), arm(1), arm(0.5)]);
  assert.deepEqual(result.entries.map((e) => e.eta), [1, 0.5, 0.25]);
  assert.equal(result.selected.eta, 1);
  assert.equal(result.reason, 'adopted');
  assert.deepEqual(result.entries.map((e) => e.tested), [true, true, true]);
});

test('RV10 a smaller arm is adopted when the largest shows no gain', () => {
  const noGain = arm(1, { mrr: constant(200, 0) });
  const result = selectArm([noGain, arm(0.5)]);
  assert.equal(result.selected.eta, 0.5);
  assert.equal(result.entries[0].mrrPass, false);
  assert.equal(selectArm([noGain, arm(0.5, { mrr: constant(200, 0) })]).failedTest, 'mrr');
});

test('RV10 both tests must pass for an arm: MRR superiority and Recall@10 non-inferiority', () => {
  const r10Only = arm(1, { r10: constant(200, -0.5) });
  const result = selectArm([r10Only, arm(0.5)]);
  assert.equal(result.selected.eta, 0.5);
  assert.equal(selectArm([r10Only]).failedTest, 'r10');
  assert.equal(selectArm([arm(1, { mrr: constant(200, 0), r10: constant(200, -0.5) })]).failedTest, 'mrr');
});

test('RV10 each arm is tested at alpha / k: a series that passes alone fails among five arms', () => {
  const rng = createRng(4);
  const mrr = Array.from({ length: 258 }, () => (rng() < 0.3 ? (rng() - 0.5) * 0.9 : 0));
  const shifted = mrr;
  const alone = armStatistics({ ...gaining(258), mrr: shifted }, { alpha: 0.025 });
  const shared = armStatistics({ ...gaining(258), mrr: shifted }, { alpha: 0.005 });
  assert.ok(shared.deltaMrrLower95 < alone.deltaMrrLower95);
  const one = selectArm([{ eta: 1, ...gaining(258), mrr: shifted }]);
  assert.equal(one.entries[0].deltaMrrLower95, alone.deltaMrrLower95, 'a single arm is tested at the full level');
  const five = selectArm([1, 0.75, 0.5, 0.25, 0.125].map((eta) => ({ eta, ...gaining(258), mrr: shifted })));
  assert.equal(five.entries[0].deltaMrrLower95, shared.deltaMrrLower95);
});

test('RV10 an arm that gains but loses too many commits steps down to the next arm that gains', () => {
  const severe = Array.from({ length: 200 }, (_, i) => Number(i < 8));
  const result = selectArm([arm(1, { severe }), arm(0.5)]);
  assert.equal(result.entries[0].eligible, false);
  assert.equal(result.selected.eta, 0.5);
  const all = selectArm([arm(1, { severe }), arm(0.5, { severe })]);
  assert.equal(all.selected, null);
  assert.equal(all.reason, 'regression-budget-exceeded');
  // Unsafe and without a gain is not adopted at any size.
  const noGainUnsafe = selectArm([arm(1, { severe, mrr: constant(200, 0) })]);
  assert.equal(noGainUnsafe.selected, null);
  assert.equal(noGainUnsafe.reason, 'no-significant-gain');
});

test('RV10 an arm worse than v3 is not adopted even when it gains on the served order', () => {
  const worse = arm(1, { vsV3: constant(200, -0.05) });
  assert.equal(selectArm([worse]).selected, null);
  assert.equal(selectArm([worse, arm(0.5, { vsV3: constant(200, 0) })]).selected.eta, 0.5);
});

test('RV10 Recall@10 is non-inferior at its margin and not beyond it', () => {
  const at = selectArm([arm(1, { r10: constant(200, -R10_MARGIN) })]);
  assert.equal(at.entries[0].deltaR10Lower95, -R10_MARGIN);
  assert.equal(at.selected.eta, 1);
  const beyond = selectArm([arm(1, { r10: constant(200, -R10_MARGIN - 0.001) })]);
  assert.equal(beyond.selected, null);
  assert.equal(beyond.failedTest, 'r10');
});

test('RV10 the severe-drop share is judged by its upper confidence bound against the 3% cap', () => {
  assert.equal(SEVERE_CAP, 0.03);
  const share = (n, k) => Array.from({ length: n }, (_, i) => Number(i < k));
  // 1.25% of 800 commits: the upper bound stays under the cap.
  const comfortable = armStatistics({ ...gaining(800), severe: share(800, 10) });
  assert.ok(comfortable.severeDropUpper95 <= SEVERE_CAP, `${comfortable.severeDropUpper95}`);
  assert.equal(comfortable.severePass, true);
  // 2.5% of 200 commits is under the cap as a count, but the bound is not.
  const tight = armStatistics({ ...gaining(200), severe: share(200, 5) });
  assert.ok(tight.severeDropRate < SEVERE_CAP);
  assert.ok(tight.severeDropUpper95 > SEVERE_CAP, `${tight.severeDropUpper95}`);
  assert.equal(tight.severePass, false);
  // At the 258 commits a rolling-origin pool reaches, three severe commits pass and four do not.
  assert.equal(armStatistics({ ...gaining(258), severe: share(258, 3) }).severePass, true);
  assert.equal(armStatistics({ ...gaining(258), severe: share(258, 4) }).severePass, false);
});

test('RV10 the upper bound is the 95th percentile and the lower the 2.5th', () => {
  const sorted = Float64Array.from({ length: 1000 }, (_, i) => i);
  assert.equal(lowerBound(sorted), 25);
  assert.equal(upperBound(sorted), 950);
});

/** Whole commits with two views each, oldest first, in five contiguous folds of the training window. */
function foldedHistory(commits = 50) {
  const trainCommits = Math.floor(commits * 0.7);
  const examples = [];
  for (let c = 0; c < commits; c += 1) {
    const train = c < trainCommits;
    for (const view of ['subject', 'body']) {
      examples.push({
        sha: `c${c}`,
        view,
        chronoIdx: c,
        fold: train ? 'train' : 'holdout',
        oofFold: train ? Math.min(4, Math.floor((c * 5) / trainCommits)) : null,
      });
    }
  }
  return examples;
}

test('RV10 a rolling-origin fit sees only commits before the fold it is judged on', () => {
  const splits = rollingOriginSplits(foldedHistory());
  assert.deepEqual(splits.map((s) => s.fold), [1, 2, 3, 4], 'fold 0 is never judged: nothing precedes it');
  const seen = new Set();
  for (const split of splits) {
    assert.ok(split.fit.length > 0 && split.evaluate.length > 0);
    assert.ok(split.fit.every((ex) => ex.oofFold < split.fold && ex.fold === 'train'));
    assert.ok(split.evaluate.every((ex) => ex.oofFold === split.fold));
    const lastFit = Math.max(...split.fit.map((ex) => ex.chronoIdx));
    const firstEvaluated = Math.min(...split.evaluate.map((ex) => ex.chronoIdx));
    assert.ok(lastFit < firstEvaluated, 'every fit commit is older than every judged commit');
    const fitShas = new Set(split.fit.map((ex) => ex.sha));
    assert.ok(split.evaluate.every((ex) => !fitShas.has(ex.sha)), 'a commit is never fit and judged by the same model');
    for (const ex of split.evaluate) seen.add(ex.sha);
    const views = new Map();
    for (const ex of split.evaluate) views.set(ex.sha, (views.get(ex.sha) ?? 0) + 1);
    assert.ok([...views.values()].every((count) => count === 2), 'a commit keeps all its views together');
  }
  assert.equal(seen.size, 28, 'folds 1-4 are 28 of the 35 training commits');
});

test('RV10 a rolling-origin split derives its folds from chronology when none are recorded', () => {
  const unlabeled = foldedHistory().map(({ oofFold, ...ex }) => ex);
  const splits = rollingOriginSplits(unlabeled.reverse());
  assert.deepEqual(splits.map((s) => s.fold), [1, 2, 3, 4]);
  assert.ok(splits.every((s) => Math.max(...s.fit.map((ex) => ex.chronoIdx)) < Math.min(...s.evaluate.map((ex) => ex.chronoIdx))));
});

/** A calibration series whose label pattern changes at fold `from`, so a fit that reads ahead differs. */
function calibrationHistory({ flipFrom = null } = {}) {
  const examples = [];
  const total = 60;
  const trainCommits = 42;
  for (let c = 0; c < total; c += 1) {
    const train = c < trainCommits;
    const oofFold = train ? Math.min(4, Math.floor((c * 5) / trainCommits)) : null;
    const flipped = flipFrom !== null && oofFold !== null && oofFold >= flipFrom;
    const goldRank = flipped ? 5 : 1;
    examples.push({
      sha: `c${c}`,
      chronoIdx: c,
      fold: train ? 'train' : 'holdout',
      oofFold,
      positives: ['src/gold.mjs'],
      channelQpp: { bm25f: { phi: 1 } },
      candidates: [
        { path: 'src/gold.mjs', label: 1, baseScore: 3, channels: { bm25f: { rank: goldRank, score: 10 / goldRank } } },
        { path: 'src/other.mjs', label: 0, baseScore: 1, channels: { bm25f: { rank: goldRank === 1 ? 2 : 1, score: 4 } } },
      ],
    });
  }
  return examples;
}

test('RV10 the calibration judged on fold f is the fit on the folds before it: a later fold cannot reach it', () => {
  const collect = (examples) => {
    const rolling = [];
    fitChannelCalibration(examples, { channels: ['bm25f'], rolling });
    return rolling;
  };
  const plain = collect(calibrationHistory());
  const poisoned = collect(calibrationHistory({ flipFrom: 2 }));
  assert.equal(plain.length, 4);
  // Folds 2-4 flip their labels; the fits judged on fold 1 and fold 2 only ever read folds 0 and 0-1.
  assert.deepEqual(poisoned[0].calibration.curves, plain[0].calibration.curves);
  assert.deepEqual(poisoned[1].calibration.curves, plain[1].calibration.curves);
  assert.notDeepEqual(poisoned[2].calibration.curves, plain[2].calibration.curves, 'the canary does change a fit that reads fold 2');
  for (const fit of plain) assert.ok(fit.examples.length > 0 && fit.examples.every((ex) => ex.fold === 'train'));
});

test('RV10 learned state and every adoption decision are byte-identical across two fits of the same history', () => {
  const history = makeHeadroomNoise(77, 200);
  for (const mode of ['v4', 'v5']) {
    const run = () => {
      const learned = fitModeLearning(history, { mode });
      return JSON.stringify([learned.calibration, learned.calAdoption, learned.ranker, learned.summary, learned.familyTune]);
    };
    assert.equal(run(), run());
  }
});
