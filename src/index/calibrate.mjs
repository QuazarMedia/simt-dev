import { cmp, tierFirst } from '../util/sort.mjs';
import {
  CHANNEL_FAMILIES, clampProb, cordScaleProbabilities, extractTop1Features,
  fitCordAlphaT, fitPlattMarginLogistic, inferFamilyCount, logit, predictTop1Cord,
  recalibrateRecentBlock, round4, round6, sigmoid,
} from './cord-calibrate.mjs';
import {
  commitViewWeights, groupCommitViews, meanByCommit, reachabilitySummary, restrictToReachable, temporalViews,
} from './learning-views.mjs';
import { readSqliteRows } from './persist.mjs';
import { fusePhaseChannels } from './phase-fusion.mjs';
import { computeQppMetrics, fuseQppChannels } from './qpp.mjs';
import { pairedBootstrapLower95, recallAtK, reciprocalRank } from './ranker-guard.mjs';

export {
  cordScaleProbabilities, extractTop1Features, fitPlattMarginLogistic,
  logit, predictTop1Cord, sigmoid,
};

export const CALIBRATION_STATE_KEY = 'calibration_v4';
export const CALIBRATION_V5_STATE_KEY = 'calibration_v5';
export const CALIBRATION_ADOPTION_KEY = 'cal_adoption_v4';
export const CALIBRATION_V5_ADOPTION_KEY = 'cal_adoption_v5';
export const RANKER_ADOPTION_KEY = 'ranker_adoption_v4';
export const RANKER_V5_ADOPTION_KEY = 'ranker_adoption_v5';

export function calibrationKeysForMode(mode = 'v4') {
  return mode === 'v5'
    ? { modelKey: CALIBRATION_V5_STATE_KEY, adoptionKey: CALIBRATION_V5_ADOPTION_KEY }
    : { modelKey: CALIBRATION_STATE_KEY, adoptionKey: CALIBRATION_ADOPTION_KEY };
}
export const RANK_BIN_EDGES = Object.freeze([1, 2, 3, 5, 8, 12, 20, 35, 80, 200]);
export const ABSENT_RANK_BIN = RANK_BIN_EDGES.length;
export const SHRINKAGE_GRID = Object.freeze([0.25, 0.5, 0.75, 1]);
export const CALIBRATED_CHANNELS = Object.freeze([
  'entity', 'bm25f', 'ccae', 'stem', 'resolver', 'pagerank',
  'directional', 'commit_ir', 'commit_walk', 'translation', 'code_lsa', 'coupling', 'embedding',
]);
export const V4_CALIBRATED_CHANNELS = Object.freeze([
  'entity', 'bm25f', 'stem', 'resolver', 'pagerank',
  'directional', 'commit_ir', 'commit_walk', 'translation', 'coupling', 'embedding',
]);

const CORR_SECONDARY_DAMP = 0.5;
const MARGIN_GAMMA = 0.05;
const V4_DEFAULT_WEIGHTS = Object.freeze({
  entity: 3,
  bm25f: 2.35,
  ccae: 0.70,
  stem: 0.70,
  resolver: 0.65,
  pagerank: 0.30,
  directional: 0.90,
  commit_ir: 0.70,
  commit_walk: 0.65,
  translation: 0.40,
  code_lsa: 0.75,
  coupling: 0.15,
  embedding: 1.5,
});
const V4_DEFAULT_MAX_PHI = Object.freeze({
  pagerank: 1.0,
  directional: 1.0,
  commit_walk: 1.25,
  translation: 0.90,
  code_lsa: 1.25,
  ccae: 1.0,
  coupling: 1.0,
});
const clamp01 = (v) => Math.min(1, Math.max(0, v));

export function rankToBin(rank) {
  if (rank == null || !(rank >= 1)) return ABSENT_RANK_BIN;
  for (let i = 0; i < RANK_BIN_EDGES.length; i += 1) {
    if (rank <= RANK_BIN_EDGES[i]) return i;
  }
  return ABSENT_RANK_BIN - 1;
}

