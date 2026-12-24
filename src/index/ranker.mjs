import {
  CONFORMAL_EVIDENCE_VERSION, CONFORMAL_STATE_KEY, CONFORMAL_V5_STATE_KEY,
  hasConformalEvidence,
} from '../brief/conformal.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { cmp } from '../util/sort.mjs';
import { BM25F_FIELDS, V3_BM25F_FIELDS } from './bm25f.mjs';
import {
  CALIBRATION_ADOPTION_KEY, CALIBRATION_STATE_KEY,
  CALIBRATION_V5_ADOPTION_KEY, CALIBRATION_V5_STATE_KEY,
  RANKER_ADOPTION_KEY, RANKER_V5_ADOPTION_KEY,
  fitChannelCalibration, fuseCalibratedChannels,
} from './calibrate.mjs';
import { rollingOriginSplits } from './adoption-guard.mjs';
import { causalPooledViews } from './causal-pool.mjs';
import { evaluateCalibrationAdoption } from './calibration-adoption.mjs';
import { assessConfidence } from './confidence-evidence.mjs';
import { servedModels, servedRankerAdoption, servedRefitPlan } from './served-refit.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import {
  commitViewWeights, groupCommitViews, reachabilitySummary, reachableCandidates,
} from './learning-views.mjs';
import { readSqliteRows } from './persist.mjs';
import {
  DEFAULT_FAMILY_WEIGHTS,
  FAMILY_WEIGHTS_V5_KEY,
  FILE_RECENCY_KEY,
  SHRINKAGE_ETA,
  SIMPLEX_ALPHA,
  evaluateShrinkageGrid,
  parseFileRecencySummary,
  recallAtK,
  reciprocalRank,
  servedFamilyWeights,
  tuneFamilyWeights,
} from './ranker-guard.mjs';
import { readConceptInputs } from './concept-map.mjs';
import {
  LEARNING_VERSION, REFIT_MIN_COMMITS, buildTrainingSet, readLearningState, shouldRefitModels, writeLearningState,
} from './training.mjs';

export const RANKER_STATE_KEY = 'ranker_v4';
export const RANKER_V5_STATE_KEY = 'ranker_v5';
export const DEFAULT_RESIDUAL_ROUNDS = 120;

export function rankerKeysForMode(mode = 'v4') {
  return mode === 'v5'
    ? { modelKey: RANKER_V5_STATE_KEY, adoptionKey: RANKER_V5_ADOPTION_KEY }
    : { modelKey: RANKER_STATE_KEY, adoptionKey: RANKER_ADOPTION_KEY };
}
export const DEFAULT_RESIDUAL_LR = 0.06;
export const DEFAULT_RESIDUAL_L2 = 1.5;
export { DEFAULT_FAMILY_WEIGHTS, FILE_RECENCY_KEY, SHRINKAGE_ETA, SIMPLEX_ALPHA, tuneFamilyWeights };

/**
 * The most of a pool's residual bound (`deltaMax`) any one shape function may contribute. Boosting
 * scores training candidates through the clamped residual, so once a pool's residual saturates its
 * gradient stops shrinking and a function that separates the training positives runs to the table
 * limit; on a query that lacks the feature, the absent bin then spends the whole bound alone.
 * A quarter means at least four functions must agree to reach it.
 */
export const GAM_FUNCTION_SHARE = 0.25;

const round4 = (v) => Math.round(v * 1e4) / 1e4;
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clamp = (lo, hi, v) => Math.min(hi, Math.max(lo, v));

/**
 * Fixed-order scale-invariant residual feature definitions (<= 8 bins each)
 * for `ResLambdaGAM`. Tables are zero-initialized so round 0 / eta = 0
 * preserves `S_base` identically.
 */
export const GAM_FEATURES = Object.freeze([
  { name: 'baseMarginToTop1', bins: 8, monotone: 1 },
  { name: 'familyConsensus', bins: 5, monotone: 1 },
  { name: 'bm25fVsHistBalance', bins: 8, monotone: 0 },
  { name: 'codeLsaScore', bins: 8, monotone: 1 },
  { name: 'hyperWalk2Hop', bins: 8, monotone: 1 },
  { name: 'grammarConf', bins: 8, monotone: 1 },
  { name: 'keyConceptCoverage', bins: 8, monotone: 1 },
  { name: 'kindPrior', bins: 6, monotone: 1 },
  { name: 'churnNormalizedRecency', bins: 8, monotone: 1 },
  { name: 'historicalPrecisionPrior', bins: 8, monotone: 1 },
  { name: 'tier1Anchor', bins: 2, monotone: 1 },
  { name: 'symbolDirectHit', bins: 2, monotone: 1 },
]);

export const SHIPPED_GAM_PRIOR = Object.freeze(
  Object.fromEntries(GAM_FEATURES.map((f) => [f.name, Object.freeze(new Array(f.bins).fill(0))])),
);

const CHANNEL_FAMILIES = Object.freeze({
  entity: 'lex',
  bm25f: 'lex',
  stem: 'lex',
  ccae: 'lex',
  commit_ir: 'hist',
  commit_dense: 'hist',
  commit_walk: 'hist',
  coupling: 'hist',
  translation: 'sem',
  code_lsa: 'sem',
  embedding: 'sem',
  resolver: 'graph',
  pagerank: 'graph',
  directional: 'graph',
});

function binLinear(value, minVal, maxVal, numBins) {
  if (!(typeof value === 'number' && Number.isFinite(value))) return 0;
  const norm = (value - minVal) / (maxVal - minVal || 1);
  return clamp(0, numBins - 1, Math.floor(clamp(0, 0.999999, norm) * numBins));
}

