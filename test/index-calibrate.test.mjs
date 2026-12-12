import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { evaluateCalibrationAdoption } from '../src/index/calibration-adoption.mjs';
import { CHANNEL_FAMILIES, extractTop1Features } from '../src/index/cord-calibrate.mjs';
import {
  ABSENT_RANK_BIN,
  CALIBRATION_ADOPTION_KEY,
  CALIBRATION_STATE_KEY,
  RANKER_ADOPTION_KEY,
  cordScaleProbabilities,
  expectedCalibrationError,
  fitChannelCalibration,
  fitMonotoneNonIncreasingPav,
  formatChannelNatsExplain,
  fuseCalibratedChannels,
  rankToBin,
  readCalibrationState,
  scoreExampleCandidates,
} from '../src/index/calibrate.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { fusePhaseChannels } from '../src/index/phase-fusion.mjs';
import { fuseQppChannels } from '../src/index/qpp.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { reindex } from '../src/index/store.mjs';
import { LEARNING_STATE_DDL, writeLearningState } from '../src/index/training.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

test('fitMonotoneNonIncreasingPav enforces monotone non-increasing probabilities with Laplace (1, 1)', () => {
  const pos = [5, 8, 2, 1, 0, 0, 0, 0, 0, 0, 1];
  const tot = [10, 10, 10, 10, 0, 10, 10, 10, 10, 10, 50];
  const curve = fitMonotoneNonIncreasingPav(pos, tot, 0.05);
  assert.equal(curve.length, ABSENT_RANK_BIN + 1);
  // Bins 0 and 1 (5/10 < 8/10) must pool together to (13 + 1)/(20 + 2) = 0.6364
  assert.equal(curve[0], curve[1]);
  assert.ok(curve[0] > 0.6 && curve[0] < 0.65);
  for (let i = 1; i < curve.length; i += 1) {
    assert.ok(curve[i] <= curve[i - 1], `non-increasing violated at ${i}: ${curve[i]} > ${curve[i - 1]}`);
  }
  assert.equal(rankToBin(null), ABSENT_RANK_BIN);
  assert.equal(rankToBin(1), 0);
  assert.equal(rankToBin(4), 3);
});

