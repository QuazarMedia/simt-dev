import { cmp } from '../util/sort.mjs';
import { readSqliteRows } from './persist.mjs';
import { computeQppMetrics, fuseQppChannels } from './qpp.mjs';
import { pairedBootstrapLower95, recallAtK, reciprocalRank } from './ranker-guard.mjs';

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

const PROB_MIN = 1e-4;
const PROB_MAX = 1 - 1e-4;
const CORR_SECONDARY_DAMP = 0.5;
const MARGIN_GAMMA = 1.5;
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
  translation: 0.45,
  code_lsa: 0.75,
  coupling: 0.15,
  embedding: 1.5,
});
const V4_DEFAULT_MAX_PHI = Object.freeze({
  pagerank: 1.0,
  directional: 1.0,
  commit_walk: 1.0,
  translation: 1.15,
  code_lsa: 1.25,
  ccae: 1.0,
  coupling: 1.0,
});
const round4 = (v) => Math.round(v * 1e4) / 1e4;
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clampProb = (p) => Math.min(PROB_MAX, Math.max(PROB_MIN, p));
const clamp01 = (v) => Math.min(1, Math.max(0, v));

const CHANNEL_FAMILIES = Object.freeze({
  entity: 'lex',
  bm25f: 'lex',
  stem: 'lex',
  ccae: 'lex',
  commit_ir: 'hist',
  commit_walk: 'hist',
  hyper_walk: 'hist',
  translation: 'sem',
  code_lsa: 'sem',
  embedding: 'sem',
  resolver: 'graph',
  directional: 'graph',
  pagerank: 'graph',
  coupling: 'graph',
});

export function logit(p) {
  const c = clampProb(p);
  return Math.log(c / (1 - c));
}

export function sigmoid(z) {
  if (z >= 30) return PROB_MAX;
  if (z <= -30) return PROB_MIN;
  return clampProb(1 / (1 + Math.exp(-z)));
}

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

export function expectedCalibrationError(probs, labels, numBins = 10) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return 0;
  const binCount = Array.from({ length: numBins }, () => 0);
  const binProbSum = Array.from({ length: numBins }, () => 0);
  const binLabelSum = Array.from({ length: numBins }, () => 0);
  for (let i = 0; i < n; i += 1) {
    const p = clampProb(probs[i]);
    const idx = Math.min(numBins - 1, Math.floor(p * numBins));
    binCount[idx] += 1;
    binProbSum[idx] += p;
    binLabelSum[idx] += labels[i] ? 1 : 0;
  }
  let ece = 0;
  for (let b = 0; b < numBins; b += 1) {
    if (binCount[b] === 0) continue;
    ece += (binCount[b] / n) * Math.abs((binProbSum[b] / binCount[b]) - (binLabelSum[b] / binCount[b]));
  }
  return round6(ece);
}

export function binaryLogLoss(probs, labels) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return 0;
  let loss = 0;
  for (let i = 0; i < n; i += 1) {
    const p = clampProb(probs[i]);
    loss -= labels[i] ? Math.log(p) : Math.log(1 - p);
  }
  return round6(loss / n);
}