export function featurizeBins(features) {
  return [
    binLinear(features.baseMarginToTop1 ?? 0, -4, 0, 8),
    clamp(0, 4, Math.round(features.familyConsensus ?? 0)),
    binLinear(features.bm25fVsHistBalance ?? 0, -1, 1, 8),
    binLinear(features.codeLsaScore ?? 0, 0, 1, 8),
    binLinear(features.hyperWalk2Hop ?? 0, 0, 1, 8),
    binLinear(features.grammarConf ?? 0, 0, 1, 8),
    binLinear(features.keyConceptCoverage ?? 0, 0, 1, 8),
    binLinear(features.kindPrior ?? 1, 0, 1.5, 6),
    binLinear(features.churnNormalizedRecency ?? 0, 0, 1, 8),
    binLinear(features.historicalPrecisionPrior ?? 0.5, 0, 1, 8),
    features.tier1Anchor ? 1 : 0,
    features.symbolDirectHit ? 1 : 0,
  ];
}

function stdTop10(scores) {
  if (!scores.length) return 0;
  const top = [...scores].sort((a, b) => b - a).slice(0, 10);
  if (top.length < 2) return 0;
  let sum = 0;
  for (const s of top) sum += s;
  const mean = sum / top.length;
  let sq = 0;
  for (const s of top) sq += (s - mean) ** 2;
  return Math.sqrt(sq / top.length);
}

export function computeDeltaMax(baseScores) {
  if (!baseScores?.length) return round6(0.55 * 0.25);
  const sorted = [...baseScores].sort((a, b) => b - a);
  const s1 = sorted[0];
  const s2 = sorted.length > 1 ? sorted[1] : s1;
  const minVal = Math.min(0, sorted[sorted.length - 1] ?? 0);
  const span = s1 - minVal;
  const top1Margin = span > 1e-9 ? clamp(0, 1, (s1 - s2) / span) : 0;
  const scale = clamp(0.15, 0.65, 0.55 * (1 - 0.5 * top1Margin));
  return round6(scale * Math.max(0.25, stdTop10(baseScores)));
}

export function buildFileRecencySummary(commitRecords, root = null) {
  const counts = new Map();
  const recency = new Map();
  for (let age = 0; age < (commitRecords?.length ?? 0); age += 1) {
    const rec = commitRecords[age];
    const unique = [...new Set(rec?.paths ?? [])];
    if (!unique.length || !isUntangledCommit(unique, root)) continue;
    for (const p of unique) {
      counts.set(p, (counts.get(p) ?? 0) + 1);
      if (!recency.has(p)) recency.set(p, round6(2 ** (-age / 150)));
    }
  }
  const out = {};
  for (const p of [...counts.keys()].sort(cmp)) {
    out[p] = [recency.get(p) ?? 0, counts.get(p) ?? 0];
  }
  return out;
}

/** Monotone PAV projection of a 1D lookup table (`dir = 1` non-decreasing, `dir = -1` non-increasing). */
function projectMonotone(values, weights, dir) {
  if (dir === 0) return values.map((v) => round4(clamp(-4, 4, v)));
  const sign = dir < 0 ? -1 : 1;
  const blocks = [];
  for (let i = 0; i < values.length; i += 1) {
    const w = Math.max(1e-6, weights[i] ?? 1);
    blocks.push({ idx: [i], sumW: w, sumWV: w * sign * values[i], val: sign * values[i] });
    while (blocks.length >= 2) {
      const b = blocks[blocks.length - 1];
      const a = blocks[blocks.length - 2];
      if (a.val <= b.val) break;
      blocks.pop();
      a.idx.push(...b.idx);
      a.sumW += b.sumW;
      a.sumWV += b.sumWV;
      a.val = a.sumWV / a.sumW;
    }
  }
  const out = new Array(values.length);
  for (const blk of blocks) {
    const v = round4(clamp(-4, 4, sign * blk.val));
    for (const i of blk.idx) out[i] = v;
  }
  return out;
}

/**
 * Beta(2, 2)-smoothed per-file historical precision prior over training folds:
 * how often a file that hit rank 1 was actually gold.
 */
export function computeHistoricalPrecisionPriors(trainExamples, { beforeOofFold = null } = {}) {
  const examples = (trainExamples ?? []).filter((ex) => beforeOofFold === null
    || (ex.oofFold != null && ex.oofFold < beforeOofFold));
  const weights = commitViewWeights(groupCommitViews(examples));
  const rank1Total = new Map();
  const rank1Gold = new Map();
  for (const [index, ex] of examples.entries()) {
    const topPath = ex.stage1Order?.[0] ?? ex.v3Order?.[0];
    if (!topPath) continue;
    rank1Total.set(topPath, (rank1Total.get(topPath) ?? 0) + weights[index]);
    if (ex.positives?.includes(topPath)) {
      rank1Gold.set(topPath, (rank1Gold.get(topPath) ?? 0) + weights[index]);
    }
  }
  const priors = {};
  for (const path of [...rank1Total.keys()].sort(cmp)) {
    const tot = rank1Total.get(path);
    const gold = rank1Gold.get(path) ?? 0;
    priors[path] = round4((gold + 2) / (tot + 4));
  }
  return priors;
}

function inferFamilyCount(channels) {
  if (!channels) return 0;
  const fams = new Set();
  for (const [id, hit] of Object.entries(channels)) {
    if (!hit || !(hit.rank <= 25)) continue;
    const fam = CHANNEL_FAMILIES[id];
    if (fam) fams.add(fam);
  }
  return fams.size;
}