function makeSyntheticExamples(count, seed = 17) {
  let rng = seed;
  const nextRand = () => {
    rng = (rng * 1664525 + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const phiBm = 0.4 + nextRand() * 1.4;
    const phiStem = 0.3 + nextRand() * 1.1;
    const candidates = [];
    // Gold file at index 0: strongly ranks high in bm25f and commit_ir, weakly in noisy stem
    for (let c = 0; c < 12; c += 1) {
      const isGold = c === 0;
      const bmRank = isGold ? (nextRand() < 0.75 ? 1 : 2) : (c + 1);
      const cirRank = isGold ? (nextRand() < 0.6 ? 1 : 3) : ((c % 5) + 2);
      const stemRank = isGold ? null : (c <= 4 ? c : null);
      candidates.push({
        path: `src/f-${c}.mjs`,
        label: isGold ? 1 : 0,
        channels: {
          bm25f: { rank: bmRank, score: 1 / bmRank },
          commit_ir: { rank: cirRank, score: 1 / cirRank },
          ...(stemRank ? { stem: { rank: stemRank, score: 1 / stemRank } } : {}),
        },
      });
    }
    examples.push({
      sha: `s-${i}`,
      fold,
      channelQpp: {
        bm25f: { phi: phiBm },
        commit_ir: { phi: 0.7 },
        stem: { phi: phiStem },
      },
      candidates,
    });
  }
  return examples;
}

test('fitChannelCalibration achieves held-out ECE <= 0.030, top1Ece <= 0.040, and CORD preserves exact ranking order (TPCR === 0)', () => {
  const examples = makeSyntheticExamples(200);
  const model = fitChannelCalibration(examples, { channels: ['bm25f', 'commit_ir', 'stem'] });
  assert.equal(model.version, 2);
  assert.ok(model.metrics.holdoutEce <= 0.030, `expected holdoutEce <= 0.030, got ${model.metrics.holdoutEce}`);
  assert.ok(model.metrics.holdoutTop1Ece <= 0.040, `expected top1Ece <= 0.040, got ${model.metrics.holdoutTop1Ece}`);
  assert.equal(model.metrics.tpcr, 0);
  for (const ch of model.channels) {
    assert.ok([0.25, 0.5, 0.75, 1].includes(model.shrinkage[ch]));
  }

  const holdout = examples.filter((e) => e.fold === 'holdout');
  let qppMrr = 0;
  let calMrr = 0;
  let tpcrViolations = 0;
  for (const ex of holdout) {
    const lists = ['bm25f', 'commit_ir', 'stem'].map((id) => ({
      id,
      weight: id === 'bm25f' ? 2.35 : 0.7,
      items: ex.candidates
        .filter((c) => c.channels[id])
        .sort((a, b) => a.channels[id].rank - b.channels[id].rank)
        .map((c) => ({ path: c.path, score: c.channels[id].score })),
    }));
    const qppTop = fuseQppChannels(lists).ranked;
    const cal = fuseCalibratedChannels(lists, model, { adopted: true });
    const qppPos = qppTop.findIndex((r) => r.path === 'src/f-0.mjs');
    const calPos = cal.ranked.findIndex((r) => r.path === 'src/f-0.mjs');
    qppMrr += qppPos >= 0 ? 1 / (qppPos + 1) : 0;
    calMrr += calPos >= 0 ? 1 / (calPos + 1) : 0;

    // CORD invariant: probabilities must be non-increasing along the logit ranking order (0 reversals)
    for (let i = 1; i < cal.ranked.length; i += 1) {
      if (cal.ranked[i].prob > cal.ranked[i - 1].prob) tpcrViolations += 1;
    }
    assert.equal(cal.ranked[0].prob, cal.top1Probability);

    const contrib = cal.contributions.get('src/f-0.mjs');
    assert.equal(contrib.channels.stem.absent, true);
    assert.ok(formatChannelNatsExplain(contrib).includes('nats'));
  }
  assert.equal(tpcrViolations, 0);
  assert.ok(calMrr / holdout.length >= qppMrr / holdout.length - 0.01);
  assert.equal(expectedCalibrationError([0.9, 0.1], [1, 0], 10), 0.1);

  const scaled = cordScaleProbabilities([10, 8, 5, 1], 0.85, 1.0);
  assert.equal(scaled[0], 0.85);
  assert.ok(scaled[0] >= scaled[1] && scaled[1] >= scaled[2] && scaled[2] >= scaled[3]);
});

test('unadopted calibration falls back identically to QPP fusion and SQLite state loads cleanly', async () => {
  const root = await tempDir('index-calibrate-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'auth.mjs'), 'export function verifyToken(t) { return Boolean(t); }\n');
  await writeFile(join(root, 'src', 'billing.mjs'), 'export function invoiceTotal(a) { return a; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const model = fitChannelCalibration(makeSyntheticExamples(40), { channels: ['bm25f'] });
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, CALIBRATION_STATE_KEY, model);
    writeLearningState(db, RANKER_ADOPTION_KEY, { adopted: 0 });
  } finally {
    db.close();
  }

  const loaded = await readCalibrationState(root);
  assert.equal(loaded.adopted, false);

  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, cochange: true });
  const baseline = await rankMapV2(root, graph, 'verifyToken', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
    calibration: null,
  });
  const unadopted = await rankMapV2(root, graph, 'verifyToken', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
  });
  assert.deepEqual(unadopted.ranked, baseline.ranked);
  assert.equal(unadopted.evidence[0].natsExplain, undefined);

  const adoptedRes = await rankMapV2(root, graph, 'verifyToken', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
    calibration: { model, adopted: true },
  });
  assert.ok(adoptedRes.evidence[0].natsExplain.includes('nats'));
});