function stdDev(arr) {
  if (arr.length < 2) return 0;
  let sum = 0;
  for (const v of arr) sum += v;
  const mean = sum / arr.length;
  let sq = 0;
  for (const v of arr) sq += (v - mean) ** 2;
  return Math.sqrt(sq / arr.length);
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

/**
 * Extract 6 ZAEC/margin top-1 uncertainty features from descending-sorted candidates:
 * [margin_1_2, peakedness(1 - H10/ln(10)), famConsensus/4, tier1Anchor, bm25fTop1Margin, logPoolSizeNorm].
 */
export function extractTop1Features(sortedCandidates) {
  if (!sortedCandidates?.length) return [0, 0, 0, 0, 0, 0];
  const scoreOf = (c) => Number(c?.score ?? c?.baseScore ?? c?.rank ?? 0);
  const s1 = scoreOf(sortedCandidates[0]);
  const s2 = sortedCandidates.length > 1 ? scoreOf(sortedCandidates[1]) : s1;
  const top10 = sortedCandidates.slice(0, 10).map(scoreOf);
  const sStd = stdDev(top10);
  const x1 = Math.min(8, Math.max(0, (s1 - s2) / Math.max(0.1, sStd)));

  let x2 = 1;
  if (top10.length > 1) {
    const temp = Math.max(0.25, sStd);
    const maxS = top10[0];
    const exps = top10.map((s) => Math.exp(Math.max(-30, (s - maxS) / temp)));
    const denom = exps.reduce((a, b) => a + b, 0) || 1;
    let ent = 0;
    for (const e of exps) {
      const q = e / denom;
      if (q > 1e-12) ent -= q * Math.log(q);
    }
    x2 = Math.max(0, Math.min(1, 1 - ent / Math.LN10));
  }

  const top = sortedCandidates[0];
  const famCount = top.familyCount ?? inferFamilyCount(top.channels);
  const x3 = Math.min(1, Math.max(0, famCount / 4));
  const x4 = top.tier1Anchor ? 1 : 0;
  const b1 = Number(top.bm25fScore ?? top.channels?.bm25f?.score ?? 0);
  const b2 = sortedCandidates.length > 1
    ? Number(sortedCandidates[1].bm25fScore ?? sortedCandidates[1].channels?.bm25f?.score ?? 0)
    : 0;
  const x5 = b1 > 0 ? Math.min(1, Math.max(0, (b1 - Math.max(0, b2)) / Math.max(1, b1))) : 0;
  const x6 = Math.min(1, Math.max(0, Math.log1p(sortedCandidates.length) / Math.log1p(200)));
  return [round6(x1), round6(x2), round6(x3), x4, round6(x5), round6(x6)];
}

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col += 1) {
    let piv = col;
    for (let r = col + 1; r < n; r += 1) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (piv !== col) [M[col], M[piv]] = [M[piv], M[col]];
    const diag = M[col][col];
    if (Math.abs(diag) < 1e-12) continue;
    for (let j = col; j <= n; j += 1) M[col][j] /= diag;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j += 1) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

function runWeightedIrls(oofRows, { l2 = 0.5, maxIter = 40 } = {}) {
  const D = 7;
  const w = new Array(D).fill(0);
  if (!oofRows?.length) return w;

  let wPos = 0;
  let wTot = 0;
  for (const r of oofRows) {
    const wt = r.weight ?? 1;
    wTot += wt;
    if (r.y) wPos += wt;
  }
  w[0] = logit((wPos + 1) / (wTot + 2));

  for (let iter = 0; iter < maxIter; iter += 1) {
    const g = w.map((val, idx) => (idx === 0 ? 1e-4 * val : l2 * val));
    const H = Array.from({ length: D }, (_, a) =>
      Array.from({ length: D }, (__, b) => (a === b ? (a === 0 ? 1e-4 : l2) : 0)));
    for (const row of oofRows) {
      const rw = row.weight ?? 1;
      const xv = [1, row.x[0] ?? 0, row.x[1] ?? 0, row.x[2] ?? 0, row.x[3] ?? 0, row.x[4] ?? 0, row.x[5] ?? 0];
      let z = 0;
      for (let a = 0; a < D; a += 1) z += w[a] * xv[a];
      const p = sigmoid(z);
      const err = rw * (p - (row.y ? 1 : 0));
      const wt = rw * Math.max(1e-6, p * (1 - p));
      for (let a = 0; a < D; a += 1) {
        g[a] += err * xv[a];
        for (let b = 0; b < D; b += 1) H[a][b] += wt * xv[a] * xv[b];
      }
    }
    const step = solveLinear(H, g.map((v) => -v));
    let maxStep = 0;
    for (let a = 0; a < D; a += 1) {
      if (!Number.isFinite(step[a])) continue;
      const d = Math.max(-2, Math.min(2, step[a]));
      w[a] += d;
      if (Math.abs(d) > maxStep) maxStep = Math.abs(d);
    }
    if (maxStep < 1e-7) break;
  }
  return w.map(round6);
}