export function poolStatsForCandidates(cands) {
  const baseScores = cands.map((c) => Number(c.baseScore ?? c.v3Score ?? 0));
  const top1Base = baseScores.length ? Math.max(...baseScores) : 0;
  const s10 = stdTop10(baseScores);
  const denomStd = Math.max(1e-3, s10);
  const deltaMax = computeDeltaMax(baseScores);
  let maxBm25f = 1e-9;
  let maxCommitIr = 1e-9;
  let maxHyperWalk = 0.25;
  for (const c of cands) {
    const b = c.channels?.bm25f?.score ?? 0;
    const ci = c.channels?.commit_ir?.score ?? 0;
    const hw = c.channels?.commit_walk?.score ?? 0;
    if (b > maxBm25f) maxBm25f = b;
    if (ci > maxCommitIr) maxCommitIr = ci;
    if (hw > maxHyperWalk) maxHyperWalk = hw;
  }
  return { top1Base, denomStd, deltaMax, maxBm25f, maxCommitIr, maxHyperWalk };
}

export function buildFeatureVector(cand, poolStats, precisionPriors, recencyMap = null, commitCountMap = null) {
  const f = cand.features ?? {};
  const baseScore = Number(cand.baseScore ?? cand.v3Score ?? 0);
  const bm25fNorm = (cand.channels?.bm25f?.score ?? 0) / poolStats.maxBm25f;
  const ciScore = cand.channels?.commit_ir?.score ?? 0;
  const hwScore = cand.channels?.commit_walk?.score ?? 0;
  const histNorm = ciScore > 0 && hwScore > 0
    ? Math.min(1, 0.5 * (ciScore / poolStats.maxCommitIr + hwScore / poolStats.maxHyperWalk))
    : Math.min(1, Math.max(ciScore / poolStats.maxCommitIr, hwScore / poolStats.maxHyperWalk));
  const recency = clamp(0, 1, f.recency !== undefined ? f.recency : (recencyMap?.get(cand.path) ?? 0));
  const commitCount = Math.max(0, Number(f.commitCount ?? commitCountMap?.get(cand.path) ?? 0));
  const tier1 = f.tier1Anchor !== undefined
    ? (f.tier1Anchor ? 1 : 0)
    : ((cand.channels?.entity?.rank === 1 && (cand.channels?.entity?.score ?? 0) >= 1) ? 1 : 0);
  const symHit = f.symbolDirectHit !== undefined
    ? (f.symbolDirectHit ? 1 : 0)
    : (cand.channels?.entity ? 1 : 0);
  return {
    baseMarginToTop1: clamp(-4, 0, (baseScore - poolStats.top1Base) / poolStats.denomStd),
    familyConsensus: cand.familyConsensusCount ?? inferFamilyCount(cand.channels),
    bm25fVsHistBalance: clamp(-1, 1, bm25fNorm - histNorm),
    codeLsaScore: clamp(0, 1, cand.channels?.code_lsa?.score ?? 0),
    hyperWalk2Hop: clamp(0, 1, hwScore / poolStats.maxHyperWalk),
    grammarConf: clamp(0, 1, f.grammarConf ?? 0),
    keyConceptCoverage: clamp(0, 1, f.keyConceptCoverage ?? 0),
    kindPrior: clamp(0, 1.5, f.kindPrior ?? 1),
    churnNormalizedRecency: clamp(0, 1, recency / Math.sqrt(1 + commitCount / 10)),
    historicalPrecisionPrior: precisionPriors?.[cand.path] ?? 0.5,
    tier1Anchor: tier1,
    symbolDirectHit: symHit,
  };
}

/**
 * Fit `ResLambdaGAM` by cyclic coordinate boosting under top-heavy MRR `LambdaLoss`
 * weighted by asymmetric 3x downside `RiskLoss` over rolling-origin training folds.
 * Zero-initialized tables (`f_j === 0`), 120 rounds, lr = 0.06, L2 = 1.5 -> 0, 1e-4 quantized.
 */
