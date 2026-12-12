import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  GAM_FEATURES,
  GAM_FUNCTION_SHARE,
  buildFeatureVector,
  computeDeltaMax,
  fitMonotoneGam,
  poolStatsForCandidates,
  scoreGamCandidate,
  scoreResLambdaCandidate,
} from '../src/index/ranker.mjs';

/** Training in which commit-walk evidence perfectly separates gold, though gold ranks below the distractors. */
function makeWalkProxyExamples(count) {
  return Array.from({ length: count }, (_, i) => {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const candidates = Array.from({ length: 6 }, (_, c) => ({
      path: `src/m${c}.mjs`,
      label: c === 0 ? 1 : 0,
      inStage1: true,
      inV3Pool: true,
      baseScore: 5 - c * 0.05,
      v3Score: 5 - c * 0.05,
      channels: c === 0 ? { commit_walk: { rank: 1, score: 3 } } : {},
      features: {},
    }));
    return {
      sha: `walk-${i}`,
      fold,
      oofFold: fold === 'train' ? i % 5 : null,
      positives: ['src/m0.mjs'],
      stage1Order: candidates.map((c) => c.path),
      v3Order: candidates.map((c) => c.path),
      candidates,
    };
  });
}

const featuresOf = (hyperWalk2Hop) => ({
  baseMarginToTop1: 0,
  familyConsensus: 1,
  bm25fVsHistBalance: 0,
  codeLsaScore: 0,
  hyperWalk2Hop,
  grammarConf: 0,
  keyConceptCoverage: 0,
  kindPrior: 1,
  churnNormalizedRecency: 0,
  historicalPrecisionPrior: 0.5,
  tier1Anchor: 0,
  symbolDirectHit: 0,
});

test('RV40 a feature that separated training perfectly cannot sink a candidate it is absent for', () => {
  const model = fitMonotoneGam(makeWalkProxyExamples(100));
  const walk = model.tables.hyperWalk2Hop;
  assert.ok(walk[0] < 0 && walk[walk.length - 1] > 0, 'training should have learned the walk bin as a proxy');

  const pool = Array.from({ length: 6 }, (_, c) => ({ baseScore: 5 - c * 0.05 }));
  const deltaMax = computeDeltaMax(pool.map((c) => c.baseScore));
  const lead = 1.5 * deltaMax;
  const gold = scoreResLambdaCandidate(5 + lead, featuresOf(0), model, { deltaMax });
  const distractor = scoreResLambdaCandidate(5, featuresOf(1), model, { deltaMax });

  assert.ok(gold.residualDelta >= -GAM_FUNCTION_SHARE * deltaMax - 1e-6);
  assert.ok(distractor.residualDelta <= GAM_FUNCTION_SHARE * deltaMax + 1e-6);
  assert.ok(gold.score > distractor.score, `gold ${gold.score} must stay above distractor ${distractor.score}`);
});

test('RV40 one shape function contributes at most its share of the pool bound, in both signs', () => {
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  tables.hyperWalk2Hop = new Array(8).fill(4);
  const high = scoreResLambdaCandidate(1, featuresOf(1), { tables }, { deltaMax: 0.8 });
  assert.equal(high.residualDelta, round(GAM_FUNCTION_SHARE * 0.8));
  const walk = high.contributions.find((c) => c.feature === 'hyperWalk2Hop');
  assert.equal(walk.value, 4);
  assert.equal(walk.applied, round(GAM_FUNCTION_SHARE * 0.8));

  tables.hyperWalk2Hop = new Array(8).fill(-4);
  const low = scoreResLambdaCandidate(1, featuresOf(1), { tables }, { deltaMax: 0.8 });
  assert.equal(low.residualDelta, -round(GAM_FUNCTION_SHARE * 0.8));
});

test('RV40 functions that agree can still spend the whole bound, and entries under the share are untouched', () => {
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  for (const name of ['hyperWalk2Hop', 'codeLsaScore', 'kindPrior', 'familyConsensus']) tables[name].fill(4);
  const full = scoreResLambdaCandidate(1, featuresOf(1), { tables }, { deltaMax: 0.8 });
  assert.equal(full.residualDelta, 0.8);

  tables.hyperWalk2Hop.fill(0.1);
  const small = scoreGamCandidate(featuresOf(1), { tables }, 0.8);
  assert.equal(small.contributions.find((c) => c.feature === 'hyperWalk2Hop').applied, 0.1);
});

test('RV40 an unbounded pool leaves a shape function as stored', () => {
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  tables.hyperWalk2Hop = new Array(8).fill(4);
  assert.equal(scoreGamCandidate(featuresOf(1), { tables }).score, 4);
});

test('RV40 training pools use the same per-function bound the server applies', () => {
  const examples = makeWalkProxyExamples(100);
  const model = fitMonotoneGam(examples);
  const train = examples.filter((ex) => ex.fold === 'train');
  let separated = 0;
  for (const ex of train) {
    const stats = poolStatsForCandidates(ex.candidates);
    const [gold, ...rest] = ex.candidates.map((c) => scoreResLambdaCandidate(
      c.baseScore,
      buildFeatureVector(c, stats, model.precisionPriors),
      model,
      { deltaMax: stats.deltaMax },
    ));
    if (gold.score > Math.max(...rest.map((r) => r.score))) separated += 1;
  }
  assert.ok(separated > train.length * 0.9, `the bounded fit should still lift gold, lifted ${separated}/${train.length}`);
});

function round(v) {
  return Math.round(v * 1e6) / 1e6;
}