/** Regularized 7-parameter logistic (Platt-Margin) calibrator via 40-iter weighted IRLS Newton-Raphson. */
export function fitPlattMarginLogistic(oofRows, { l2 = null, maxIter = 40 } = {}) {
  if (!oofRows?.length) return [0, 0, 0, 0, 0, 0, 0];
  let chosenL2 = l2;
  if (chosenL2 === null) {
    if (oofRows.length < 12) {
      chosenL2 = 0.5;
    } else {
      const hasFolds = oofRows.some((r) => r.oofFold != null);
      const maxFold = hasFolds ? Math.max(...oofRows.map((r) => r.oofFold ?? -1)) : -1;
      const splitIdx = Math.max(6, Math.floor(oofRows.length * 0.75));
      const trRows = hasFolds ? oofRows.filter((r) => (r.oofFold ?? -1) < maxFold) : oofRows.slice(0, splitIdx);
      const vaRows = hasFolds ? oofRows.filter((r) => (r.oofFold ?? -1) === maxFold) : oofRows.slice(splitIdx);
      if (trRows.length >= 6 && vaRows.length >= 4) {
        chosenL2 = 0.5;
        let bestLoss = Infinity;
        for (const candL2 of [0.25, 0.5, 1.0, 2.0, 4.0]) {
          const wCand = runWeightedIrls(trRows, { l2: candL2, maxIter });
          let loss = 0;
          let wSum = 0;
          for (const row of vaRows) {
            const rw = row.weight ?? 1;
            const p = clampProb(predictTop1Cord(wCand, row.x));
            loss -= rw * (row.y ? Math.log(p) : Math.log(1 - p));
            wSum += rw;
          }
          const avgLoss = wSum > 0 ? loss / wSum : loss;
          if (avgLoss < bestLoss - 1e-7) {
            bestLoss = avgLoss;
            chosenL2 = candL2;
          }
        }
      } else {
        chosenL2 = 0.5;
      }
    }
  }
  return runWeightedIrls(oofRows, { l2: chosenL2, maxIter });
}

function evalCordLogit(weights, features) {
  let z = weights[0] ?? 0;
  for (let i = 1; i < weights.length; i += 1) {
    z += weights[i] * (features?.[i - 1] ?? 0);
  }
  return z;
}

export function predictTop1Cord(weights, features) {
  if (!Array.isArray(weights) || weights.length < 5) return 0.5;
  return sigmoid(evalCordLogit(weights, features));
}