test('LF08: fuseCalibratedChannels preserves continuous score margins, damps duplicate-family channels, preserves .score, and gates independently', async () => {
  const examples = makeSyntheticExamples(120, 29);
  const model = fitChannelCalibration(examples, { channels: ['bm25f', 'commit_ir', 'commit_walk', 'stem'] });

  // 1. Score-margin preservation + .score preservation
  const wideGap = fuseCalibratedChannels([
    { id: 'bm25f', weight: 2.35, items: [{ path: 'src/a.mjs', score: 20 }, { path: 'src/b.mjs', score: 2 }, { path: 'src/c.mjs', score: 1 }] },
  ], model, { adopted: true });
  const narrowGap = fuseCalibratedChannels([
    { id: 'bm25f', weight: 2.35, items: [{ path: 'src/a.mjs', score: 20 }, { path: 'src/b.mjs', score: 19 }, { path: 'src/c.mjs', score: 1 }] },
  ], model, { adopted: true });
  assert.equal(wideGap.ranked[0].score, 20);
  assert.equal(wideGap.ranked[1].score, 2);
  const wideRankMargin = wideGap.ranked[0].rank - wideGap.ranked[1].rank;
  const narrowRankMargin = narrowGap.ranked[0].rank - narrowGap.ranked[1].rank;
  assert.ok(wideRankMargin > narrowRankMargin, `expected wide margin ${wideRankMargin} > narrow margin ${narrowRankMargin}`);

  // 2. Within-family correlation damping: secondary positive channels in same family (hist) get 0.5x
  const histModel = {
    version: 2,
    baseRate: 0.05,
    channels: ['commit_ir', 'commit_walk'],
    thresholds: { commit_ir: [0.3, 0.8], commit_walk: [0.3, 0.8] },
    curves: {
      commit_ir: [Array(ABSENT_RANK_BIN + 1).fill(0.04), [0.5, 0.4, 0.3, ...Array(ABSENT_RANK_BIN - 2).fill(0.04)], Array(ABSENT_RANK_BIN + 1).fill(0.5)],
      commit_walk: [Array(ABSENT_RANK_BIN + 1).fill(0.04), [0.45, 0.35, 0.25, ...Array(ABSENT_RANK_BIN - 2).fill(0.04)], Array(ABSENT_RANK_BIN + 1).fill(0.45)],
    },
    shrinkage: { commit_ir: 1, commit_walk: 1 },
  };
  const corrFused = fuseCalibratedChannels([
    { id: 'commit_ir', weight: 0.70, items: [{ path: 'src/x.mjs', score: 10 }, { path: 'src/y.mjs', score: 2 }] },
    { id: 'commit_walk', weight: 0.65, items: [{ path: 'src/x.mjs', score: 10 }, { path: 'src/y.mjs', score: 2 }] },
  ], histModel, { adopted: true });
  const xContrib = corrFused.contributions.get('src/x.mjs').channels;
  assert.equal(xContrib.commit_ir.corrFactor, 1.0);
  assert.equal(xContrib.commit_walk.corrFactor, 0.5);

  // 3. Independent calAdoption refuses degrading calibration (even if ranker_adoption_v4 is 1)
  const badCal = {
    ...model,
    channels: ['bm25f', 'stem'],
    curves: {
      bm25f: [Array(ABSENT_RANK_BIN + 1).fill(0.05), Array(ABSENT_RANK_BIN + 1).fill(0.05), Array(ABSENT_RANK_BIN + 1).fill(0.05)],
      stem: [
        [0.95, 0.9, 0.85, 0.8, 0.7, ...Array(ABSENT_RANK_BIN - 4).fill(0.02)],
        [0.95, 0.9, 0.85, 0.8, 0.7, ...Array(ABSENT_RANK_BIN - 4).fill(0.02)],
        [0.95, 0.9, 0.85, 0.8, 0.7, ...Array(ABSENT_RANK_BIN - 4).fill(0.02)],
      ],
    },
    shrinkage: { bm25f: 0.25, stem: 1.0 },
  };
  const rejected = evaluateCalibrationAdoption(examples, badCal, { channels: ['bm25f', 'commit_ir', 'stem'] });
  assert.equal(rejected.adopted, 0);
  assert.ok(rejected.severeDropRate > 0.015 || rejected.deltaMrrLower95 < -0.002);

  // 4. Independent cal_adoption_v4 in SQLite ignores ranker_adoption_v4
  const root = await tempDir('lf08-cal-adopt-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'a.mjs'), 'export const a = 1;\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, CALIBRATION_STATE_KEY, model);
    writeLearningState(db, RANKER_ADOPTION_KEY, { adopted: 1 });
    writeLearningState(db, CALIBRATION_ADOPTION_KEY, { adopted: 0, reason: 'regression-budget-exceeded' });
  } finally {
    db.close();
  }
  const stateOff = await readCalibrationState(root);
  assert.equal(stateOff.adopted, false);

  const db2 = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    writeLearningState(db2, RANKER_ADOPTION_KEY, { adopted: 0 });
    writeLearningState(db2, CALIBRATION_ADOPTION_KEY, { adopted: 1, reason: 'adopted' });
  } finally {
    db2.close();
  }
  const stateOn = await readCalibrationState(root);
  assert.equal(stateOn.adopted, true);
});

test('Q04: fitChannelCalibration includes fold 0 when baseScore is present and preserves TPCR === 0', () => {
  const baseExamples = makeSyntheticExamples(150, 41).map((ex, i) => ({
    ...ex,
    oofFold: ex.fold === 'train' ? Math.min(4, Math.floor((i * 5) / 105)) : null,
    candidates: ex.candidates.map((c, idx) => ({
      ...c,
      baseScore: (c.label ? 3.5 : 1.0) - idx * 0.15,
    })),
  }));
  const model = fitChannelCalibration(baseExamples, { channels: ['bm25f', 'commit_ir', 'stem'] });
  assert.equal(model.metrics.tpcr, 0);
  assert.ok(model.cord.weights[1] > 0, `expected positive margin_1_2 weight, got ${model.cord.weights[1]}`);
  assert.equal(model.metrics.trainingCommits, 105);
});