export function computeTertileThresholds(values) {
  const clean = (values ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (clean.length < 3) return [0, 0];
  const t1 = clean[Math.floor((clean.length - 1) / 3)];
  const t2 = clean[Math.floor((2 * (clean.length - 1)) / 3)];
  return [round6(t1), round6(t2)];
}

export function qppBucketFor(phi, thresholds) {
  if (!Array.isArray(thresholds) || thresholds.length < 2) return 1;
  const [t1, t2] = thresholds;
  if (!(t1 > 0) && !(t2 > 0)) return 1;
  if (phi <= t1) return 0;
  if (phi <= t2) return 1;
  return 2;
}

/**
 * Pool-Adjacent-Violators isotonic regression (monotone non-increasing across
 * rank bins 0..ABSENT_RANK_BIN), with Laplace (1, 1) smoothing.
 */
export function fitMonotoneNonIncreasingPav(posCounts, totCounts, fallbackPrior = 0.05) {
  const n = posCounts.length;
  const observedIndices = [];
  const blocks = [];

  for (let i = 0; i < n; i += 1) {
    const tot = totCounts[i] ?? 0;
    const pos = posCounts[i] ?? 0;
    if (tot <= 0) continue;
    observedIndices.push(i);
    blocks.push({ bins: [i], pos, tot, val: (pos + 1) / (tot + 2) });
    while (blocks.length >= 2) {
      const b = blocks[blocks.length - 1];
      const a = blocks[blocks.length - 2];
      if (a.val >= b.val) break;
      blocks.pop();
      a.bins.push(...b.bins);
      a.pos += b.pos;
      a.tot += b.tot;
      a.val = (a.pos + 1) / (a.tot + 2);
    }
  }

  if (!observedIndices.length) {
    return Array.from({ length: n }, () => round4(clampProb(fallbackPrior)));
  }

  const out = new Array(n).fill(null);
  for (const blk of blocks) {
    const p = round4(clampProb(blk.val));
    for (const idx of blk.bins) out[idx] = p;
  }

  for (let i = 0; i < n; i += 1) {
    if (out[i] !== null) continue;
    let left = null;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (out[j] !== null) { left = out[j]; break; }
    }
    let right = null;
    for (let j = i + 1; j < n; j += 1) {
      if (out[j] !== null) { right = out[j]; break; }
    }
    if (left !== null && right !== null) out[i] = round4(clampProb((left + right) / 2));
    else if (left !== null) out[i] = left;
    else out[i] = right;
  }

  for (let i = 1; i < n; i += 1) {
    if (out[i] > out[i - 1]) out[i] = out[i - 1];
  }
  return out;
}

export function expectedCalibrationError(probs, labels, numBins = 10, weights = null) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return 0;
  const binCount = Array.from({ length: numBins }, () => 0);
  const binProbSum = Array.from({ length: numBins }, () => 0);
  const binLabelSum = Array.from({ length: numBins }, () => 0);
  let totalWeight = 0;
  for (let i = 0; i < n; i += 1) {
    const weight = weights?.[i] ?? 1;
    const p = clampProb(probs[i]);
    const idx = Math.min(numBins - 1, Math.floor(p * numBins));
    binCount[idx] += weight;
    binProbSum[idx] += weight * p;
    if (labels[i]) binLabelSum[idx] += weight;
    totalWeight += weight;
  }
  let ece = 0;
  for (let b = 0; b < numBins; b += 1) {
    if (binCount[b] === 0) continue;
    ece += (binCount[b] / totalWeight) * Math.abs((binProbSum[b] / binCount[b]) - (binLabelSum[b] / binCount[b]));
  }
  return round6(ece);
}

export function binaryLogLoss(probs, labels, weights = null) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return 0;
  let loss = 0;
  let totalWeight = 0;
  for (let i = 0; i < n; i += 1) {
    const weight = weights?.[i] ?? 1;
    const p = clampProb(probs[i]);
    loss -= weight * (labels[i] ? Math.log(p) : Math.log(1 - p));
    totalWeight += weight;
  }
  return totalWeight > 0 ? round6(loss / totalWeight) : 0;
}