export function fitMonotoneGam(examples, _calibration = null, {
  rounds = DEFAULT_RESIDUAL_ROUNDS,
  learningRate = DEFAULT_RESIDUAL_LR,
  l2 = DEFAULT_RESIDUAL_L2,
  priorTables = SHIPPED_GAM_PRIOR,
  recencyMap = null,
} = {}) {
  const trainExamples = examples.filter((ex) => ex.fold === 'train');
  const fitExamples = trainExamples.length ? trainExamples : examples;
  const precisionPriors = computeHistoricalPrecisionPriors(fitExamples);
  const reachability = reachabilitySummary(fitExamples);

  // Build each block's precision prior from completed blocks only.
  const hasOof = fitExamples.some((ex) => ex.oofFold !== null && ex.oofFold !== undefined);
  const foldPriors = new Map();
  if (hasOof) {
    for (const ex of fitExamples) {
      if (ex.oofFold != null && !foldPriors.has(ex.oofFold)) {
        foldPriors.set(ex.oofFold, computeHistoricalPrecisionPriors(fitExamples, { beforeOofFold: ex.oofFold }));
      }
    }
  }

  const tables = GAM_FEATURES.map((def) => {
    const src = priorTables?.[def.name];
    return Array.from({ length: def.bins }, (_, i) => round4(src?.[i] ?? 0));
  });

  if (rounds <= 0) {
    const emptyTables = Object.fromEntries(GAM_FEATURES.map((def, j) => [def.name, tables[j]]));
    return {
      version: 2,
      rounds,
      learningRate,
      l2,
      tables: emptyTables,
      precisionPriors,
      reachability,
    };
  }

  const candBins = [];
  const candBase = [];
  const candIsPos = [];
  const candQuery = [];
  const queries = [];

  const fitWeights = commitViewWeights(groupCommitViews(fitExamples));
  for (const [index, ex] of fitExamples.entries()) {
    const cands = reachableCandidates(ex);
    if (!cands.length) continue;
    let hasPos = false;
    let hasNeg = false;
    for (const c of cands) {
      if (c.label) hasPos = true;
      else hasNeg = true;
    }
    if (!hasPos || !hasNeg) continue;
    const pStats = poolStatsForCandidates(cands);
    const priors = ex.oofFold != null ? (foldPriors.get(ex.oofFold) ?? precisionPriors) : precisionPriors;
    const qId = queries.length;
    const cIds = [];
    const posCids = [];
    const negCids = [];
    for (const c of cands) {
      const fv = buildFeatureVector(c, pStats, priors, recencyMap);
      const bins = featurizeBins(fv);
      const cid = candBins.length;
      candBins.push(bins);
      candBase.push(Number(c.baseScore ?? c.v3Score ?? 0));
      candIsPos.push(c.label ? 1 : 0);
      candQuery.push(qId);
      cIds.push(cid);
      if (c.label) posCids.push(cid);
      else negCids.push(cid);
    }

    // Baseline reciprocal rank on S_base (fallback to v3Order if all baseScores equal)
    const baseSorted = [...cIds].sort((a, b) => candBase[b] - candBase[a] || a - b);
    let rrBase = 0;
    for (let r = 0; r < baseSorted.length; r += 1) {
      if (candIsPos[baseSorted[r]]) { rrBase = 1 / (r + 1); break; }
    }
    const pairs = [];
    for (const p of posCids) {
      for (const n of negCids) pairs.push([p, n]);
    }
    queries.push({ cIds, posCids, rrBase, deltaMax: pStats.deltaMax, pairs, weight: fitWeights[index] });
  }

  const numCands = candBins.length;
  const F = GAM_FEATURES.length;
  const flatBins = new Int32Array(numCands * F);
  const rawRes = new Float64Array(numCands);
  const fnCap = new Float64Array(numCands);
  for (const q of queries) for (const cid of q.cIds) fnCap[cid] = GAM_FUNCTION_SHARE * q.deltaMax;
  const curScores = new Float64Array(numCands);

  for (let i = 0; i < numCands; i += 1) {
    let s = 0;
    const b = candBins[i];
    for (let j = 0; j < F; j += 1) {
      flatBins[i * F + j] = b[j];
      s += clamp(-fnCap[i], fnCap[i], tables[j][b[j]]);
    }
    rawRes[i] = s;
  }
  for (const q of queries) {
    for (const cid of q.cIds) {
      curScores[cid] = candBase[cid] + clamp(-q.deltaMax, q.deltaMax, rawRes[cid]);
    }
  }

  const ranks = new Int32Array(numCands);
  const queryPairWeights = queries.map((q) => new Float64Array(q.pairs.length));

  const recomputeLambdaWeights = () => {
    for (let qi = 0; qi < queries.length; qi += 1) {
      const q = queries[qi];
      const order = [...q.cIds].sort((a, b) => curScores[b] - curScores[a] || a - b);
      let rrCur = 0;
      for (let r = 0; r < order.length; r += 1) {
        const cid = order[r];
        ranks[cid] = r + 1;
        if (rrCur === 0 && candIsPos[cid]) rrCur = 1 / (r + 1);
      }
      const rhoRisk = 1 + 3.0 * Math.max(0, q.rrBase - rrCur);
      const normP = q.weight * rhoRisk / Math.max(1, q.posCids.length);
      const pw = queryPairWeights[qi];
      for (let k = 0; k < q.pairs.length; k += 1) {
        const [p, n] = q.pairs[k];
        const rp = ranks[p];
        const rn = ranks[n];
        const dMrr = Math.abs(1 / rp - 1 / rn);
        const dDcg = Math.abs(1 / Math.log2(1 + rp) - 1 / Math.log2(1 + rn));
        pw[k] = (dMrr + 0.15 * dDcg) * normP;
      }
    }
  };

  if (queries.length > 0) {
    const effL2 = l2 * Math.max(1, queries.reduce((sum, query) => sum + query.weight, 0) / 20);
    for (let round = 0; round < rounds; round += 1) {
      if (round % 5 === 0) recomputeLambdaWeights();
      for (let j = 0; j < F; j += 1) {
        const def = GAM_FEATURES[j];
        const tbl = tables[j];
        const grad = new Float64Array(def.bins);
        const hess = new Float64Array(def.bins);
        const counts = new Float64Array(def.bins);

        for (let qi = 0; qi < queries.length; qi += 1) {
          const pairs = queries[qi].pairs;
          const pw = queryPairWeights[qi];
          for (let k = 0; k < pairs.length; k += 1) {
            const p = pairs[k][0];
            const n = pairs[k][1];
            const bp = flatBins[p * F + j];
            const bn = flatBins[n * F + j];
            if (bp === bn) continue;
            const w = pw[k];
            const diff = clamp(-20, 20, curScores[p] - curScores[n]);
            const sigNeg = 1 / (1 + Math.exp(diff));
            const g = w * sigNeg;
            const h = g * (1 - sigNeg);
            grad[bp] -= g;
            grad[bn] += g;
            hess[bp] += h;
            hess[bn] += h;
            counts[bp] += w;
            counts[bn] += w;
          }
        }

        const nextTbl = new Array(def.bins);
        const weights = new Array(def.bins);
        for (let b = 0; b < def.bins; b += 1) {
          const reg = effL2 * tbl[b]; // L2 pulls toward 0.0
          const step = -learningRate * (grad[b] + reg) / (hess[b] + effL2 + 1e-6);
          nextTbl[b] = tbl[b] + step;
          weights[b] = counts[b] + effL2;
        }
        const projected = projectMonotone(nextTbl, weights, def.monotone);
        for (let i = 0; i < numCands; i += 1) {
          const b = flatBins[i * F + j];
          const cp = fnCap[i];
          const delta = clamp(-cp, cp, projected[b]) - clamp(-cp, cp, tbl[b]);
          if (delta !== 0) {
            rawRes[i] += delta;
            const dm = queries[candQuery[i]].deltaMax;
            curScores[i] = candBase[i] + clamp(-dm, dm, rawRes[i]);
          }
        }
        tables[j] = projected;
      }
    }
  }

  const featureTables = {};
  for (let j = 0; j < F; j += 1) featureTables[GAM_FEATURES[j].name] = tables[j];

  return {
    version: 2,
    rounds,
    learningRate,
    l2,
    tables: featureTables,
    precisionPriors,
    reachability,
  };
}