function recalibrateRecentBlock(oofRows, baseWeights) {
  if (!oofRows?.length || oofRows.length < 10) return { weights: baseWeights, meta: null };
  const hasFolds = oofRows.some((r) => r.oofFold != null);
  const maxFold = hasFolds ? Math.max(...oofRows.map((r) => r.oofFold ?? -1)) : -1;
  let recentRows = hasFolds ? oofRows.filter((r) => r.oofFold === maxFold) : [];
  if (recentRows.length < 6) {
    const start = Math.max(0, oofRows.length - Math.max(8, Math.floor(oofRows.length * 0.28)));
    recentRows = oofRows.slice(start);
  }
  if (recentRows.length < 6) return { weights: baseWeights, meta: null };

  let wPos = 0;
  let wTot = 0;
  for (const r of oofRows) {
    const rw = r.weight ?? 1;
    wTot += rw;
    if (r.y) wPos += rw;
  }
  const priorHitRate = wTot > 0 ? wPos / wTot : 0.5;
  const zs = recentRows.map((r) => evalCordLogit(baseWeights, r.x));
  const zMean = zs.reduce((s, z) => s + z, 0) / zs.length;

  // Empirical-Bayes recent-block recalibration: fit deltaIntercept + temp on recent OOF rows
  // with light shrinkage toward priorHitRate only when recentCount < 20.
  let a = 0;
  let b = 1;
  const ebWeight = recentRows.length < 20 ? 1.5 : 0.25;
  const l2A = 0.15;
  const l2B = 2.0;
  for (let iter = 0; iter < 15; iter += 1) {
    let g0 = l2A * a;
    let g1 = l2B * (b - 1);
    let h00 = l2A;
    let h01 = 0;
    let h11 = l2B;
    for (let i = 0; i < recentRows.length; i += 1) {
      const z = zs[i];
      const y = recentRows[i].y ? 1 : 0;
      const p = sigmoid(a + b * z);
      const err = p - y;
      const wt = Math.max(1e-6, p * (1 - p));
      g0 += err;
      g1 += err * z;
      h00 += wt;
      h01 += wt * z;
      h11 += wt * z * z;
    }
    const pEb = sigmoid(a + b * zMean);
    const errEb = ebWeight * (pEb - priorHitRate);
    const wtEb = ebWeight * Math.max(1e-6, pEb * (1 - pEb));
    g0 += errEb;
    g1 += errEb * zMean;
    h00 += wtEb;
    h01 += wtEb * zMean;
    h11 += wtEb * zMean * zMean;

    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-12) break;
    const da = Math.max(-1.5, Math.min(1.5, -(h11 * g0 - h01 * g1) / det));
    const db = Math.max(-0.5, Math.min(0.5, -(-h01 * g0 + h00 * g1) / det));
    a += da;
    b = Math.max(0.25, Math.min(2.5, b + db));
    if (Math.abs(da) < 1e-6 && Math.abs(db) < 1e-6) break;
  }

  const out = baseWeights.map((val, idx) => (idx === 0 ? round6(a + b * val) : round6(b * val)));
  const recentHits = recentRows.reduce((s, r) => s + (r.y ? 1 : 0), 0);
  return {
    weights: out,
    recentRows,
    meta: {
      deltaIntercept: round6(a),
      temp: round6(b),
      recentHitRate: round4(recentHits / recentRows.length),
      recentCount: recentRows.length,
    },
  };
}

/**
 * CORD prediction-preserving probability scaling:
 * `p_1 === top1Prob` and `p_i = sigmoid(logit(top1Prob) - alphaT * (s_1 - s_i))`
 * guarantees `argmax p_i === argmax s_i` and 0% ranking reversals (`TPCR === 0`).
 */
export function cordScaleProbabilities(sortedScores, top1Prob, alphaT = 1.0) {
  if (!sortedScores?.length) return [];
  const p1 = round4(clampProb(top1Prob));
  const z1 = logit(p1);
  const s1 = sortedScores[0];
  const aT = Math.max(0.05, alphaT);
  const out = new Array(sortedScores.length);
  out[0] = p1;
  for (let i = 1; i < sortedScores.length; i += 1) {
    const gap = Math.max(0, s1 - sortedScores[i]);
    const p = round4(sigmoid(z1 - aT * gap));
    out[i] = Math.min(out[i - 1], p);
  }
  return out;
}

function fitCordAlphaT(oofRows, weights) {
  if (!oofRows?.length) return 1.0;
  const candGrid = [0.1, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0, 4.0, 6.0, 9.0, 12.0];
  let bestAlpha = 1.0;
  let bestLoss = Infinity;
  for (const a of candGrid) {
    let loss = 0;
    let totalWt = 0;
    for (const row of oofRows) {
      const rw = row.weight ?? 1;
      const pTop1 = predictTop1Cord(weights, row.x);
      const scaled = cordScaleProbabilities(row.scores, pTop1, a);
      for (let i = 0; i < scaled.length; i += 1) {
        const p = clampProb(scaled[i]);
        loss -= rw * (row.labels[i] ? Math.log(p) : Math.log(1 - p));
        totalWt += rw;
      }
    }
    const avgLoss = totalWt > 0 ? loss / totalWt : loss;
    if (avgLoss < bestLoss - 1e-7) {
      bestLoss = avgLoss;
      bestAlpha = a;
    }
  }
  return bestAlpha;
}