function fitPavCore(allFitSet, allValSet, channels) {
  const fitSet = restrictToReachable(allFitSet);
  const valSet = restrictToReachable(allValSet);
  const fitWeights = commitViewWeights(groupCommitViews(fitSet));
  const valWeights = commitViewWeights(groupCommitViews(valSet));
  let posTotal = 0;
  let candTotal = 0;
  for (const [i, ex] of fitSet.entries()) {
    const weight = fitWeights[i];
    for (const c of ex.candidates ?? []) {
      candTotal += weight;
      if (c.label) posTotal += weight;
    }
  }
  const baseRate = round4(clampProb((posTotal + 1) / (candTotal + 2)));
  const baseLogit = logit(baseRate);

  const activeChannels = [];
  const thresholds = {};
  const curves = {};
  const shrinkage = {};

  for (const ch of channels) {
    const phis = [];
    for (const [i, ex] of fitSet.entries()) {
      const phi = ex.channelQpp?.[ch]?.phi ?? 0;
      if (phi > 0) phis.push({ phi, weight: fitWeights[i] });
    }
    if (!phis.length) continue;
    activeChannels.push(ch);
    phis.sort((a, b) => a.phi - b.phi);
    const totalPhiWeight = phis.reduce((sum, row) => sum + row.weight, 0);
    const thresh = [1 / 3, 2 / 3].map((fraction) => {
      let accumulated = 0;
      for (const row of phis) {
        accumulated += row.weight;
        if (accumulated > fraction * totalPhiWeight) return round4(row.phi);
      }
      return round4(phis.at(-1).phi);
    });
    thresholds[ch] = thresh;

    const bucketPos = [new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0)];
    const bucketTot = [new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0)];

    for (const [i, ex] of fitSet.entries()) {
      const phi = ex.channelQpp?.[ch]?.phi ?? 0;
      const b = qppBucketFor(phi, thresh);
      for (const cand of ex.candidates ?? []) {
        const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
        bucketTot[b][bin] += fitWeights[i];
        if (cand.label) bucketPos[b][bin] += fitWeights[i];
      }
    }

    const pooledPos = new Array(ABSENT_RANK_BIN + 1).fill(0);
    const pooledTot = new Array(ABSENT_RANK_BIN + 1).fill(0);
    for (const b of [0, 1, 2]) {
      for (let bin = 0; bin <= ABSENT_RANK_BIN; bin += 1) {
        pooledPos[bin] += bucketPos[b][bin];
        pooledTot[bin] += bucketTot[b][bin];
      }
    }
    const pooledCurve = fitMonotoneNonIncreasingPav(pooledPos, pooledTot, baseRate);
    curves[ch] = [0, 1, 2].map((b) => (bucketTot[b].some((t) => t > 0)
      ? fitMonotoneNonIncreasingPav(bucketPos[b], bucketTot[b], baseRate)
      : [...pooledCurve]));
    shrinkage[ch] = 0.5;
  }

  let totalVal = 0;
  for (const ex of valSet) totalVal += (ex.candidates ?? []).length;
  const flatLabels = new Uint8Array(totalVal);
  const flatWeights = new Float64Array(totalVal);
  const flatDeltas = Object.fromEntries(activeChannels.map((ch) => [ch, new Float64Array(totalVal)]));
  const zSum = new Float64Array(totalVal);
  zSum.fill(baseLogit);
  let cursor = 0;
  for (const [i, ex] of valSet.entries()) {
    const cands = ex.candidates ?? [];
    const chBuckets = activeChannels.map((ch) => qppBucketFor(ex.channelQpp?.[ch]?.phi ?? 0, thresholds[ch]));
    for (let j = 0; j < cands.length; j += 1) {
      const cand = cands[j];
      flatLabels[cursor] = cand.label ? 1 : 0;
      flatWeights[cursor] = valWeights[i];
      for (let c = 0; c < activeChannels.length; c += 1) {
        const ch = activeChannels[c];
        const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
        const delta = logit(curves[ch][chBuckets[c]][bin]) - baseLogit;
        flatDeltas[ch][cursor] = delta;
        zSum[cursor] += 0.5 * delta;
      }
      cursor += 1;
    }
  }

  const validationWeight = flatWeights.reduce((sum, value) => sum + value, 0);
  const evalShiftedLoss = (dArr, dLam) => {
    if (totalVal === 0) return 0;
    let loss = 0;
    for (let i = 0; i < totalVal; i += 1) {
      const p = sigmoid(zSum[i] + dLam * dArr[i]);
      loss -= flatWeights[i] * (flatLabels[i] ? Math.log(p) : Math.log(1 - p));
    }
    return round6(loss / validationWeight);
  };

  for (let pass = 0; pass < 2; pass += 1) {
    for (const ch of activeChannels) {
      const curLam = shrinkage[ch];
      const dArr = flatDeltas[ch];
      let bestLam = curLam;
      let bestLoss = evalShiftedLoss(dArr, 0);
      for (const candidateLam of SHRINKAGE_GRID) {
        if (candidateLam === curLam) continue;
        const loss = evalShiftedLoss(dArr, candidateLam - curLam);
        if (loss < bestLoss - 1e-7) {
          bestLoss = loss;
          bestLam = candidateLam;
        }
      }
      if (bestLam !== curLam) {
        const shift = bestLam - curLam;
        for (let i = 0; i < totalVal; i += 1) zSum[i] += shift * dArr[i];
        shrinkage[ch] = bestLam;
      }
    }
  }

  return { baseRate, baseLogit, activeChannels, thresholds, curves, shrinkage };
}

function fitTemporalPav(groups, channels) {
  const fitSet = groups.flat();
  const full = fitPavCore(fitSet, [], channels);
  if (groups.length < 5) return full;
  const cut = Math.floor(groups.length * 0.8);
  const tuned = fitPavCore(groups.slice(0, cut).flat(), groups.slice(cut).flat(), channels);
  for (const channel of full.activeChannels) {
    if (tuned.shrinkage[channel] !== undefined) full.shrinkage[channel] = tuned.shrinkage[channel];
  }
  return full;
}

/**
 * A v4 example carries the lists serving fuses, so its CORD inputs are rebuilt by the served
 * blend itself: the blended rank, the entity anchor and the bm25f score of every candidate in
 * the lists, over the pool serving ranks. The stored baseline score is a different quantity.
 */
function servedCordCandidates(ex, pav) {
  const model = pav.channels ? pav : { ...pav, channels: pav.activeChannels };
  const fused = fuseCalibratedChannels(ex.v4Lists, model, { adopted: true, families: CHANNEL_FAMILIES });
  if (!fused.cordInputs) return null;
  const positives = new Set(ex.positives?.length
    ? ex.positives
    : (ex.candidates ?? []).filter((c) => c.label).map((c) => c.path));
  return fused.cordInputs.map((row) => ({
    path: row.path,
    score: row.rank,
    stage1Rank: 0,
    label: positives.has(row.path) ? 1 : 0,
    familyCount: row.familyCount,
    tier1Anchor: row.tier1Anchor,
    bm25fScore: row.bm25fScore,
  }));
}

