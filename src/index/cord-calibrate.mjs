import { groupCommitViews, meanByCommit } from './learning-views.mjs';
const PROB_MIN = 1e-4;
const PROB_MAX = 1 - 1e-4;

export const round4 = (v) => Math.round(v * 1e4) / 1e4;
export const round6 = (v) => Math.round(v * 1e6) / 1e6;

/** A probability that is not a finite number reached calibration; ECE would drop the row and keep its weight. */
export class NonFiniteProbabilityError extends TypeError {
  constructor(value) {
    super(`probability must be a finite number, got ${typeof value === 'number' ? String(value) : typeof value}`);
    this.name = 'NonFiniteProbabilityError';
    this.value = value;
  }
}

export const clampProb = (p) => {
  if (typeof p !== 'number' || !Number.isFinite(p)) throw new NonFiniteProbabilityError(p);
  return Math.min(PROB_MAX, Math.max(PROB_MIN, p));
};

export const CHANNEL_FAMILIES = Object.freeze({
  entity: 'lex',
  bm25f: 'lex',
  stem: 'lex',
  ccae: 'lex',
  commit_ir: 'hist',
  commit_dense: 'hist',
  commit_walk: 'hist',
  hyper_walk: 'hist',
  translation: 'hist',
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

function stdDev(arr) {
  if (arr.length < 2) return 0;
  let sum = 0;
  for (const v of arr) sum += v;
  const mean = sum / arr.length;
  let sq = 0;
  for (const v of arr) sq += (v - mean) ** 2;
  return Math.sqrt(sq / arr.length);
}

export function inferFamilyCount(channels) {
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
  // Standardize L2 penalty by feature variance (`l2 * var(x_j)`) so multi-scale margins do not dominate.
  const vars = new Array(D).fill(1);
  for (let j = 1; j < D; j += 1) {
    let mean = 0;
    for (const row of oofRows) mean += (row.weight ?? 1) * (row.x[j - 1] ?? 0);
    mean = wTot > 0 ? mean / wTot : 0;
    let varSum = 0;
    for (const row of oofRows) {
      const diff = (row.x[j - 1] ?? 0) - mean;
      varSum += (row.weight ?? 1) * diff * diff;
    }
    vars[j] = Math.max(0.25, wTot > 0 ? varSum / wTot : 1);
  }

  for (let iter = 0; iter < maxIter; iter += 1) {
    const g = w.map((val, idx) => (idx === 0 ? 1e-4 * val : l2 * vars[idx] * val));
    const H = Array.from({ length: D }, (_, a) =>
      Array.from({ length: D }, (__, b) => (a === b ? (a === 0 ? 1e-4 : l2 * vars[a]) : 0)));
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

function oofValidationObjective(probs, labels, weights, numBins = 10) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return Infinity;
  const binCount = Array.from({ length: numBins }, () => 0);
  const binProbSum = Array.from({ length: numBins }, () => 0);
  const binLabelSum = Array.from({ length: numBins }, () => 0);
  let totalWeight = 0;
  let logLoss = 0;
  for (let i = 0; i < n; i += 1) {
    const wt = weights?.[i] ?? 1;
    const p = clampProb(probs[i]);
    const idx = Math.min(numBins - 1, Math.floor(p * numBins));
    binCount[idx] += wt;
    binProbSum[idx] += wt * p;
    if (labels[i]) binLabelSum[idx] += wt;
    logLoss -= wt * (labels[i] ? Math.log(p) : Math.log(1 - p));
    totalWeight += wt;
  }
  if (!(totalWeight > 0)) return Infinity;
  let ece = 0;
  for (let b = 0; b < numBins; b += 1) {
    if (binCount[b] === 0) continue;
    ece += (binCount[b] / totalWeight) * Math.abs((binProbSum[b] / binCount[b]) - (binLabelSum[b] / binCount[b]));
  }
  return ece + 0.5 * (logLoss / totalWeight);
}

/** Regularized 7-parameter logistic (Platt-Margin) calibrator via 40-iter weighted IRLS Newton-Raphson. */
export function fitPlattMarginLogistic(oofRows, { l2 = null, maxIter = 40 } = {}) {
  if (!oofRows?.length) return [0, 0, 0, 0, 0, 0, 0];
  let chosenL2 = l2;
  if (chosenL2 === null) {
    if (oofRows.length < 12) {
      chosenL2 = 4;
    } else {
      const folds = [...new Set(oofRows.map((r) => r.oofFold).filter((f) => f != null))].sort((a, b) => a - b);
      chosenL2 = 8;
      let bestScore = Infinity;
      const candGrid = [4, 8, 16, 32];
      if (folds.length >= 2) {
        for (const candL2 of candGrid) {
          const ps = [];
          const ys = [];
          const ws = [];
          for (let fi = 1; fi < folds.length; fi += 1) {
            const f = folds[fi];
            const trRows = oofRows.filter((r) => (r.oofFold ?? -1) < f);
            const vaRows = oofRows.filter((r) => r.oofFold === f);
            if (trRows.length < 10 || vaRows.length < 4) continue;
            const wCand = runWeightedIrls(trRows, { l2: candL2, maxIter });
            for (const row of vaRows) {
              ps.push(predictTop1Cord(wCand, row.x));
              ys.push(row.y ? 1 : 0);
              ws.push(row.weight ?? 1);
            }
          }
          if (!ps.length) continue;
          const score = oofValidationObjective(ps, ys, ws);
          if (score < bestScore - 1e-7) {
            bestScore = score;
            chosenL2 = candL2;
          }
        }
      } else {
        const splitIdx = Math.max(6, Math.floor(oofRows.length * 0.75));
        const trRows = oofRows.slice(0, splitIdx);
        const vaRows = oofRows.slice(splitIdx);
        if (trRows.length >= 6 && vaRows.length >= 4) {
          for (const candL2 of candGrid) {
            const wCand = runWeightedIrls(trRows, { l2: candL2, maxIter });
            const ps = vaRows.map((row) => predictTop1Cord(wCand, row.x));
            const ys = vaRows.map((row) => (row.y ? 1 : 0));
            const ws = vaRows.map((row) => row.weight ?? 1);
            const score = oofValidationObjective(ps, ys, ws);
            if (score < bestScore - 1e-7) {
              bestScore = score;
              chosenL2 = candL2;
            }
          }
        }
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

/** The recent block's prior weighs this many times its own weight while its drift is within noise. */
const RECENT_PRIOR_STRENGTH = 4;
/** Squared standard errors of drift within which the prior is kept whole: two standard errors. */
const RECENT_DRIFT_NOISE = 4;

/**
 * Share of the full prior kept when the recent block's hit rate has drifted `z2` squared standard
 * errors from a model that never saw it: whole within two standard errors, then (4 / z2)^2, so it
 * is continuous at the edge of noise and sheds the prior as fast as the step it replaces once the
 * drift is real (dev:ADR-312). A share of k / z2 would halve the prior at one standard error of
 * pure noise, or keep a quarter of it under an eight-sigma shift.
 */
export function recentPriorShare(z2) {
  if (!(z2 > RECENT_DRIFT_NOISE)) return 1;
  return (RECENT_DRIFT_NOISE / z2) ** 2;
}

export function recalibrateRecentBlock(oofRows, baseWeights) {
  const groups = groupCommitViews(oofRows ?? []);
  if (groups.length < 10) return { weights: baseWeights, meta: null };
  const latest = Math.max(...oofRows.map((row) => row.oofFold ?? -1));
  const recent = latest >= 0 ? groups.filter((group) => oofRows[group[0]].oofFold === latest)
    : groups.slice(-Math.max(6, Math.ceil(groups.length * 0.28)));
  if (recent.length < 6 || recent.length === groups.length) return { weights: baseWeights, meta: null };

  const recentSet = new Set(recent.flat());
  const recentRows = oofRows.filter((_, i) => recentSet.has(i));
  const priorRows = oofRows.filter((_, i) => !recentSet.has(i));
  const priorHitRates = meanByCommit(groupCommitViews(priorRows), priorRows.map((row) => Number(row.y)));
  const priorHitRate = (priorHitRates.reduce((sum, value) => sum + value, 0) + 1) / (priorHitRates.length + 2);
  const zs = recentRows.map((row) => evalCordLogit(baseWeights, row.x));
  const weights = recentRows.map((row) => row.weight ?? 1);
  const totalWeight = weights.reduce((sum, value) => sum + value, 0);
  const zMean = zs.reduce((sum, z, index) => sum + z * weights[index], 0) / totalWeight;
  const recentHits = meanByCommit(recent, oofRows.map((row) => Number(row.y)));
  const recentHitRate = recentHits.reduce((sum, value) => sum + value, 0) / recent.length;
  // `baseWeights` was fitted on the recent fold too, so it has already absorbed the drift being
  // measured; the drift is the recent fold's departure from a model that never saw it.
  const driftWeights = groupCommitViews(priorRows).length >= 5
    ? fitPlattMarginLogistic(priorRows, { l2: null })
    : baseWeights;
  const recentMeanPrediction = meanByCommit(recent, oofRows.map((row) => predictTop1Cord(driftWeights, row.x)))
    .reduce((sum, value) => sum + value, 0) / recent.length;
  const baseVariance = Math.max(0.01, recentMeanPrediction * (1 - recentMeanPrediction));
  const samplingVariance = baseVariance / recent.length;
  const drift = (recentHitRate - recentMeanPrediction) ** 2;
  const z2 = drift / samplingVariance;
  // Shrink toward the base model's own prediction at zMean (no-shift prior at a=0, b=1);
  // keep the prior whole within 2 sigma of binomial noise and shed it continuously on real shifts.
  const priorWeight = recent.length * RECENT_PRIOR_STRENGTH * recentPriorShare(z2);
  const targetProb = sigmoid(zMean);

  let a = 0;
  let b = 1;
  const l2A = 0.15;
  const l2B = 2;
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
      const err = weights[i] * (p - y);
      const wt = weights[i] * Math.max(1e-6, p * (1 - p));
      g0 += err;
      g1 += err * z;
      h00 += wt;
      h01 += wt * z;
      h11 += wt * z * z;
    }
    const pPrior = sigmoid(a + b * zMean);
    const errPrior = priorWeight * (pPrior - targetProb);
    const wtPrior = priorWeight * Math.max(1e-6, pPrior * (1 - pPrior));
    g0 += errPrior;
    g1 += errPrior * zMean;
    h00 += wtPrior;
    h01 += wtPrior * zMean;
    h11 += wtPrior * zMean * zMean;

    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-12) break;
    const da = Math.max(-1.5, Math.min(1.5, -(h11 * g0 - h01 * g1) / det));
    const db = Math.max(-0.5, Math.min(0.5, -(-h01 * g0 + h00 * g1) / det));
    a += da;
    b = Math.max(0.5, Math.min(2.0, b + db));
    if (Math.abs(da) < 1e-6 && Math.abs(db) < 1e-6) break;
  }

  return {
    weights: baseWeights.map((value, index) => round6(b * value + (index === 0 ? a : 0))),
    recentRows,
    meta: {
      deltaIntercept: round6(a),
      temp: round6(b),
      priorHitRate: round4(priorHitRate),
      priorWeight: round4(priorWeight),
      driftZ2: round4(z2),
      recentHitRate: round4(recentHitRate),
      recentCount: recent.length,
      recentViews: recentRows.length,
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

export function fitCordAlphaT(oofRows, weights) {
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