export function scoreGamCandidate(features, model, deltaMax = Infinity) {
  const cap = GAM_FUNCTION_SHARE * deltaMax;
  const bins = featurizeBins(features);
  let score = 0;
  const contributions = [];
  for (let j = 0; j < GAM_FEATURES.length; j += 1) {
    const name = GAM_FEATURES[j].name;
    const bin = bins[j];
    const value = model?.tables?.[name]?.[bin] ?? SHIPPED_GAM_PRIOR[name]?.[bin] ?? 0;
    const served = clamp(-cap, cap, value);
    score += served;
    contributions.push({ feature: name, bin, value: round4(value), applied: round4(served) });
  }
  return { score: round6(score), contributions };
}

export function scoreResLambdaCandidate(baseScore, features, model, { deltaMax = 0.25, eta = 1 } = {}) {
  const { score: rawResidual, contributions } = scoreGamCandidate(features, model, deltaMax);
  const residualDelta = round6(clamp(-deltaMax, deltaMax, rawResidual));
  const finalScore = round6(baseScore + eta * residualDelta);
  return { score: finalScore, baseScore: round6(baseScore), residualDelta, eta, contributions };
}

/** The stage-1 and v3 reference orders and the zero-shrinkage residual of every example, scored by `model`. */
function prepareGamExamples(examples, model, recencyMap) {
  return examples.map((ex) => {
    const baseOrder = ex.stage1Order ?? ex.v3Order ?? [];
    const v3Order = ex.v3Order ?? baseOrder;
    const pool = (ex.candidates ?? []).filter((c) => c.inStage1 !== false && c.inV3Pool !== false);
    const pStats = poolStatsForCandidates(pool);
    const scoredZero = pool.map((c) => {
      const fv = buildFeatureVector(c, pStats, model.precisionPriors, recencyMap);
      const baseScore = Number(c.baseScore ?? c.v3Score ?? 0);
      const res = scoreResLambdaCandidate(baseScore, fv, model, { deltaMax: pStats.deltaMax, eta: 1 });
      return { path: c.path, baseScore, residualDelta: res.residualDelta, tier1: fv.tier1Anchor === 1 };
    });
    return {
      ex,
      scoredZero,
      baseRR: reciprocalRank(baseOrder, ex.positives),
      v3RR: reciprocalRank(v3Order, ex.positives),
      baseR10: recallAtK(baseOrder, ex.positives, 10),
    };
  });
}

/**
 * Guarded tiered shrinkage adoption check over the holdout and the `rolling` fits
 * (`rollingOriginSplits`, each paired with the model fit on the folds before it).
 */
export function evaluateGamAdoption(examples, model, _calibration = null, {
  recencyMap = null,
  eta = null,
  etaGrid = SHRINKAGE_ETA,
  rolling = [],
} = {}) {
  const holdout = examples.filter((ex) => ex.fold === 'holdout');
  const holdoutCommits = groupCommitViews(holdout).length;
  if (holdoutCommits < 5) {
    return {
      adopted: 0,
      eta: 0,
      holdoutCount: holdoutCommits,
      holdoutViews: holdout.length,
      meanV3Mrr: 0,
      meanGamMrr: 0,
      deltaMrrMean: 0,
      deltaMrrLower95: 0,
      deltaR10Mean: 0,
      deltaR10Lower95: 0,
      regressionRate: 0,
      severeDropRate: 0,
      reason: 'insufficient-holdout',
    };
  }

  const judged = [...rolling.map((fit) => ({ examples: fit.evaluate, model: fit.model })), { examples: holdout, model }];
  const prepped = judged.flatMap((part) => prepareGamExamples(part.examples, part.model, recencyMap));
  return evaluateShrinkageGrid(judged.flatMap((part) => part.examples), prepped, { eta, etaGrid, holdoutCommits });
}