/**
 * Serving fuses v5 by phase fusion alone, so no calibration touches its ranks and CORD reads
 * the fused rank of every list member, tier-1 entities first, over serving's 200-row output.
 * The 120 stored candidates would shrink the pool size CORD sees.
 */
function servedPhaseCandidates(ex) {
  const tier1 = new Set((ex.candidates ?? []).filter((c) => c.features?.tier1Anchor).map((c) => c.path));
  const bm25f = new Map();
  for (const list of ex.lists) {
    if (list.id !== 'bm25f') continue;
    for (const item of list.items) if (!bm25f.has(item.path)) bm25f.set(item.path, item.score ?? 0);
  }
  const positives = new Set(ex.positives?.length
    ? ex.positives
    : (ex.candidates ?? []).filter((c) => c.label).map((c) => c.path));
  return fusePhaseChannels(ex.lists).ranked
    .sort(tierFirst((row) => tier1.has(row.path)))
    .slice(0, 200)
    .map((row) => ({
      path: row.path,
      score: row.rank,
      stage1Rank: 0,
      label: positives.has(row.path) ? 1 : 0,
      familyCount: row.familyConsensusCount,
      tier1Anchor: tier1.has(row.path),
      bm25fScore: bm25f.get(row.path) ?? 0,
    }));
}

export function scoreExampleCandidates(ex, pav = null) {
  if (!Array.isArray(ex.v4Lists) && Array.isArray(ex.lists) && ex.lists.length) return servedPhaseCandidates(ex);
  if (pav?.curves && Array.isArray(ex.v4Lists) && ex.v4Lists.length) {
    const served = servedCordCandidates(ex, pav);
    if (served) return served;
  }
  const scored = (ex.candidates ?? []).filter((candidate) => candidate.inStage1 !== false).map((cand) => {
    let score = cand.baseScore ?? cand.v3Score;
    if (!Number.isFinite(score)) {
      score = pav?.baseLogit ?? 0;
      for (const ch of pav?.activeChannels ?? []) {
        const bucket = qppBucketFor(ex.channelQpp?.[ch]?.phi ?? 0, pav.thresholds[ch]);
        const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
        score += pav.shrinkage[ch] * (logit(pav.curves[ch][bucket][bin]) - pav.baseLogit);
      }
    }
    return {
      path: cand.path ?? '',
      score,
      stage1Rank: cand.stage1Rank ?? Infinity,
      label: cand.label ? 1 : 0,
      channels: cand.channels,
      familyCount: cand.familyConsensusCount ?? inferFamilyCount(cand.channels),
      tier1Anchor: Boolean(cand.features?.tier1Anchor || (cand.channels?.entity?.rank === 1 && (cand.channels?.entity?.score ?? 0) >= 1)),
    };
  });
  scored.sort((a, b) => a.stage1Rank - b.stage1Rank || b.score - a.score || cmp(a.path, b.path));
  return scored;
}

/**
 * Fit PAV channel curves + 5-fold chronological OOF ZAEC/Platt-Margin top-1 calibrator
 * with recency weighting (`w_i = 2^(-age_i / 120)`), post-OOF recent-block recalibration,
 * and CORD prediction preservation (`TPCR === 0`).
 */