test('RV08 PAV curves ignore injected positives stage-1 never retrieved and report them as a recall ceiling', () => {
  const clean = makeSyntheticExamples(200, 23);
  const channels = ['bm25f', 'commit_ir', 'stem'];
  const baseModel = fitChannelCalibration(clean, { channels });
  for (const rate of [0.3, 0.6]) {
    const injected = clean.map((ex, i) => (i % 10 < rate * 10
      ? { ...ex, candidates: [...ex.candidates, { path: 'src/unreached.mjs', label: 1, inStage1: false, channels: {} }] }
      : ex));
    const model = fitChannelCalibration(injected, { channels });
    assert.equal(model.baseRate, baseModel.baseRate);
    assert.deepEqual(model.curves, baseModel.curves);
    assert.ok(model.reachability.unreachablePositives > 0);
    assert.ok(model.reachability.recallCeiling < 1);
  }
  assert.equal(baseModel.reachability.unreachablePositives, 0);
  assert.equal(baseModel.reachability.recallCeiling, 1);
});

test('RV31: the calibration guard judges the pooled lists serving fuses, whichever field carries them', () => {
  const hist = (id, weight) => ({ id, weight, items: [{ path: 'x', score: 3 }, { path: 'y', score: 2 }, { path: 'w', score: 1 }] });
  const lists = [
    { id: 'bm25f', weight: 2.35, items: [{ path: 'pos', score: 3 }, { path: 'x', score: 2.9 }, { path: 'z', score: 2 }, { path: 'y', score: 1 }] },
    hist('commit_ir', 0.7), hist('commit_walk', 0.65), hist('hyper_walk', 0.65),
  ];
  const flat = () => Array(ABSENT_RANK_BIN + 1).fill(0.05);
  const model = {
    version: 2,
    baseRate: 0.05,
    channels: ['bm25f'],
    thresholds: { bm25f: [0.3, 0.8] },
    curves: { bm25f: [[0.9, 0.5, 0.2, ...Array(ABSENT_RANK_BIN - 2).fill(0.05)], flat(), flat()] },
    shrinkage: { bm25f: 1 },
  };
  const holdout = (positives, field) => Array.from({ length: 6 }, (_, i) => ({
    sha: `h-${i}`, fold: 'holdout', positives, candidates: [], [field]: lists,
  }));

  // Serving pools every family once a calibration is adopted, so the blend and its QPP baseline
  // both pool; unpooled, the history channels push `y` above `pos` and the guard saw a drop.
  const pooled = evaluateCalibrationAdoption(holdout(['pos'], 'v4Lists'), model);
  assert.equal(pooled.deltaMrrMean, 0);
  assert.equal(pooled.severeDropRate, 0);

  // A v5 example carries the served lists under `lists`; ignoring them judged an empty example.
  const v5 = evaluateCalibrationAdoption(holdout(['y'], 'lists'), model);
  assert.ok(v5.deltaMrrMean > 0, `the guard must read ex.lists, got ${v5.deltaMrrMean}`);
});

test('RV31: the calibration guard compares with the QPP order serving would rank without it', () => {
  const hist = (id) => ({ id, weight: 0.7, items: [{ path: 'y', score: 3 }, { path: 'w', score: 2 }, { path: 'v', score: 1 }] });
  const lists = [
    { id: 'bm25f', weight: 1, items: [{ path: 'pos', score: 3 }, { path: 'z', score: 2 }, { path: 'q', score: 1 }] },
    hist('commit_ir'), hist('commit_walk'), hist('hyper_walk'),
  ];
  const flat = () => Array(ABSENT_RANK_BIN + 1).fill(0.05);
  const model = {
    version: 2,
    baseRate: 0.05,
    channels: ['bm25f'],
    thresholds: { bm25f: [0.3, 0.8] },
    curves: { bm25f: [[0.9, 0.5, 0.2, ...Array(ABSENT_RANK_BIN - 2).fill(0.05)], flat(), flat()] },
    shrinkage: { bm25f: 1 },
  };
  const holdout = (poolsHistory) => Array.from({ length: 6 }, (_, i) => ({
    sha: `h-${i}`, fold: 'holdout', positives: ['pos'], candidates: [], v4Lists: lists, v4PoolsHistory: poolsHistory,
  }));
  // Pooling lifts `pos` from rank 3 to rank 2 in the QPP order, and the adopted blend keeps it at 3.
  // Behind a confident leader serving pools, so the blend costs a rank; without one it costs nothing.
  assert.equal(evaluateCalibrationAdoption(holdout(true), model).deltaMrrMean, -0.166667);
  assert.equal(evaluateCalibrationAdoption(holdout(false), model).deltaMrrMean, 0);
});