/** Read persisted GAM + adoption status from SQLite learning_state. */
export async function readRankerState(root, { mode = 'v4' } = {}) {
  if (!root) return null;
  const keys = mode === 'v5'
    ? [RANKER_V5_STATE_KEY, RANKER_V5_ADOPTION_KEY, RANKER_STATE_KEY, RANKER_ADOPTION_KEY, FILE_RECENCY_KEY, FAMILY_WEIGHTS_V5_KEY]
    : [RANKER_STATE_KEY, RANKER_ADOPTION_KEY, FILE_RECENCY_KEY];
  const placeholders = keys.map(() => '?').join(', ');
  const { rows, error } = await readSqliteRows(
    root,
    `select key, value from learning_state where key in (${placeholders})`,
    keys,
    { legacySql: null },
  );
  if (error || !rows?.length) return null;
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const useV5 = mode === 'v5' && (byKey.has(RANKER_V5_STATE_KEY) || byKey.has(RANKER_V5_ADOPTION_KEY));
  const rawAdoption = useV5 ? byKey.get(RANKER_V5_ADOPTION_KEY) : byKey.get(RANKER_ADOPTION_KEY);
  const rawModel = useV5 ? byKey.get(RANKER_V5_STATE_KEY) : byKey.get(RANKER_STATE_KEY);
  try {
    const adoption = rawAdoption ? JSON.parse(rawAdoption) : null;
    const model = rawModel ? JSON.parse(rawModel) : null;
    if (!adoption && !model) return null;
    const { recencyMap, commitCountMap } = parseFileRecencySummary(byKey.get(FILE_RECENCY_KEY));
    return {
      adopted: adoption ? (adoption.adopted === 1 || adoption.adopted === true) : false,
      adoption,
      model,
      familyWeights: useV5 && byKey.get(FAMILY_WEIGHTS_V5_KEY)
        ? servedFamilyWeights(JSON.parse(byKey.get(FAMILY_WEIGHTS_V5_KEY)))
        : null,
      recencyMap,
      commitCountMap,
      mode: useV5 ? 'v5' : 'v4',
    };
  } catch {
    return null;
  }
}

export function fitModeLearning(examples, { mode = 'v4' } = {}) {
  const calibrationFolds = [];
  const causalFolds = [];
  const calibration = fitChannelCalibration(examples, { rolling: calibrationFolds, causal: causalFolds });
  const calAdoption = evaluateCalibrationAdoption(examples, calibration, { rolling: calibrationFolds });
  const familyTune = mode === 'v5'
    ? tuneFamilyWeights(examples)
    : { familyWeights: { ...DEFAULT_FAMILY_WEIGHTS }, alphaMix: 0, adopted: 0, reason: 'not-applicable' };
  const ranker = fitMonotoneGam(examples, calibration);
  const rankerFolds = rollingOriginSplits(examples).map((split) => ({ ...split, model: fitMonotoneGam(split.fit) }));
  const adoption = servedRankerAdoption(
    evaluateGamAdoption(examples, ranker, calibration, { rolling: rankerFolds }),
    { mode, calibrationAdopted: calAdoption.adopted },
  );
  const verdict = assessConfidence(causalPooledViews({
    folds: causalFolds,
    rolling: calibrationFolds,
    holdout: examples.filter((ex) => ex.fold === 'holdout'),
    calibration,
  }));
  const { stats } = verdict;
  const conformal = {
    ...verdict.conformal,
    version: CONFORMAL_EVIDENCE_VERSION,
    top1Ece: stats.top1?.debiased ?? null,
    candidateEce: stats.candidates?.debiased ?? null,
    cord: calibration.cord,
    empirical: verdict.empirical.total > 0 ? verdict.empirical : null,
    evidence: { pass: verdict.pass, reasons: verdict.reasons, ...stats },
  };
  const summary = {
    ...adoption,
    calAdopted: calAdoption.adopted,
    holdoutEce: calibration.metrics.holdoutEce,
    holdoutTop1Ece: calibration.metrics.holdoutTop1Ece,
    conformalTau: conformal.tau,
    conformalCoverage: conformal.empirical?.coverage ?? null,
    conformalActive: hasConformalEvidence(conformal),
    conformalEvaluationCommits: conformal.empirical?.total ?? 0,
    conformalCalibrationCommits: conformal.sampleCount,
    conformalPooledCommits: stats.commits,
  };
  const causal = { calibration, ranker };
  const plan = servedRefitPlan({
    rankerAdopted: adoption.adopted,
    calibrationAdopted: calAdoption.adopted,
    confidenceServed: summary.conformalActive,
  });
  const served = servedModels(examples, causal, plan, {
    fitCalibration: (joined) => fitChannelCalibration(joined),
    fitRanker: (joined) => fitMonotoneGam(joined),
  });
  return { ...served, calAdoption, conformal, summary, familyTune, causal };
}

/**
 * Orchestrate mode-isolated (`v4` & `v5`) training-set construction, calibrated fusion,
 * and guarded ResLambdaGAM fitting inside `reindex()` under the 25-commit refit gate (ADR-275).
 */