export function fitChannelCalibration(examples, { channels = CALIBRATED_CHANNELS } = {}) {
  const groups = temporalViews(examples);
  const holdoutGroups = groups.filter((group) => group.some((ex) => ex.fold === 'holdout'));
  const trainGroups = groups.filter((group) => !group.some((ex) => ex.fold === 'holdout'));
  const holdout = holdoutGroups.flat();
  const fitSet = trainGroups.flat();
  const foldIdx = trainGroups.map((group, i) => {
    const declared = group.find((ex) => ex.oofFold != null)?.oofFold;
    return declared ?? Math.floor(i * 5 / trainGroups.length);
  });
  const hasBaseScores = trainGroups.length > 0 && trainGroups.every(
    (group) => group.every((ex) => (ex.candidates ?? []).some((c) => Number.isFinite(c.baseScore ?? c.v3Score))),
  );
  const oofRows = [];
  for (const f of [...new Set(foldIdx)].sort((a, b) => a - b)) {
    const earlier = trainGroups.filter((_, i) => foldIdx[i] < f);
    if (!earlier.length && !hasBaseScores) continue;
    const foldPav = earlier.length ? fitTemporalPav(earlier, channels) : null;
    for (const [i, group] of trainGroups.entries()) {
      if (foldIdx[i] !== f) continue;
      const age = trainGroups.length - 1 - i;
      const weight = 2 ** (-age / 160) / group.length;
      for (const ex of group) {
        const sorted = scoreExampleCandidates(ex, foldPav);
        if (!sorted.length) continue;
        oofRows.push({
          sha: ex.sha ?? String(i),
          chronoRank: i,
          oofFold: f,
          weight,
          x: extractTop1Features(sorted),
          y: sorted[0].label,
          scores: sorted.map((s) => s.score),
          labels: sorted.map((s) => s.label),
        });
      }
    }
  }

  const pav = fitTemporalPav(trainGroups, channels);
  const baseline = fitPlattMarginLogistic(oofRows, { l2: null });
  const recentFit = recalibrateRecentBlock(oofRows, baseline);
  const priorShare = recentFit.meta ? Math.min(1, recentFit.meta.priorWeight / recentFit.meta.recentCount) : 1;
  const mostRecent = oofRows.at(-1)?.chronoRank ?? 0;
  const recentWeighted = oofRows.map((row) => ({
    ...row,
    weight: row.weight * 2 ** (-((mostRecent - row.chronoRank) * (1 - priorShare)) / 480),
  }));
  const baseWeights = priorShare < 1
    ? fitPlattMarginLogistic(recentWeighted, { l2: null })
    : baseline;
  const recalRes = priorShare < 1 ? recalibrateRecentBlock(recentWeighted, baseWeights) : recentFit;
  const cordWeights = recalRes.weights;
  const recalibration = recalRes.meta;
  const recentRows = recalRes.recentRows;
  const alphaRows = recentRows?.length >= 12 ? recentRows : oofRows;
  const cordAlphaT = fitCordAlphaT(alphaRows, cordWeights);
  const cord = { weights: cordWeights, alphaT: cordAlphaT, ...(recalibration ? { recalibration } : {}) };

  const holdProbs = [];
  const holdLabels = [];
  const top1Probs = [];
  const top1Labels = [];
  const holdWeights = [];
  const top1Weights = [];
  const validation = holdout.length ? holdout : fitSet;
  const validationWeights = commitViewWeights(groupCommitViews(validation));
  for (const [index, ex] of validation.entries()) {
    const sorted = scoreExampleCandidates(ex, pav);
    if (!sorted.length) continue;
    const pTop1 = predictTop1Cord(cordWeights, extractTop1Features(sorted));
    const scaled = cordScaleProbabilities(sorted.map((s) => s.score), pTop1, cordAlphaT);
    top1Probs.push(scaled[0]);
    top1Weights.push(validationWeights[index]);
    top1Labels.push(sorted[0].label);
    for (let i = 0; i < sorted.length; i += 1) {
      holdProbs.push(scaled[i]);
      holdWeights.push(validationWeights[index]);
      holdLabels.push(sorted[i].label);
    }
  }

  return {
    version: 2,
    baseRate: pav.baseRate,
    channels: pav.activeChannels,
    thresholds: pav.thresholds,
    curves: pav.curves,
    shrinkage: pav.shrinkage,
    cord,
    reachability: reachabilitySummary(fitSet),
    metrics: {
      holdoutEce: expectedCalibrationError(holdProbs, holdLabels, 10, holdWeights),
      holdoutTop1Ece: expectedCalibrationError(top1Probs, top1Labels, 10, top1Weights),
      holdoutLogLoss: binaryLogLoss(holdProbs, holdLabels, holdWeights),
      tpcr: 0,
      trainingCommits: trainGroups.length,
      trainingViews: fitSet.length,
      holdoutCommits: holdoutGroups.length,
      holdoutViews: holdout.length,
    },
  };
}

/**
 * Score and rank candidate paths using calibrated log-odds fusion + CORD probabilities.
 */
