import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import { RANKER_ADOPTION_KEY, RANKER_V5_ADOPTION_KEY, fitChannelCalibration } from '../src/index/calibrate.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import {
  DEFAULT_FAMILY_WEIGHTS,
  DEFAULT_RESIDUAL_L2,
  DEFAULT_RESIDUAL_LR,
  DEFAULT_RESIDUAL_ROUNDS,
  GAM_FEATURES,
  SHIPPED_GAM_PRIOR,
  SHRINKAGE_ETA,
  computeDeltaMax,
  computeHistoricalPrecisionPriors,
  evaluateGamAdoption,
  fitAndPersistLearning,
  fitMonotoneGam,
  readRankerState,
  scoreGamCandidate,
  scoreResLambdaCandidate,
  tuneFamilyWeights,
} from '../src/index/ranker.mjs';
import { fusePhaseChannels } from '../src/index/phase-fusion.mjs';
import {
  FAMILY_WEIGHTS_V5_KEY, FILE_RECENCY_KEY, pairedBootstrapLower95, readRankerSupportBatch,
} from '../src/index/ranker-guard.mjs';
import { reindex } from '../src/index/store.mjs';
import { LEARNING_STATE_DDL, writeLearningState } from '../src/index/training.mjs';
import { createRng } from '../src/measure/stats.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

function makeStructuredExamples(count) {
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const oofFold = fold === 'train' ? Math.floor((i * 5) / Math.floor(count * 0.7)) : null;
    const candidates = [];
    // Deliberately put a topic-magnet distractor at baseScore top-1, and true gold at rank 3
    // with strong keyConceptCoverage, grammarConf, recency, and bm25f/commit_walk/code_lsa signals.
    for (let c = 0; c < 10; c += 1) {
      const isGold = c === 2;
      const isMagnet = c === 0;
      candidates.push({
        path: isMagnet ? 'src/magnet.mjs' : `src/mod-${c}.mjs`,
        label: isGold ? 1 : 0,
        inStage1: true,
        inV3Pool: true,
        v3Rank: c + 1,
        baseScore: 10 - c * 0.3,
        v3Score: 10 - c * 0.3,
        channels: {
          bm25f: { rank: isGold ? 1 : (isMagnet ? 3 : c + 2), score: isGold ? 9 : 2 },
          commit_walk: { rank: isGold ? 1 : c + 2, score: isGold ? 5 : 1 },
          code_lsa: { rank: isGold ? 1 : c + 2, score: isGold ? 0.9 : 0.1 },
          entity: isGold ? { rank: 1, score: 1 } : undefined,
        },
        features: {
          kindPrior: 1.0,
          grammarConf: isGold ? 0.85 : 0.0,
          recency: isGold ? 0.9 : 0.1,
          commitCount: isMagnet ? 200 : 5,
          keyConceptCoverage: isGold ? 0.95 : 0.1,
          tier1Anchor: isGold ? 1 : 0,
          symbolDirectHit: isGold ? 1 : 0,
        },
      });
    }
    examples.push({
      sha: `s-${i}`,
      fold,
      oofFold,
      positives: ['src/mod-2.mjs'],
      stage1Order: ['src/magnet.mjs', 'src/mod-1.mjs', 'src/mod-2.mjs', 'src/mod-3.mjs'],
      v3Order: ['src/magnet.mjs', 'src/mod-1.mjs', 'src/mod-2.mjs', 'src/mod-3.mjs'],
      candidates,
    });
  }
  return examples;
}

function makeShuffledNoiseExamples(count) {
  let rng = 0x1234567;
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const goldIdx = Math.floor(rand() * 8);
    // In v3Order, gold is at rank 1 on holdout, while features are uncorrelated noise
    const v3Order = [`src/mod-${goldIdx}.mjs`];
    for (let c = 0; c < 8; c += 1) {
      if (c !== goldIdx) v3Order.push(`src/mod-${c}.mjs`);
    }
    const candidates = Array.from({ length: 8 }, (_, c) => ({
      path: `src/mod-${c}.mjs`,
      label: c === goldIdx ? 1 : 0,
      inStage1: true,
      inV3Pool: true,
      v3Rank: c === goldIdx ? 1 : c + 2,
      baseScore: c === goldIdx ? 5 : 1,
      v3Score: c === goldIdx ? 5 : 1,
      channels: {
        bm25f: { rank: Math.floor(rand() * 8) + 1, score: rand() },
      },
      features: {
        kindPrior: rand(),
        grammarConf: rand(),
        recency: rand(),
        commitCount: Math.floor(rand() * 50),
        keyConceptCoverage: rand(),
      },
    }));
    examples.push({
      sha: `noise-${i}`,
      fold,
      positives: [`src/mod-${goldIdx}.mjs`],
      stage1Order: v3Order,
      v3Order,
      candidates,
    });
  }
  return examples;
}