export function fitAndPersistLearning(db, {
  root = null,
  commitRecords = [],
  ftsRows = [],
  files = [],
  symbols = [],
  edges = [],
  symbolEdges = null,
  hitsMap = null,
  minNewCommits = REFIT_MIN_COMMITS,
  force = false,
  conceptInputs = null,
  embedding = null,
} = {}) {
  const lastMeta = readLearningState(db, 'training_meta');
  const gate = shouldRefitModels(lastMeta, commitRecords, {
    minNewCommits, force, expectedVersion: LEARNING_VERSION,
  });
  if (!gate.refit) {
    const prevAdoptV5 = readLearningState(db, RANKER_V5_ADOPTION_KEY);
    const prevAdopt = prevAdoptV5 ?? readLearningState(db, RANKER_ADOPTION_KEY);
    const prevCalAdopt = readLearningState(db, CALIBRATION_ADOPTION_KEY);
    return {
      reused: true,
      reason: gate.reason,
      adopted: prevAdopt?.adopted ?? 0,
      calAdopted: prevCalAdopt?.adopted ?? 0,
      eta: prevAdopt?.eta ?? 0,
      familyWeights: servedFamilyWeights(readLearningState(db, FAMILY_WEIGHTS_V5_KEY)),
      holdoutEce: prevAdopt?.holdoutEce ?? null,
      deltaMrrLower95: prevAdopt?.deltaMrrLower95 ?? null,
      regressionRate: prevAdopt?.regressionRate ?? null,
    };
  }

  const built = buildTrainingSet({
    root,
    commitRecords,
    ftsRows,
    files,
    symbols,
    edges,
    symbolEdges,
    hitsMap,
    lastState: lastMeta,
    minNewCommits,
    force: true,
    mode: 'both',
    conceptInputs,
    embedding,
  });

  const v4 = fitModeLearning(built.examplesV4, { mode: 'v4' });
  const v5 = fitModeLearning(built.examplesV5, { mode: 'v5' });

  writeLearningState(db, 'training_meta', built.state);
  writeLearningState(db, FILE_RECENCY_KEY, buildFileRecencySummary(commitRecords, root));
  writeLearningState(db, CALIBRATION_STATE_KEY, v4.calibration);
  writeLearningState(db, CALIBRATION_ADOPTION_KEY, v4.calAdoption);
  writeLearningState(db, RANKER_STATE_KEY, v4.ranker);
  writeLearningState(db, RANKER_ADOPTION_KEY, v4.summary);
  writeLearningState(db, CONFORMAL_STATE_KEY, v4.conformal);

  writeLearningState(db, CALIBRATION_V5_STATE_KEY, v5.calibration);
  writeLearningState(db, CALIBRATION_V5_ADOPTION_KEY, v5.calAdoption);
  writeLearningState(db, RANKER_V5_STATE_KEY, v5.ranker);
  writeLearningState(db, RANKER_V5_ADOPTION_KEY, v5.summary);
  writeLearningState(db, CONFORMAL_V5_STATE_KEY, v5.conformal);
  writeLearningState(db, FAMILY_WEIGHTS_V5_KEY, v5.familyTune);

  return {
    reused: false,
    familyWeights: servedFamilyWeights(v5.familyTune),
    calAdoption: v4.calAdoption,
    v4: v4.summary,
    v5: v5.summary,
    ...v5.summary,
  };
}

/** Apply adopted `ResLambdaGAM` bounded residual over stage-1 fused candidates in `rankMapV2`. */
export function applyGamRanker(candidates, {
  rankerModel,
  eta = 1,
  lists = [],
  phaseContribs = null,
  entities = null,
  grammarConfMap = null,
  recencyMap = null,
  commitCountMap = null,
  qTermsCount = 0,
  docTokensByPath = null,
  queryTerms = null,
  termWeights = null,
  decisions = null,
  intent = 'default',
  root = null,
  kindPriorFn = null,
} = {}) {
  if (!candidates.length) return [];
  const entityMap = new Map((entities?.candidates ?? []).map((c) => [c.path, c]));
  const anchorSet = new Set();
  for (const [path, hits] of entities?.anchors ?? []) {
    if (hits?.some((h) => h.kind === 'symbol' || h.kind === 'qualified-symbol')) anchorSet.add(path);
  }

  const chMap = new Map();
  for (const { id, items = [] } of lists ?? []) {
    if (!id) continue;
    for (let i = 0; i < items.length; i += 1) {
      const p = items[i]?.path;
      if (!p) continue;
      let rec = chMap.get(p);
      if (!rec) { rec = {}; chMap.set(p, rec); }
      if (!rec[id]) rec[id] = { rank: i + 1, score: Number(items[i]?.score ?? 0) };
    }
  }

  const baseScores = candidates.map((row) => Number(row.rank ?? 0));
  const top1Base = Math.max(...baseScores);
  const s10 = stdTop10(baseScores);
  const denomStd = Math.max(1e-3, s10);
  const deltaMax = computeDeltaMax(baseScores);
  let maxBm25f = 1e-9;
  let maxCommitIr = 1e-9;
  let maxHyperWalk = 0.25;
  for (const row of candidates) {
    const ch = chMap.get(row.path);
    if ((ch?.bm25f?.score ?? 0) > maxBm25f) maxBm25f = ch.bm25f.score;
    if ((ch?.commit_ir?.score ?? 0) > maxCommitIr) maxCommitIr = ch.commit_ir.score;
    if ((ch?.commit_walk?.score ?? 0) > maxHyperWalk) maxHyperWalk = ch.commit_walk.score;
  }
  const pStats = { top1Base, denomStd, deltaMax, maxBm25f, maxCommitIr, maxHyperWalk };
  const qTokenList = Array.isArray(queryTerms) ? queryTerms : [...(queryTerms ?? [])];

  return candidates.map((row) => {
    const ch = chMap.get(row.path) ?? {};
    const ent = entityMap.get(row.path);
    const pInfo = phaseContribs?.get(row.path);
    const docToks = docTokensByPath?.get(row.path);
    let cov = 0;
    if (docToks && qTokenList.length) {
      let wSum = 0;
      let hitW = 0;
      for (const t of qTokenList) {
        const w = termWeights?.get(t) ?? 1;
        wSum += w;
        if (docToks.has(t)) hitW += w;
      }
      cov = wSum > 0 ? round6(hitW / wSum) : 0;
    } else if (docToks && qTermsCount > 0) {
      cov = [...(queryTerms ?? [])].filter((t) => docToks.has(t)).length / qTermsCount;
    }
    const cand = {
      path: row.path,
      baseScore: row.rank ?? 0,
      familyConsensusCount: pInfo?.familyConsensusCount ?? inferFamilyCount(ch),
      channels: ch,
      features: {
        tier1Anchor: ent?.tier === 1 ? 1 : 0,
        symbolDirectHit: anchorSet.has(row.path) ? 1 : 0,
        kindPrior: kindPriorFn
          ? kindPriorFn(row.path, intent, isTestPath(row.path, root), decisions?.get(row.path))
          : 1,
        grammarConf: grammarConfMap?.get(row.path) ?? 0,
        recency: recencyMap?.get(row.path) ?? 0,
        commitCount: commitCountMap?.get(row.path) ?? 0,
        keyConceptCoverage: cov,
      },
    };
    const fv = buildFeatureVector(cand, pStats, rankerModel?.precisionPriors, recencyMap, commitCountMap);
    const res = scoreResLambdaCandidate(Number(row.rank ?? 0), fv, rankerModel, { deltaMax, eta });
    return {
      ...row,
      rank: res.score,
      baseScore: res.baseScore,
      residualDelta: res.residualDelta,
      eta: res.eta,
      gamScore: res.score,
      gamContribs: res.contributions,
    };
  }).sort((a, b) => b.rank - a.rank || cmp(a.path, b.path));
}