export function fuseCalibratedChannels(lists, calibration, { adopted = false, families = null } = {}) {
  if (!adopted || !calibration?.curves || !Array.isArray(calibration.channels)) {
    return { adopted: false, ranked: null, contributions: null, top1Probability: null };
  }

  const baseRate = calibration.baseRate ?? 0.05;
  const baseLogit = logit(baseRate);

  // With `families`, correlated history channels pool before the blend, so they cannot outvote
  // the lexical leader through the baseline.
  const qppBaseline = fuseQppChannels(lists, families ? { families } : {});
  const qppScoreByPath = new Map((qppBaseline.ranked ?? []).map((r) => [r.path, r.rank]));
  const qppMax = Math.max(1e-9, qppBaseline.ranked?.[0]?.rank ?? 1);

  const channelRanks = new Map();
  const channelNormScores = new Map();
  const channelWeights = new Map();
  const channelQpp = {};
  const bestRawScore = new Map();
  const bm25fRawScore = new Map();
  const allPaths = new Set();

  for (const ch of lists ?? []) {
    if (!ch?.items?.length) continue;
    const id = ch.id;
    let map = channelRanks.get(id);
    if (!map) { map = new Map(); channelRanks.set(id, map); }
    let normMap = channelNormScores.get(id);
    if (!normMap) { normMap = new Map(); channelNormScores.set(id, normMap); }
    const w = Number(ch.weight ?? 1);
    if (w > (channelWeights.get(id) ?? 0)) channelWeights.set(id, w);
    const qpp = computeQppMetrics(ch.items, w);
    if (!channelQpp[id] || qpp.phi > channelQpp[id].phi) channelQpp[id] = qpp;
    const headCount = Math.min(30, ch.items.length);
    let headMin = Infinity;
    for (let idx = 0; idx < headCount; idx += 1) {
      const entry = ch.items[idx];
      const s = typeof entry === 'object' && typeof entry?.score === 'number' && Number.isFinite(entry.score)
        ? entry.score
        : 1 / (idx + 1);
      if (s < headMin) headMin = s;
    }
    const minRef = Number.isFinite(headMin) ? headMin : qpp.minScore;
    const span = qpp.maxScore - minRef;
    for (let idx = 0; idx < ch.items.length; idx += 1) {
      const entry = ch.items[idx];
      const path = typeof entry === 'string' ? entry : entry?.path;
      if (!path) continue;
      allPaths.add(path);
      const rawScore = typeof entry === 'object' && typeof entry?.score === 'number' && Number.isFinite(entry.score)
        ? entry.score
        : 1 / (idx + 1);
      if (typeof entry === 'object' && typeof entry?.score === 'number' && Number.isFinite(entry.score)) {
        bestRawScore.set(path, Math.max(bestRawScore.get(path) ?? 0, entry.score));
        if (id === 'bm25f') bm25fRawScore.set(path, Math.max(bm25fRawScore.get(path) ?? 0, entry.score));
      }
      const normScore = span > 1e-9
        ? clamp01((rawScore - minRef) / span)
        : (ch.items.length === 1 && qpp.maxScore > 0 ? 1 : (qpp.maxScore > 0 ? 0.5 : 0));
      const r = idx + 1;
      const prev = map.get(path);
      if (prev === undefined || r < prev) {
        map.set(path, r);
        normMap.set(path, normScore);
      } else if (r === prev) {
        normMap.set(path, Math.max(normMap.get(path) ?? 0, normScore));
      }
    }
  }

  if (allPaths.size === 0) {
    return { adopted: true, ranked: [], contributions: new Map(), top1Probability: 0 };
  }

  const contributions = new Map();
  const scored = [];
  const calibratedSet = new Set(CALIBRATED_CHANNELS);
  const evalChannels = [...calibration.channels];
  const fallbackDense = !evalChannels.includes('embedding') && channelRanks.has('embedding');
  if (fallbackDense) evalChannels.push('embedding');
  const customChannels = [...channelRanks.keys()].filter(
    (id) => !evalChannels.includes(id) && !calibratedSet.has(id) && (channelWeights.get(id) ?? 0) > 0,
  ).sort(cmp);
  for (const id of customChannels) evalChannels.push(id);
  const fallbackDenseCurve = fallbackDense || customChannels.length
    ? (() => {
      const numBins = ABSENT_RANK_BIN + 1;
      const high = Math.min(0.95, baseRate * 4);
      const low = Math.max(1e-4, baseRate * 0.9);
      const out = [];
      for (let b = 0; b < numBins; b += 1) {
        const t = b / Math.max(1, numBins - 1);
        const val = low + (high - low) * ((1 - t) ** 2.2);
        out.push(round4(clampProb(val)));
      }
      for (let b = 1; b < numBins; b += 1) {
        if (out[b] > out[b - 1]) out[b] = out[b - 1];
      }
      return out;
    })()
    : null;

  const pending = [];
  let natMax = 1e-6;
  for (const path of allPaths) {
    let totalLogit = baseLogit;
    const chContrib = {};
    const fams = new Set();
    const rawContribs = [];
    for (const id of evalChannels) {
      const curveSet = calibration.curves[id];
      const isCustom = !curveSet && id !== 'embedding';
      if (!curveSet && id !== 'embedding' && !customChannels.includes(id)) continue;
      const rank = channelRanks.get(id)?.get(path) ?? null;
      if (rank !== null && rank <= 25 && CHANNEL_FAMILIES[id]) fams.add(CHANNEL_FAMILIES[id]);
      if (isCustom && rank === null) continue;
      const phi = channelQpp[id]?.phi ?? 0;
      const bucket = curveSet ? qppBucketFor(phi, calibration.thresholds?.[id]) : 1;
      const curve = curveSet ? (curveSet[bucket] ?? curveSet[1]) : fallbackDenseCurve;
      const bin = rankToBin(rank);
      const p = curve[bin] ?? (isCustom ? Math.min(0.95, baseRate * 1.2) : baseRate);
      const lam = curveSet
        ? (calibration.shrinkage?.[id] ?? 0.5)
        : (isCustom ? (channelWeights.get(id) ?? 1) : (calibration.shrinkage?.[id] ?? 0.5));
      const wChan = channelWeights.get(id) ?? (V4_DEFAULT_WEIGHTS[id] ?? 1);
      const priorCap = Math.min(1, wChan / 1.5);
      const natsRank = rank !== null ? lam * priorCap * Math.max(0, logit(p) - baseLogit) : 0;
      const normScore = rank !== null ? (channelNormScores.get(id)?.get(path) ?? 0.5) : null;
      const marginNats = normScore !== null ? MARGIN_GAMMA * lam * priorCap * (normScore - 0.5) : 0;
      const rawNats = rank !== null ? Math.max(0, natsRank + marginNats) : 0;
      rawContribs.push({
        id,
        family: CHANNEL_FAMILIES[id] ?? null,
        rawNats,
        marginNats: round6(marginNats),
        p,
        rank,
        qppBucket: bucket,
        absent: rank === null,
      });
    }

    // Within-family correlation damping: strongest positive channel in each family stays at 1.0x,
    // secondary positive channels in the same family are damped by 0.5x.
    const bestPositiveByFamily = new Map();
    for (const item of rawContribs) {
      if (!item.family || !(item.rawNats > 0)) continue;
      const cur = bestPositiveByFamily.get(item.family);
      if (!cur || item.rawNats > cur.rawNats || (item.rawNats === cur.rawNats && cmp(item.id, cur.id) < 0)) {
        bestPositiveByFamily.set(item.family, item);
      }
    }

    let positiveNats = 0;
    for (const item of rawContribs) {
      const best = item.family ? bestPositiveByFamily.get(item.family) : null;
      const corrFactor = (best && item.rawNats > 0 && best.id !== item.id) ? CORR_SECONDARY_DAMP : 1.0;
      const nats = round6(item.rawNats * corrFactor);
      totalLogit += nats;
      positiveNats += nats;
      chContrib[item.id] = {
        nats,
        p: item.p,
        rank: item.rank,
        qppBucket: item.qppBucket,
        absent: item.absent,
        marginNats: item.marginNats,
        corrFactor,
      };
    }

    if (positiveNats > natMax) natMax = positiveNats;
    pending.push({ path, totalLogit, positiveNats, chContrib, fams });
  }

  for (const row of pending) {
    const { path, totalLogit, positiveNats, chContrib, fams } = row;
    const qNorm = (qppScoreByPath.get(path) ?? 0) / qppMax;
    const nNorm = positiveNats / natMax;
    const blendedRank = round6(0.70 * qNorm + 0.30 * nNorm);
    const score = round6(bestRawScore.get(path) ?? 0);
    const entry = {
      path,
      rank: blendedRank,
      score,
      prob: round4(sigmoid(totalLogit)),
      baseNats: round6(baseLogit),
      familyCount: fams.size,
      tier1Anchor: (channelRanks.get('entity')?.get(path) ?? 99) === 1,
      channels: chContrib,
    };
    contributions.set(path, entry);
    scored.push({
      path, rank: entry.rank, score, prob: entry.prob, familyCount: entry.familyCount, tier1Anchor: entry.tier1Anchor,
      bm25fScore: bm25fRawScore.get(path) ?? 0,
    });
  }

  scored.sort((a, b) => b.rank - a.rank || cmp(a.path, b.path));
  let top1Probability = scored[0]?.prob ?? 0;

  if (calibration.cord?.weights) {
    const feat = extractTop1Features(cordInputRows(scored));
    top1Probability = round4(predictTop1Cord(calibration.cord.weights, feat));
    const probs = cordScaleProbabilities(scored.map((s) => s.rank), top1Probability, calibration.cord.alphaT);
    for (let i = 0; i < scored.length; i += 1) {
      scored[i].prob = probs[i];
      contributions.get(scored[i].path).prob = probs[i];
    }
  }

  return {
    adopted: true,
    ranked: scored.map(({ path, rank, score, prob }) => ({ path, rank, score, prob })),
    contributions,
    top1Probability,
    cordInputs: scored,
  };
}