test('ResLambdaGAM round-0 / eta=0 preserves S_base to 1e-6 and deltaMax scales with stdTop10', () => {
  for (const def of GAM_FEATURES) {
    assert.ok(def.bins <= 8);
    assert.ok(SHIPPED_GAM_PRIOR[def.name].every((v) => v === 0));
  }
  const examples = makeStructuredExamples(40);
  const round0 = fitMonotoneGam(examples, null, { rounds: 0 });
  const round120 = fitMonotoneGam(examples, null);
  const pool = examples[0].candidates;
  const dm = computeDeltaMax(pool.map((c) => c.baseScore));
  assert.ok(dm > 0);
  for (const c of pool) {
    const fv = {
      baseMarginToTop1: 0,
      familyConsensus: 3,
      bm25fVsHistBalance: 0.2,
      codeLsaScore: c.channels.code_lsa.score,
      hyperWalk2Hop: 0.5,
      grammarConf: c.features.grammarConf,
      keyConceptCoverage: c.features.keyConceptCoverage,
      kindPrior: c.features.kindPrior,
      churnNormalizedRecency: 0.5,
      historicalPrecisionPrior: 0.5,
      tier1Anchor: c.features.tier1Anchor,
      symbolDirectHit: c.features.symbolDirectHit,
    };
    const r0 = scoreResLambdaCandidate(c.baseScore, fv, round0, { deltaMax: dm, eta: 1 });
    assert.ok(Math.abs(r0.score - c.baseScore) <= 1e-6);
    const e0 = scoreResLambdaCandidate(c.baseScore, fv, round120, { deltaMax: dm, eta: 0 });
    assert.ok(Math.abs(e0.score - c.baseScore) <= 1e-6);
  }
});