/**
 * Load training inputs from `db` unless `< 25` new commits have landed (and `force` is unset) or
 * `commitRecords.length < 8`: then `result` is the stored adoption, or null, and `inputs` is null.
 */
export function prepareLearningFromDb(db, {
  root = null,
  commitRecords = null,
  minNewCommits = REFIT_MIN_COMMITS,
  force = false,
} = {}) {
  let records = commitRecords;
  if (!Array.isArray(records)) {
    try {
      const row = db.prepare("select value from meta where key = 'commit_ir_records'").get();
      records = row ? JSON.parse(row.value) : [];
    } catch {
      records = [];
    }
  }
  if (!Array.isArray(records) || records.length < 8) return { result: null, inputs: null };

  const lastMeta = readLearningState(db, 'training_meta');
  const gate = shouldRefitModels(lastMeta, records, {
    minNewCommits, force, expectedVersion: LEARNING_VERSION,
  });
  if (!gate.refit) {
    const prevAdopt = readLearningState(db, RANKER_V5_ADOPTION_KEY) ?? readLearningState(db, RANKER_ADOPTION_KEY);
    return { result: prevAdopt ? { reused: true, reason: gate.reason, ...prevAdopt } : null, inputs: null };
  }

  let ftsRows = [];
  try {
    ftsRows = db.prepare(
      `select f.kind, substr(n.key, 6) as ref, ${BM25F_FIELDS.map((f) => `f.${f}`).join(', ')}
       from fts f join nodes n on n.id = f.node_id
       order by f.kind, ref, f.rowid`,
    ).all();
  } catch {
    try {
      ftsRows = db.prepare(
        `select f.kind, substr(n.key, 6) as ref, ${V3_BM25F_FIELDS.map((f) => `f.${f}`).join(', ')}
         from fts f join nodes n on n.id = f.node_id
         order by f.kind, ref, f.rowid`,
      ).all();
    } catch {
      return { result: null, inputs: null };
    }
  }
  const files = db.prepare(
    "select path, bytes, json_extract(props, '$.lines') as lines, json_extract(props, '$.decision') as decision from sources where kind = 'blob' order by path",
  ).all();
  const symbols = db.prepare(
    `select s.path, n.name, n.line, json_extract(n.props, '$.exported') as exported
     from nodes n join sources s on s.id = n.source_id
     where s.kind = 'blob' and n.kind = 'symbol'
     order by s.path, n.line, n.name`,
  ).all();
  const edges = db.prepare(
    `select substr(ns.key, 6) as src, e.dst_key as dst, e.kind, e.weight
     from edges e join nodes ns on ns.id = e.src_id
     where coalesce(e.props, '') = ''
     order by src, e.kind, e.dst_key`,
  ).all();
  const symbolEdges = db.prepare(
    `select src.key as src, e.kind, e.dst_key as dst, s.path
     from edges e join nodes src on src.id = e.src_id join sources s on s.id = e.owner_source_id
     where e.props is not null and e.props != ''
     order by src, dst, e.kind`,
  ).all();
  const hitsMap = new Map();
  try {
    for (const r of db.prepare('select path, hub, authority from file_hits order by path').all()) {
      hitsMap.set(r.path, { hub: r.hub, authority: r.authority });
    }
  } catch { /* hits optional */ }

  return {
    result: null,
    inputs: {
      root,
      commitRecords: records,
      ftsRows,
      files,
      symbols,
      edges,
      symbolEdges,
      hitsMap,
      conceptInputs: readConceptInputs(db),
      minNewCommits,
      force: true,
    },
  };
}

/** Load the inputs and fit in one step; the encoder is not run, so the embedding channel stays untrained. */
export function syncLearningFromDb(db, options = {}) {
  const { result, inputs } = prepareLearningFromDb(db, options);
  return inputs ? fitAndPersistLearning(db, inputs) : result;
}

export { fuseCalibratedChannels };