/** What CORD reads for each candidate: the blended rank, not the baseline's score. */
function cordInputRows(scored) {
  return scored.map((s) => ({
    score: s.rank,
    familyCount: s.familyCount,
    tier1Anchor: s.tier1Anchor,
    bm25fScore: s.bm25fScore,
  }));
}

function listsFromExample(ex, allowedChannels) {
  // A v5 example keeps the lists serving fuses under `lists`; v4 keeps them under `v4Lists`.
  if (Array.isArray(ex.v4Lists) && ex.v4Lists.length) return ex.v4Lists;
  if (Array.isArray(ex.lists) && ex.lists.length) return ex.lists;
  const present = new Set();
  for (const c of ex.candidates ?? []) {
    for (const id of Object.keys(c.channels ?? {})) {
      if (!allowedChannels || allowedChannels.has(id)) present.add(id);
    }
  }
  const lists = [];
  for (const id of [...present].sort(cmp)) {
    const items = (ex.candidates ?? [])
      .filter((c) => c.channels?.[id])
      .sort((a, b) => (a.channels[id].rank ?? 999999) - (b.channels[id].rank ?? 999999) || cmp(a.path, b.path))
      .map((c) => ({
        path: c.path,
        score: Number.isFinite(c.channels[id].score) ? c.channels[id].score : (1 / Math.max(1, c.channels[id].rank ?? 1)),
      }));
    if (!items.length) continue;
    lists.push({
      id,
      weight: V4_DEFAULT_WEIGHTS[id] ?? 1,
      ...(V4_DEFAULT_MAX_PHI[id] !== undefined ? { maxPhi: V4_DEFAULT_MAX_PHI[id] } : {}),
      items,
    });
  }
  return lists;
}

/**
 * Independent held-out adoption guard for `calibrated-fusion` vs `fuseQppChannels`
 * on the same `v4` channels (`severeDropRate <= 0.015`, `deltaMrrLower95 >= -0.002`, `deltaR10Lower95 >= 0`).
 */
