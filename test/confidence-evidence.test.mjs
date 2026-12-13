import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CONFIDENCE_GATE } from '../src/brief/conformal.mjs';
import { fitChannelCalibration } from '../src/index/calibrate.mjs';
import { causalPooledViews } from '../src/index/causal-pool.mjs';
import { assessConfidence, calibrationBound, calibrationTest } from '../src/index/confidence-evidence.mjs';
import { createRng } from '../src/measure/stats.mjs';
import { MODELS, simulateViews } from './confidence-sim.mjs';

const rows = (p, hits) => ({ p, y: p.map((_, i) => hits(i)), w: p.map(() => 1) });

test('a model whose outcomes follow its probabilities is not in the upper tail of its own resampling', () => {
  const p = Array.from({ length: 200 }, (_, i) => 0.3 + 0.5 * (i / 199));
  const calibrated = rows(p, (i) => (((i * 0.6180339887) % 1) < p[i] ? 1 : 0));
  const test1 = calibrationTest(calibrated, { bins: 5 });
  assert.ok(test1.pValue > 0.05, `p-value ${test1.pValue}`);
  assert.ok(test1.debiased < 0.01, `a fit this even has less binning noise than a random one, so it reads below zero: ${test1.debiased}`);
});

test('a model that claims 0.9 and delivers 0.5 is far in the upper tail, and the debiased ECE shows its size', () => {
  const claims = rows(Array.from({ length: 200 }, () => 0.9), (i) => i % 2);
  const t = calibrationTest(claims, { bins: 5 });
  assert.equal(t.pValue, 0.000999);
  assert.ok(t.debiased > 0.35 && t.debiased < 0.41, `debiased ${t.debiased}`);
});

test('binning noise is subtracted: the same outcomes read as a smaller debiased ECE than the plug-in ECE', () => {
  const p = Array.from({ length: 90 }, (_, i) => 0.05 + 0.9 * (i / 89));
  const t = calibrationTest(rows(p, (i) => (((i * 0.7548776662) % 1) < p[i] ? 1 : 0)), { bins: 10 });
  assert.ok(t.expected > 0.03, `expected null ECE ${t.expected}`);
  assert.equal(t.debiased, Math.round((t.ece - t.expected) * 1e6) / 1e6);
});

test('the test is deterministic: the same rows give the same bytes', () => {
  const input = rows(Array.from({ length: 120 }, (_, i) => 0.2 + 0.6 * (i / 119)), (i) => i % 3 === 0);
  assert.equal(JSON.stringify(calibrationTest(input, { bins: 4 })), JSON.stringify(calibrationTest(input, { bins: 4 })));
});

test('fewer pooled commits than the gate needs is insufficient whatever the statistics say', () => {
  const rng = createRng(3);
  const few = assessConfidence(simulateViews(rng, CONFIDENCE_GATE.minCommits - 1, MODELS.calibrated));
  assert.deepEqual([few.pass, few.reasons], [false, ['insufficient-commits']]);
  assert.equal(few.stats.top1, undefined);
  assert.ok(few.conformal.tau > 0, 'the threshold is still fitted, so a receipt can show it');
  const enough = assessConfidence(simulateViews(createRng(3), CONFIDENCE_GATE.minCommits, MODELS.calibrated));
  assert.ok(enough.stats.top1 && enough.stats.candidates && enough.stats.coverage);
  assert.equal(assessConfidence([]).pass, false);
});

test('a miscalibrated model names the statistic that failed, and a pooled commit is counted once across its views', () => {
  const views = simulateViews(createRng(5), 258, MODELS.tooLow);
  const verdict = assessConfidence(views);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.includes('candidate-ece'), verdict.reasons.join(','));
  const twice = views.flatMap((view) => [view, { ...view }]);
  assert.equal(assessConfidence(twice).stats.commits, 258);
  assert.equal(assessConfidence(twice).stats.top1.ece, verdict.stats.top1.ece);
});

function pooledExamples(count, seed) {
  const rng = createRng(seed);
  return Array.from({ length: count }, (_, i) => {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const goldIdx = rng() < 0.6 ? 0 : 1 + Math.floor(rng() * 4);
    return {
      sha: `s-${i}`,
      chronoIdx: i,
      fold,
      oofFold: fold === 'train' ? Math.min(4, Math.floor((i * 5) / Math.floor(count * 0.7))) : null,
      positives: [`src/f-${goldIdx}.mjs`],
      channelQpp: { bm25f: { phi: 0.8 } },
      candidates: Array.from({ length: 10 }, (_, c) => ({
        path: `src/f-${c}.mjs`,
        label: c === goldIdx ? 1 : 0,
        baseScore: 12 - c * 0.5 + rng(),
        channels: { bm25f: { rank: c + 1, score: 10 - c } },
      })),
    };
  });
}