test('RV31: CORD inputs for a v4 example are the served blend over the pool serving ranks', () => {
  const lists = [
    { id: 'entity', weight: 3, items: [{ path: 'a', score: 2 }] },
    { id: 'bm25f', weight: 2.35, items: [{ path: 'b', score: 9 }, { path: 'a', score: 4 }, { path: 'c', score: 1 }] },
    { id: 'commit_ir', weight: 0.7, items: [{ path: 'c', score: 3 }, { path: 'b', score: 1 }] },
  ];
  const model = {
    version: 2,
    baseRate: 0.05,
    channels: ['bm25f', 'commit_ir'],
    thresholds: { bm25f: [0.3, 0.8], commit_ir: [0.3, 0.8] },
    curves: {
      bm25f: Array.from({ length: 3 }, () => [0.8, 0.5, 0.3, ...Array(ABSENT_RANK_BIN - 2).fill(0.05)]),
      commit_ir: Array.from({ length: 3 }, () => [0.6, 0.4, ...Array(ABSENT_RANK_BIN - 1).fill(0.05)]),
    },
    shrinkage: { bm25f: 1, commit_ir: 1 },
  };
  // The stored baseline puts `c` first and omits `b`; the blend does neither.
  const ex = {
    positives: ['a'],
    v4Lists: lists,
    candidates: [
      { path: 'c', label: 0, baseScore: 9, channels: {} },
      { path: 'a', label: 1, baseScore: 1, channels: {} },
    ],
  };
  const served = fuseCalibratedChannels(lists, model, { adopted: true, families: CHANNEL_FAMILIES });
  const sorted = scoreExampleCandidates(ex, model);
  assert.deepEqual(sorted.map((s) => s.path), served.ranked.map((r) => r.path));
  assert.deepEqual(sorted.map((s) => s.score), served.ranked.map((r) => r.rank));
  assert.equal(sorted.length, 3, 'the pool is every path in the lists');
  assert.equal(sorted.find((s) => s.path === 'a').tier1Anchor, true);
  assert.equal(sorted.find((s) => s.path === 'b').bm25fScore, 9);
  assert.deepEqual(extractTop1Features(sorted), extractTop1Features(served.cordInputs.map((r) => ({
    score: r.rank, familyCount: r.familyCount, tier1Anchor: r.tier1Anchor, bm25fScore: r.bm25fScore,
  }))));
  // Without a calibration the stored baseline is all there is.
  assert.deepEqual(scoreExampleCandidates(ex).map((s) => s.path), ['c', 'a']);
});

test('RV33 CORD rebuilds a v5 example from the phase-fused lists, whatever calibration exists', () => {
  const lists = [
    { id: 'entity', qppId: 'entity', weight: 3, items: [{ path: 'a', score: 1 }] },
    { id: 'bm25f', weight: 2.35, items: [{ path: 'b', score: 9 }, { path: 'a', score: 4 }, { path: 'x', score: 2 }] },
    { id: 'commit_ir', weight: 0.7, items: [{ path: 'x', score: 3 }, { path: 'b', score: 1 }] },
  ];
  // The stored pool omits `x` and ranks `b` over the tier-1 entity `a`.
  const ex = {
    positives: ['a'],
    lists,
    candidates: [
      { path: 'b', label: 0, baseScore: 9, stage1Rank: 1, features: { tier1Anchor: 0 }, channels: {} },
      { path: 'a', label: 1, baseScore: 1, stage1Rank: 2, features: { tier1Anchor: 1 }, channels: {} },
    ],
  };
  const fused = new Map(fusePhaseChannels(lists).ranked.map((r) => [r.path, r]));
  for (const pav of [null, { curves: {}, activeChannels: [] }]) {
    const sorted = scoreExampleCandidates(ex, pav);
    assert.equal(sorted[0].path, 'a', 'tier-1 entities lead, as served');
    assert.deepEqual(sorted.map((s) => s.path).sort(), ['a', 'b', 'x']);
    for (const row of sorted) {
      assert.equal(row.score, fused.get(row.path).rank);
      assert.equal(row.familyCount, fused.get(row.path).familyConsensusCount);
    }
    assert.equal(sorted.find((s) => s.path === 'b').bm25fScore, 9);
    assert.equal(sorted.find((s) => s.path === 'x').tier1Anchor, false);
    assert.equal(sorted[0].label, 1);
  }
});