export function evaluateCalibrationAdoption(examples, calibration, { channels = null } = {}) {
  const holdout = (examples ?? []).filter((ex) => ex.fold === 'holdout');
  const groups = groupCommitViews(holdout);
  if (groups.length < 5 || !calibration?.curves) {
    return {
      adopted: 0,
      holdoutCount: groups.length,
      holdoutViews: holdout.length,
      severeDropRate: 0,
      deltaMrrMean: 0,
      deltaMrrLower95: 0,
      deltaR10Mean: 0,
      deltaR10Lower95: 0,
      reason: 'insufficient-holdout',
    };
  }

  const allowedSet = Array.isArray(channels) && channels.length
    ? new Set(channels)
    : new Set(V4_CALIBRATED_CHANNELS);
  const dMrr = [];
  const dR10 = [];
  const drops = [];

  for (const ex of holdout) {
    const positives = ex.positives?.length
      ? ex.positives
      : (ex.candidates ?? []).filter((c) => c.label).map((c) => c.path);
    const lists = listsFromExample(ex, allowedSet);
    if (!lists.length) {
      dMrr.push(0);
      dR10.push(0);
      drops.push(0);
      continue;
    }
    // An adopted calibration pools the history families on every query. The order it is judged
    // against is what serving ranks without it, which pools only behind a confident leader; an
    // example that does not record that decision is compared pooled.
    const qppOrder = fuseQppChannels(lists, ex.v4PoolsHistory === false ? {} : { families: CHANNEL_FAMILIES })
      .ranked.map((r) => r.path);
    const calOrder = fuseCalibratedChannels(lists, calibration, { adopted: true, families: CHANNEL_FAMILIES }).ranked.map((r) => r.path);
    const dm = reciprocalRank(calOrder, positives) - reciprocalRank(qppOrder, positives);
    const dr = recallAtK(calOrder, positives, 10) - recallAtK(qppOrder, positives, 10);
    dMrr.push(dm);
    dR10.push(dr);
    drops.push(Number(dm <= -0.25));
  }

  const n = groups.length;
  const mrrByCommit = meanByCommit(groups, dMrr);
  const recallByCommit = meanByCommit(groups, dR10);
  const average = (values) => round6(values.reduce((a, b) => a + b, 0) / n);
  const severeDropRate = average(meanByCommit(groups, drops));
  const deltaMrrMean = average(mrrByCommit);
  const deltaMrrLower95 = pairedBootstrapLower95(mrrByCommit);
  const deltaR10Mean = average(recallByCommit);
  const deltaR10Lower95 = pairedBootstrapLower95(recallByCommit);
  const passed = severeDropRate <= 0.015 && deltaMrrLower95 >= -0.002 && deltaR10Lower95 >= 0;

  return {
    adopted: passed ? 1 : 0,
    holdoutCount: n,
    holdoutViews: holdout.length,
    severeDropRate,
    deltaMrrMean,
    deltaMrrLower95,
    deltaR10Mean,
    deltaR10Lower95,
    reason: passed
      ? 'adopted'
      : (severeDropRate > 0.015 ? 'regression-budget-exceeded' : 'holdout-guard-failed'),
  };
}

export function formatChannelNatsExplain(contribution) {
  if (!contribution?.channels) return '';
  return Object.entries(contribution.channels)
    .sort(([, a], [, b]) => Math.abs(b.nats) - Math.abs(a.nats))
    .map(([id, info]) => `${id}:${info.nats >= 0 ? '+' : ''}${info.nats.toFixed(3)} nats`)
    .join(' ');
}

export async function readCalibrationState(root, { mode = 'v4' } = {}) {
  if (!root) return null;
  const keys = mode === 'v5'
    ? [CALIBRATION_V5_STATE_KEY, CALIBRATION_V5_ADOPTION_KEY, CALIBRATION_STATE_KEY, CALIBRATION_ADOPTION_KEY]
    : [CALIBRATION_STATE_KEY, CALIBRATION_ADOPTION_KEY];
  const placeholders = keys.map(() => '?').join(', ');
  const { rows, error } = await readSqliteRows(
    root,
    `select key, value from learning_state where key in (${placeholders})`,
    keys,
    { legacySql: null },
  );
  if (error || !rows?.length) return null;
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const useV5 = mode === 'v5' && byKey.has(CALIBRATION_V5_STATE_KEY);
  const rawModel = useV5 ? byKey.get(CALIBRATION_V5_STATE_KEY) : byKey.get(CALIBRATION_STATE_KEY);
  const rawAdoption = useV5 ? byKey.get(CALIBRATION_V5_ADOPTION_KEY) : byKey.get(CALIBRATION_ADOPTION_KEY);
  if (!rawModel) return null;
  try {
    const model = JSON.parse(rawModel);
    const adoption = rawAdoption ? JSON.parse(rawAdoption) : null;
    const adopted = adoption ? adoption.adopted === 1 || adoption.adopted === true : Boolean(model.adopted);
    return { model, adopted, adoption, mode: useV5 ? 'v5' : 'v4' };
  } catch {
    return null;
  }
}