function pool(examples) {
  const rolling = [];
  const folds = [];
  const calibration = fitChannelCalibration(examples, { channels: ['bm25f'], rolling, causal: folds });
  return causalPooledViews({ folds, rolling, holdout: examples.filter((ex) => ex.fold === 'holdout'), calibration });
}

test('every pooled prediction ignores every later commit: flipping the labels from the fourth fold on leaves the earlier folds alone', () => {
  const examples = pooledExamples(400, 41);
  const trainCount = 280;
  const cut = Math.floor(trainCount * 0.6);
  const altered = examples.map((ex, i) => (i < cut ? ex : {
    ...ex,
    positives: ['src/f-9.mjs'],
    candidates: ex.candidates.map((cand) => ({ ...cand, label: cand.path === 'src/f-9.mjs' ? 1 : 0 })),
  }));
  const before = pool(examples);
  const after = pool(altered);
  const shas = new Set(examples.slice(0, cut).map((ex) => ex.sha));
  const early = (views) => JSON.stringify(views.filter((view) => shas.has(view.sha)).map(({ sha, candidates }) => [sha, candidates.map((c) => c.prob)]));
  assert.ok(before.filter((view) => shas.has(view.sha)).length > 100);
  assert.equal(early(before), early(after));
  assert.notEqual(JSON.stringify(before.at(-1)), JSON.stringify(after.at(-1)), 'the holdout does move with the training labels');
});

test('the pool holds the folds after the first and the holdout, each commit once, in order', () => {
  const examples = pooledExamples(400, 41);
  const views = pool(examples);
  const shas = views.map((view) => view.sha);
  assert.equal(new Set(shas).size, shas.length);
  assert.deepEqual(shas, [...shas].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))));
  // 280 training commits in five folds of 56: folds 1-4 and the 120 holdout commits.
  assert.equal(shas.length, 224 + 120);
  assert.equal(shas.includes('s-0'), false);
});

test('the candidate bound is a bound on size: a small real miscalibration over many rows passes, a larger one does not', () => {
  const commitsOf = (n, chance) => {
    const rng = createRng(9);
    const out = { p: [], y: [], w: [], commit: [] };
    for (let c = 0; c < n; c += 1) {
      for (let i = 0; i < 200; i += 1) {
        const p = 0.02 + 0.5 * rng() ** 2;
        out.p.push(p);
        out.y.push(rng() < chance(p) ? 1 : 0);
        out.w.push(1);
        out.commit.push(c);
      }
    }
    return out;
  };
  // 50,000 rows: an exact-calibration test refuses a 0.006 shift, the bound passes it.
  const small = calibrationBound(commitsOf(250, (p) => p + 0.006), { bins: 10, commits: 250 });
  assert.ok(small.upper < CONFIDENCE_GATE.candidateTolerance, `upper ${small.upper}`);
  assert.ok(small.debiased > 0.003 && small.debiased < 0.009, `debiased ${small.debiased}`);
  const large = calibrationBound(commitsOf(250, (p) => p + 0.04), { bins: 10, commits: 250 });
  assert.ok(large.upper > CONFIDENCE_GATE.candidateTolerance, `upper ${large.upper}`);
  assert.equal(JSON.stringify(small), JSON.stringify(calibrationBound(commitsOf(250, (p) => p + 0.006), { bins: 10, commits: 250 })));
});

test('resampling whole commits widens the bound when labels move together within a commit', () => {
  const build = (shock) => {
    const rng = createRng(13);
    const out = { p: [], y: [], w: [], commit: [] };
    for (let c = 0; c < 210; c += 1) {
      const common = shock * (rng() - 0.5) * 3.4;
      for (let i = 0; i < 40; i += 1) {
        const p = 0.05 + 0.4 * rng();
        const chance = 1 / (1 + Math.exp(-(Math.log(p / (1 - p)) + common)));
        out.p.push(p);
        out.y.push(rng() < chance ? 1 : 0);
        out.w.push(1);
        out.commit.push(c);
      }
    }
    return out;
  };
  const independent = calibrationBound(build(0), { bins: 10, commits: 210 });
  const together = calibrationBound(build(1), { bins: 10, commits: 210 });
  assert.ok(together.upper - together.debiased > 2 * (independent.upper - independent.debiased), `${JSON.stringify([independent, together])}`);
});