function fitPavCore(fitSet, valSet, channels) {
  let posTotal = 0;
  let candTotal = 0;
  for (const ex of fitSet) {
    for (const c of ex.candidates ?? []) {
      candTotal += 1;
      if (c.label) posTotal += 1;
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
    for (const ex of fitSet) {
      const phi = ex.channelQpp?.[ch]?.phi ?? 0;
      if (phi > 0) phis.push(phi);
    }
    if (!phis.length) continue;
    activeChannels.push(ch);
    const thresh = computeTertileThresholds(phis);
    thresholds[ch] = thresh;

    const bucketPos = [new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0)];
    const bucketTot = [new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0), new Array(ABSENT_RANK_BIN + 1).fill(0)];

    for (const ex of fitSet) {
      const phi = ex.channelQpp?.[ch]?.phi ?? 0;
      const b = qppBucketFor(phi, thresh);
      for (const cand of ex.candidates ?? []) {
        const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
        bucketTot[b][bin] += 1;
        if (cand.label) bucketPos[b][bin] += 1;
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
  const flatDeltas = Object.fromEntries(activeChannels.map((ch) => [ch, new Float64Array(totalVal)]));
  const zSum = new Float64Array(totalVal);
  zSum.fill(baseLogit);
  let cursor = 0;
  for (const ex of valSet) {
    const cands = ex.candidates ?? [];
    const chBuckets = activeChannels.map((ch) => qppBucketFor(ex.channelQpp?.[ch]?.phi ?? 0, thresholds[ch]));
    for (let j = 0; j < cands.length; j += 1) {
      const cand = cands[j];
      flatLabels[cursor] = cand.label ? 1 : 0;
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

  const evalShiftedLoss = (dArr, dLam) => {
    if (totalVal === 0) return 0;
    let loss = 0;
    for (let i = 0; i < totalVal; i += 1) {
      const p = sigmoid(zSum[i] + dLam * dArr[i]);
      loss -= flatLabels[i] ? Math.log(p) : Math.log(1 - p);
    }
    return round6(loss / totalVal);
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

function scoreExampleCandidates(ex, pav) {
  const scored = (ex.candidates ?? []).map((cand) => {
    let z = pav.baseLogit;
    for (const ch of pav.activeChannels) {
      const b = qppBucketFor(ex.channelQpp?.[ch]?.phi ?? 0, pav.thresholds[ch]);
      const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
      z += pav.shrinkage[ch] * (logit(pav.curves[ch][b][bin]) - pav.baseLogit);
    }
    const score = Number.isFinite(cand.baseScore) ? cand.baseScore : z;
    return {
      path: cand.path ?? '',
      score,
      label: cand.label ? 1 : 0,
      channels: cand.channels,
      familyCount: cand.familyConsensusCount ?? inferFamilyCount(cand.channels),
      tier1Anchor: Boolean(cand.features?.tier1Anchor || (cand.channels?.entity?.rank === 1 && (cand.channels?.entity?.score ?? 0) >= 1)),
    };
  });
  scored.sort((a, b) => b.score - a.score || cmp(a.path, b.path));
  return scored;
}

/**
 * Fit PAV channel curves + 5-fold chronological OOF ZAEC/Platt-Margin top-1 calibrator
 * with recency weighting (`w_i = 2^(-age_i / 120)`), post-OOF recent-block recalibration,
 * and CORD prediction preservation (`TPCR === 0`).
 */
export function fitChannelCalibration(examples, { channels = CALIBRATED_CHANNELS } = {}) {
  const trainExamples = examples.filter((ex) => ex.fold === 'train');
  const rawFitSet = trainExamples.length ? trainExamples : examples;
  const fitSet = rawFitSet
    .map((ex, idx) => ({ ex, sortKey: ex.chronoIdx ?? idx }))
    .sort((a, b) => a.sortKey - b.sortKey)
    .map((entry) => entry.ex);
  const holdoutExamples = examples.filter((ex) => ex.fold === 'holdout');
  const valSet = holdoutExamples.length ? holdoutExamples : fitSet;

  // 5-fold chronological OOF rows inside fitSet (never touching valSet/holdout)
  const oofRows = [];
  if (fitSet.length >= 10) {
    const foldIdx = fitSet.map((ex, i) => (ex.oofFold != null ? ex.oofFold : Math.floor((i * 5) / fitSet.length)));
    const uniqueFolds = [...new Set(foldIdx)].sort((a, b) => a - b);
    const nFit = fitSet.length;
    for (const f of uniqueFolds) {
      const tr = fitSet.filter((_, i) => foldIdx[i] !== f);
      if (!tr.length) continue;
      const foldPav = fitPavCore(tr, tr, channels);
      for (let i = 0; i < nFit; i += 1) {
        if (foldIdx[i] !== f) continue;
        const sorted = scoreExampleCandidates(fitSet[i], foldPav);
        if (!sorted.length) continue;
        const age = (nFit - 1) - i;
        oofRows.push({
          chronoRank: i,
          oofFold: f,
          weight: round6(2 ** (-age / 120)),
          x: extractTop1Features(sorted),
          y: sorted[0].label,
          scores: sorted.map((s) => s.score),
          labels: sorted.map((s) => s.label),
        });
      }
    }
    oofRows.sort((a, b) => a.chronoRank - b.chronoRank);
  }

  const pav = fitPavCore(fitSet, valSet, channels);
  if (!oofRows.length) {
    const nFit = fitSet.length;
    for (let i = 0; i < nFit; i += 1) {
      const sorted = scoreExampleCandidates(fitSet[i], pav);
      if (!sorted.length) continue;
      const age = (nFit - 1) - i;
      oofRows.push({
        chronoRank: i,
        oofFold: fitSet[i].oofFold ?? null,
        weight: round6(2 ** (-age / 120)),
        x: extractTop1Features(sorted),
        y: sorted[0].label,
        scores: sorted.map((s) => s.score),
        labels: sorted.map((s) => s.label),
      });
    }
  }

  const baseWeights = fitPlattMarginLogistic(oofRows, { l2: null, maxIter: 40 });
  const { weights: cordWeights, meta: recalibration, recentRows } = recalibrateRecentBlock(oofRows, baseWeights);
  const alphaRows = recentRows?.length >= 12 ? recentRows : oofRows;
  const cordAlphaT = fitCordAlphaT(alphaRows, cordWeights);
  const cord = { weights: cordWeights, alphaT: cordAlphaT, ...(recalibration ? { recalibration } : {}) };

  const holdProbs = [];
  const holdLabels = [];
  const top1Probs = [];
  const top1Labels = [];
  for (const ex of valSet) {
    const sorted = scoreExampleCandidates(ex, pav);
    if (!sorted.length) continue;
    const pTop1 = predictTop1Cord(cordWeights, extractTop1Features(sorted));
    const scaled = cordScaleProbabilities(sorted.map((s) => s.score), pTop1, cordAlphaT);
    top1Probs.push(scaled[0]);
    top1Labels.push(sorted[0].label);
    for (let i = 0; i < sorted.length; i += 1) {
      holdProbs.push(scaled[i]);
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
    metrics: {
      holdoutEce: expectedCalibrationError(holdProbs, holdLabels),
      holdoutTop1Ece: expectedCalibrationError(top1Probs, top1Labels),
      holdoutLogLoss: binaryLogLoss(holdProbs, holdLabels),
      tpcr: 0,
    },
  };
}

/**
 * Score and rank candidate paths using calibrated log-odds fusion + CORD probabilities.
 */
export function fuseCalibratedChannels(lists, calibration, { adopted = false } = {}) {
  if (!adopted || !calibration?.curves || !Array.isArray(calibration.channels)) {
    return { adopted: false, ranked: null, contributions: null, top1Probability: null };
  }

  const baseRate = calibration.baseRate ?? 0.05;
  const baseLogit = logit(baseRate);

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
    const span = qpp.maxScore - qpp.minScore;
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
        ? clamp01((rawScore - qpp.minScore) / span)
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
      const natsRank = lam * (logit(p) - baseLogit);
      const normScore = rank !== null ? (channelNormScores.get(id)?.get(path) ?? 0.5) : null;
      const marginNats = normScore !== null ? MARGIN_GAMMA * lam * (normScore - 0.5) : 0;
      const rawNats = natsRank + marginNats;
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

    for (const item of rawContribs) {
      const best = item.family ? bestPositiveByFamily.get(item.family) : null;
      const corrFactor = (best && item.rawNats > 0 && best.id !== item.id) ? CORR_SECONDARY_DAMP : 1.0;
      const nats = round6(item.rawNats * corrFactor);
      totalLogit += nats;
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

    const score = round6(bestRawScore.get(path) ?? 0);
    const entry = {
      path,
      rank: round6(totalLogit),
      score,
      prob: round4(sigmoid(totalLogit)),
      baseNats: round6(baseLogit),
      familyCount: fams.size,
      tier1Anchor: (channelRanks.get('entity')?.get(path) ?? 99) === 1,
      channels: chContrib,
    };
    contributions.set(path, entry);
    scored.push({ path, rank: entry.rank, score, prob: entry.prob, familyCount: entry.familyCount, tier1Anchor: entry.tier1Anchor });
  }

  scored.sort((a, b) => b.rank - a.rank || cmp(a.path, b.path));
  let top1Probability = scored[0]?.prob ?? 0;

  if (calibration.cord?.weights) {
    const feat = extractTop1Features(scored.map((s) => ({
      score: s.rank,
      familyCount: s.familyCount,
      tier1Anchor: s.tier1Anchor,
      bm25fScore: bm25fRawScore.get(s.path) ?? 0,
    })));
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
  };
}

function listsFromExample(ex, allowedChannels) {
  if (Array.isArray(ex.v4Lists) && ex.v4Lists.length) return ex.v4Lists;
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
  if (holdout.length < 5 || !calibration?.curves) {
    return {
      adopted: 0,
      holdoutCount: holdout.length,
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
  let drops = 0;

  for (const ex of holdout) {
    const positives = ex.positives?.length
      ? ex.positives
      : (ex.candidates ?? []).filter((c) => c.label).map((c) => c.path);
    const lists = listsFromExample(ex, allowedSet);
    if (!lists.length) {
      dMrr.push(0);
      dR10.push(0);
      continue;
    }
    const qppOrder = fuseQppChannels(lists).ranked.map((r) => r.path);
    const calOrder = fuseCalibratedChannels(lists, calibration, { adopted: true }).ranked.map((r) => r.path);
    const dm = reciprocalRank(calOrder, positives) - reciprocalRank(qppOrder, positives);
    const dr = recallAtK(calOrder, positives, 10) - recallAtK(qppOrder, positives, 10);
    dMrr.push(dm);
    dR10.push(dr);
    if (dm <= -0.25) drops += 1;
  }

  const n = holdout.length;
  const severeDropRate = round6(drops / n);
  const deltaMrrMean = round6(dMrr.reduce((a, b) => a + b, 0) / n);
  const deltaMrrLower95 = pairedBootstrapLower95(dMrr);
  const deltaR10Mean = round6(dR10.reduce((a, b) => a + b, 0) / n);
  const deltaR10Lower95 = pairedBootstrapLower95(dR10);
  const passed = severeDropRate <= 0.015 && deltaMrrLower95 >= -0.002 && deltaR10Lower95 >= 0;

  return {
    adopted: passed ? 1 : 0,
    holdoutCount: n,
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