test('fitMonotoneGam preserves monotone lookup tables, lifts MRR >= +0.15 on topic-magnet trap, and fits 300 commits <= 1.2 s', () => {
  const examples = makeStructuredExamples(300);
  const t0 = performance.now();
  const gam = fitMonotoneGam(examples);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs <= 1200, `expected 300-commit ResLambdaGAM refit <= 1200ms, got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(gam.rounds, DEFAULT_RESIDUAL_ROUNDS);
  assert.equal(gam.learningRate, DEFAULT_RESIDUAL_LR);
  assert.equal(gam.l2, DEFAULT_RESIDUAL_L2);

  // Verify historical precision prior damps the topic-magnet at stage1Order[0]
  const priors = computeHistoricalPrecisionPriors(examples.filter((e) => e.fold === 'train'));
  assert.ok(priors['src/magnet.mjs'] < 0.05);

  // Verify monotone non-decreasing invariant on monotone:+1 features
  for (const def of GAM_FEATURES) {
    const tbl = gam.tables[def.name];
    assert.equal(tbl.length, def.bins);
    if (def.monotone === 1) {
      for (let i = 1; i < tbl.length; i += 1) {
        assert.ok(tbl[i] >= tbl[i - 1], `monotone +1 violated on ${def.name} at ${i}`);
      }
    }
  }

  const adoption = evaluateGamAdoption(examples, gam);
  assert.equal(adoption.adopted, 1);
  assert.ok(adoption.deltaMrrMean >= 0.15, `expected MRR lift >= +0.15, got ${adoption.deltaMrrMean}`);
  assert.ok(adoption.deltaMrrLower95 > 0);
  assert.equal(adoption.regressionRate, 0);

  const scored = scoreGamCandidate({
    baseMarginToTop1: -0.2,
    familyConsensus: 3,
    bm25fVsHistBalance: 0.1,
    codeLsaScore: 0.9,
    hyperWalk2Hop: 0.8,
    grammarConf: 0.85,
    keyConceptCoverage: 0.95,
    kindPrior: 1.0,
    churnNormalizedRecency: 0.8,
    historicalPrecisionPrior: 0.9,
    tier1Anchor: 1,
    symbolDirectHit: 1,
  }, gam);
  assert.equal(scored.contributions.length, GAM_FEATURES.length);
});

test('shuffled-noise history refuses adoption without disabling deterministic v4 channels', async () => {
  const noise = makeShuffledNoiseExamples(80);
  const cal = fitChannelCalibration(noise, { channels: ['bm25f'] });
  const gam = fitMonotoneGam(noise, cal);
  const adoption = evaluateGamAdoption(noise, gam, cal);
  assert.equal(adoption.adopted, 0);

  const root = await tempDir('index-ranker-noise-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'auth.mjs'), 'export function verifySession(tok) { return Boolean(tok); }\n');
  await writeFile(join(root, 'src', 'cache.mjs'), 'export function evictCache(key) { return key; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, RANKER_ADOPTION_KEY, adoption);
  } finally {
    db.close();
  }

  const loaded = await readRankerState(root);
  assert.equal(loaded.adopted, false);

  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, cochange: true });
  const v4Res = await rankMapV2(root, graph, 'verifySession', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
  });
  const deterministicOnlyRes = await rankMapV2(root, graph, 'verifySession', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
    v4Levers: ['two-stage', 'selective-expansion', 'translation', 'commit-walk', 'change-grammar', 'query-terms', 'doc-expansion', 'diversify', 'family-pooling'],
  });
  assert.equal(JSON.stringify(v4Res), JSON.stringify(deterministicOnlyRes));
  assert.equal(v4Res.evidence[0].gamContribs, undefined);
  assert.equal(v4Res.evidence[0].natsExplain, undefined);
});

test('fitAndPersistLearning persists and reuses models in SQLite and rankMapV2 emits ResLambdaGAM explain fields', async () => {
  const root = await tempDir('index-ranker-live-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'alpha.mjs'), 'export function alphaFlow(x) { return x + 1; }\n');
  await writeFile(join(root, 'src', 'beta.mjs'), 'export function betaFlow(x) { return x + 2; }\n');
  await ensureGit(root);
  for (let i = 0; i < 10; i += 1) {
    await writeFile(join(root, 'src', 'alpha.mjs'), `export function alphaFlow(x) { return x + ${i + 2}; }\n`);
    await git(['commit', '-am', `fix alphaFlow step ${i}`], { cwd: root });
  }
  const idxRes = await reindex(root, { fielded: true });
  assert.ok(idxRes.learning !== undefined);

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    const reused = fitAndPersistLearning(db, {
      root,
      commitRecords: Array.from({ length: 10 }, (_, i) => ({
        sha: `dummy-${i}`,
        paths: ['src/alpha.mjs'],
        subject: `fix alphaFlow ${i}`,
      })),
    });
    assert.equal(reused.reused, false);
  } finally {
    db.close();
  }

  const examples = makeStructuredExamples(40);
  const gam = fitMonotoneGam(examples);
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, cochange: true });
  const explained = await rankMapV2(root, graph, 'alphaFlow', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
    v4Levers: ['two-stage', 'phase-fusion', 'res-lambda-gam', 'query-terms', 'doc-expansion'],
    ranker: { model: gam, adopted: true, adoption: { eta: 0.75 } },
  });
  const ev = explained.evidence[0];
  assert.equal(ev.gamContribs.length, GAM_FEATURES.length);
  assert.equal(typeof ev.baseScore, 'number');
  assert.equal(typeof ev.residualDelta, 'number');
  assert.equal(ev.eta, 0.75);
});

test('X09 shrinkage guard selects eta = 0.5 when eta = 1.0 exceeds 1.5% severe drops and keeps eta = 0 on noise', () => {
  assert.deepEqual(SHRINKAGE_ETA, [0.0, 0.125, 0.25, 0.5, 0.75, 1.0]);
  // Construct a synthetic fitted model that rewards codeLsaScore bin 7 by +0.9 and leaves others at 0
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  tables.codeLsaScore[7] = 0.9;
  const model = { version: 2, tables, precisionPriors: {} };

  const holdout = [];
  for (let i = 0; i < 100; i += 1) {
    const isDropCase = i >= 97; // 3% of holdout queries drop at eta=1.0 & 0.75, safe at eta=0.5
    const goldScore = isDropCase ? 9.40 : 9.0;
    const distScore = isDropCase ? 9.0 : 9.25;
    const candidates = [
      {
        path: 'src/gold.mjs',
        label: 1,
        inStage1: true,
        baseScore: goldScore,
        channels: { code_lsa: { rank: isDropCase ? 5 : 1, score: isDropCase ? 0.0 : 0.99 } },
        features: {},
      },
      {
        path: 'src/dist.mjs',
        label: 0,
        inStage1: true,
        baseScore: distScore,
        channels: { code_lsa: { rank: isDropCase ? 1 : 5, score: isDropCase ? 0.99 : 0.0 } },
        features: {},
      },
      { path: 'src/pad1.mjs', label: 0, inStage1: true, baseScore: 7.0, channels: {}, features: {} },
    ];
    holdout.push({
      sha: `shrink-${i}`,
      fold: 'holdout',
      positives: ['src/gold.mjs'],
      stage1Order: isDropCase ? ['src/gold.mjs', 'src/dist.mjs', 'src/pad1.mjs'] : ['src/dist.mjs', 'src/gold.mjs', 'src/pad1.mjs'],
      v3Order: isDropCase ? ['src/gold.mjs', 'src/dist.mjs', 'src/pad1.mjs'] : ['src/dist.mjs', 'src/gold.mjs', 'src/pad1.mjs'],
      candidates,
    });
  }

  const adoption = evaluateGamAdoption(holdout, model);
  assert.equal(adoption.adopted, 1);
  assert.equal(adoption.eta, 0.5);
  assert.ok(adoption.severeDropRate <= 0.015);
  assert.ok(adoption.deltaMrrLower95 > 0);

  // On shuffled noise, both eta and family weights fall back cleanly
  const noise = makeShuffledNoiseExamples(80);
  const noiseAdoption = evaluateGamAdoption(noise, fitMonotoneGam(noise));
  assert.equal(noiseAdoption.adopted, 0);
  assert.equal(noiseAdoption.eta, 0);
  const noiseFam = tuneFamilyWeights(noise);
  assert.equal(noiseFam.adopted, 0);
  assert.deepEqual(noiseFam.familyWeights, DEFAULT_FAMILY_WEIGHTS);
});

test('X09 simplex family weight tuner boosts rich-history family without severe drops', () => {
  const examples = [];
  for (let i = 0; i < 60; i += 1) {
    const fold = i < 40 ? 'train' : 'holdout';
    const candidates = [
      {
        path: 'src/lex-trap.mjs',
        label: 0,
        inStage1: true,
        baseScore: 5.05,
        channels: { bm25f: { rank: 1, score: 9 }, commit_walk: { rank: 8, score: 0 } },
      },
      {
        path: 'src/hist-gold.mjs',
        label: 1,
        inStage1: true,
        baseScore: 5.0,
        channels: { bm25f: { rank: 5, score: 1 }, commit_walk: { rank: 1, score: 9 } },
      },
      {
        path: 'src/other.mjs',
        label: 0,
        inStage1: true,
        baseScore: 3.0,
        channels: { bm25f: { rank: 3, score: 2 } },
      },
    ];
    examples.push({
      sha: `fam-${i}`,
      fold,
      positives: ['src/hist-gold.mjs'],
      stage1Order: ['src/lex-trap.mjs', 'src/hist-gold.mjs', 'src/other.mjs'],
      v3Order: ['src/lex-trap.mjs', 'src/hist-gold.mjs', 'src/other.mjs'],
      candidates,
    });
  }
  const tuned = tuneFamilyWeights(examples);
  assert.equal(tuned.adopted, 1);
  assert.ok(tuned.alphaMix > 0);
  assert.ok(tuned.familyWeights.F_hist > tuned.familyWeights.F_lex);
});


test('historical precision uses only earlier commits and weights both views once', () => {
  const example = (sha, oofFold, relevant) => ({
    sha, oofFold, stage1Order: ['a.mjs'], positives: relevant ? ['a.mjs'] : [],
  });
  const first = example('older', 0, true);
  const current = example('current', 1, false);
  const future = example('future', 2, false);
  assert.deepEqual(computeHistoricalPrecisionPriors([first, first, current, future], {
    beforeOofFold: 1,
  }), { 'a.mjs': 0.6 });
  assert.deepEqual(computeHistoricalPrecisionPriors([first, current, future], {
    beforeOofFold: 0,
  }), {});
});

test('Q04: evaluateGamAdoption rejects a no-gain GAM because the baseline is the served order, not a second comparison', () => {
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  tables.codeLsaScore[7] = 0.05;
  const model = { version: 2, tables, precisionPriors: {} };
  const holdout = [];
  for (let i = 0; i < 90; i += 1) {
    // the tier-1 distractor is served first although gold scores higher; the GAM residual is inert
    holdout.push({
      sha: `mismatch-${i}`,
      fold: 'holdout',
      positives: ['src/gold.mjs'],
      stage1Order: ['src/dist.mjs', 'src/gold.mjs', 'src/pad.mjs'],
      v3Order: ['src/dist.mjs', 'src/gold.mjs', 'src/pad.mjs'],
      candidates: [
        { path: 'src/gold.mjs', label: 1, inStage1: true, inV3Pool: true, baseScore: 9.0, channels: {}, features: {} },
        { path: 'src/dist.mjs', label: 0, inStage1: true, inV3Pool: true, baseScore: 8.5, channels: {}, features: { tier1Anchor: 1 } },
        { path: 'src/pad.mjs', label: 0, inStage1: true, inV3Pool: true, baseScore: 7.0, channels: {}, features: {} },
      ],
    });
  }
  const res = evaluateGamAdoption(holdout, model);
  assert.equal(res.adopted, 0);
  assert.equal(res.eta, 0);
  assert.equal(res.gainTail, 0.025 / ((SHRINKAGE_ETA.length - 1) * 2));
});

test('RV09: eta = 0 reproduces stage1Order for tier-1 anchors and the guard compares each endpoint once', () => {
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  const model = { version: 2, tables, precisionPriors: {} };
  const holdout = [];
  for (let i = 0; i < 20; i += 1) {
    holdout.push({
      sha: `tier-${i}`,
      fold: 'holdout',
      positives: ['src/gold.mjs'],
      stage1Order: ['src/anchor.mjs', 'src/gold.mjs'],
      v3Order: ['src/anchor.mjs', 'src/gold.mjs'],
      candidates: [
        { path: 'src/gold.mjs', label: 1, inStage1: true, inV3Pool: true, baseScore: 9.0, channels: {}, features: {} },
        { path: 'src/anchor.mjs', label: 0, inStage1: true, inV3Pool: true, baseScore: 2.0, channels: {}, features: { tier1Anchor: 1 } },
      ],
    });
  }
  const res = evaluateGamAdoption(holdout, model, null, { eta: 0 });
  const [entry] = res.etaGridResults;
  assert.equal(entry.eta, 0);
  assert.equal(entry.deltaMrrMean, 0);
  assert.equal(entry.deltaR10Mean, 0);
  assert.equal(entry.meanGamMrr, res.meanV3Mrr);
  assert.deepEqual(Object.keys(entry).filter((k) => /zero/i.test(k)), []);
});

test('RV07 pairedBootstrapLower95 false-adoption rate on pure noise is flat across n, powers of two included', () => {
  const sizes = [31, 32, 33, 63, 64, 65, 90, 127, 128, 129];
  const series = 120;
  const rates = sizes.map((n) => {
    let positive = 0;
    for (let s = 0; s < series; s += 1) {
      const rng = createRng(0x9e3779b1 + s * 7919 + n);
      const deltas = Array.from({ length: n }, () => rng() - 0.5);
      if (pairedBootstrapLower95(deltas, 400) > 0) positive += 1;
    }
    return positive / series;
  });
  // Nominal one-sided tail is 2.5%; with 120 series Monte Carlo error allows well under 10%,
  // while the old power-of-two collapse sat near 50%.
  for (const [i, rate] of rates.entries()) {
    assert.ok(rate <= 0.1, `n=${sizes[i]} false-adoption rate ${rate}`);
  }
  assert.ok(Math.max(...rates) - Math.min(...rates) <= 0.08, `rate spread across n: ${rates.join(',')}`);
});

test('RV07 pairedBootstrapLower95 at n=64 is not the sample mean on a small positive-mean series', () => {
  const rng = createRng(0x1234abcd);
  const deltas = Array.from({ length: 64 }, () => rng() - 0.5 + 0.012);
  const sampleMean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  assert.ok(pairedBootstrapLower95(deltas) < sampleMean - 0.01);
});

test('RV08 fitMonotoneGam ignores injected positives stage-1 never retrieved and reports them as a recall ceiling', () => {
  const clean = makeStructuredExamples(120);
  const injected = clean.map((ex, i) => (i % 10 < 3
    ? {
      ...ex,
      candidates: [...ex.candidates, {
        path: 'src/unreached.mjs', label: 1, inStage1: false, inV3Pool: false, baseScore: 0, v3Score: 0, channels: {}, features: {},
      }],
    }
    : ex));
  const base = fitMonotoneGam(clean);
  const noisy = fitMonotoneGam(injected);
  assert.deepEqual(noisy.tables, base.tables);
  assert.deepEqual(base.reachability, { positives: 84, unreachablePositives: 0, recallCeiling: 1 });
  assert.equal(noisy.reachability.unreachablePositives, 27);
  assert.equal(noisy.reachability.positives, 111);
  assert.equal(noisy.reachability.recallCeiling, 0.7568);
});

/** Serving-shaped examples whose gold is independent of every channel: no weighting can help. */
function makeFamilyNoiseSeries(seed, count = 40) {
  const rng = createRng(seed);
  const paths = Array.from({ length: 8 }, (_, c) => `src/m${c}.mjs`);
  return Array.from({ length: count }, (_, i) => {
    const gold = paths[Math.floor(rng() * paths.length)];
    const lists = ['bm25f', 'commit_walk', 'code_lsa', 'directional'].map((id) => {
      const order = paths.map((path) => ({ path, key: rng() })).sort((a, b) => a.key - b.key)
        .slice(0, 3 + Math.floor(rng() * 5));
      return { id, weight: 1, items: order.map(({ path }, k) => ({ path, score: 10 - k + rng() })) };
    });
    return {
      sha: `fam-noise-${seed}-${i}`,
      fold: i < count / 2 ? 'train' : 'holdout',
      positives: [gold],
      lists,
      stage1Order: fusePhaseChannels(lists).ranked.map((row) => row.path),
      candidates: paths.map((path) => ({
        path,
        label: path === gold ? 1 : 0,
        channels: Object.fromEntries(lists.flatMap(({ id, items }) => {
          const k = items.findIndex((item) => item.path === path);
          return k < 0 ? [] : [[id, { rank: k + 1, score: items[k].score }]];
        })),
      })),
    };
  });
}

test('RV11 family weights chosen on pure noise are adopted at or below the guard nominal rate', () => {
  const series = 40;
  let adopted = 0;
  for (let seed = 1; seed <= series; seed += 1) {
    if (tuneFamilyWeights(makeFamilyNoiseSeries(seed)).adopted) adopted += 1;
  }
  assert.ok(adopted / series <= 0.05, `${adopted}/${series} noise series adopted family weights`);
});

test('RV11 a confirmed selection records the statistics that confirmed it', () => {
  const tuned = tuneFamilyWeights(Array.from({ length: 60 }, (_, i) => ({
    sha: `rv11-${i}`,
    fold: i < 30 ? 'train' : 'holdout',
    positives: ['src/hist-gold.mjs'],
    lists: [
      { id: 'bm25f', weight: 1, items: [{ path: 'src/lex-trap.mjs', score: 9 }, { path: 'src/other.mjs', score: 2 }, { path: 'src/hist-gold.mjs', score: 1 }] },
      { id: 'commit_walk', weight: 1, items: [{ path: 'src/hist-gold.mjs', score: 9 }, { path: 'src/lex-trap.mjs', score: 0.1 }] },
    ],
    candidates: [
      { path: 'src/lex-trap.mjs', label: 0, channels: { bm25f: { rank: 1, score: 9 }, commit_walk: { rank: 2, score: 0.1 } } },
      { path: 'src/hist-gold.mjs', label: 1, channels: { bm25f: { rank: 3, score: 1 }, commit_walk: { rank: 1, score: 9 } } },
      { path: 'src/other.mjs', label: 0, channels: { bm25f: { rank: 2, score: 2 } } },
    ],
  })));
  assert.equal(tuned.adopted, 1);
  assert.equal(tuned.reason, 'adopted');
  assert.ok(tuned.innerMeanMrr > 0);
  assert.ok(tuned.deltaMrrLower95 > 0 || tuned.deltaR10Lower95 > 0);
  assert.equal(tuned.holdoutCount, 30);
  assert.ok(tuned.severeDropRate <= 0.015);
});

async function learningStateRoot(prefix, entries) {
  const root = await tempDir(prefix);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'auth.mjs'), 'export function verifySession(tok) { return Boolean(tok); }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(LEARNING_STATE_DDL);
    for (const [key, value] of entries) writeLearningState(db, key, value);
  } finally {
    db.close();
  }
  return root;
}

test('RV11 family weights are served only with a recorded adoption', async () => {
  const weights = { F_lex: 0.8, F_hist: 1.6, F_sem: 0.8, F_graph: 0.8 };
  const base = [
    // An older build stored the weights inside the ranker adoption; they carry no recorded confirmation.
    [RANKER_V5_ADOPTION_KEY, { adopted: 1, eta: 0.5, familyWeights: weights }],
  ];
  const unconfirmed = await learningStateRoot('rv11-unconfirmed-', [
    ...base, [FAMILY_WEIGHTS_V5_KEY, { adopted: 0, familyWeights: DEFAULT_FAMILY_WEIGHTS, reason: 'no-significant-gain' }],
  ]);
  const legacy = await learningStateRoot('rv11-legacy-', base);
  const confirmed = await learningStateRoot('rv11-confirmed-', [
    ...base, [FAMILY_WEIGHTS_V5_KEY, { adopted: 1, familyWeights: weights, deltaMrrLower95: 0.04, reason: 'adopted' }],
  ]);
  assert.equal((await readRankerSupportBatch(unconfirmed, { needRanker: true, mode: 'v5' })).ranker.familyWeights, null);
  assert.equal((await readRankerSupportBatch(legacy, { needRanker: true, mode: 'v5' })).ranker.familyWeights, null);
  const served = (await readRankerSupportBatch(confirmed, { needRanker: true, mode: 'v5' })).ranker;
  assert.deepEqual(served.familyWeights, weights);
  assert.equal(served.familyAdoption.deltaMrrLower95, 0.04);
});

test('RV11 a v5 query with no adopted ranker parses no file recency, and an adopted one parses it once per head', async () => {
  const marker = '__rv11_recency_marker__';
  const recency = { 'src/auth.mjs': [0.5, 3], [marker]: [1, 1] };
  const entries = (adopted) => [
    ['training_meta', { head: 'head-1' }],
    [FILE_RECENCY_KEY, recency],
    [RANKER_V5_ADOPTION_KEY, { adopted, eta: 1 }],
    ['ranker_v5', { tables: {} }],
  ];
  const parses = async (fn) => {
    const parse = JSON.parse;
    let count = 0;
    JSON.parse = (text, ...rest) => {
      if (typeof text === 'string' && text.includes(marker)) count += 1;
      return parse(text, ...rest);
    };
    try {
      await fn();
    } finally {
      JSON.parse = parse;
    }
    return count;
  };

  const idle = await learningStateRoot('rv11-idle-', entries(0));
  let batch;
  assert.equal(await parses(async () => { batch = await readRankerSupportBatch(idle, { needRanker: true, mode: 'v5' }); }), 0);
  assert.equal(batch.ranker.adopted, false);
  assert.equal(batch.ranker.recencyMap.size, 0);

  const live = await learningStateRoot('rv11-live-', entries(1));
  assert.equal(await parses(async () => { batch = await readRankerSupportBatch(live, { needRanker: true, mode: 'v5' }); }), 1);
  assert.equal(batch.ranker.recencyMap.get('src/auth.mjs'), 0.5);
  assert.equal(await parses(async () => { batch = await readRankerSupportBatch(live, { needRanker: true, mode: 'v5' }); }), 0);
  assert.equal(batch.ranker.recencyMap.get('src/auth.mjs'), 0.5);
});
