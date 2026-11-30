import { CONFORMAL_STATE_KEY, fitConformalThreshold } from '../brief/conformal.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { cmp } from '../util/sort.mjs';
import { BM25F_FIELDS, V3_BM25F_FIELDS } from './bm25f.mjs';
import {
  CALIBRATION_STATE_KEY, RANKER_ADOPTION_KEY, fitChannelCalibration,
  fuseCalibratedChannels, logit, qppBucketFor, rankToBin, sigmoid,
} from './calibrate.mjs';
import { readSqliteRows } from './persist.mjs';
import {
  REFIT_MIN_COMMITS, buildTrainingSet, readLearningState, shouldRefitModels, writeLearningState,
} from './training.mjs';

export const RANKER_STATE_KEY = 'ranker_v4';

const round4 = (v) => Math.round(v * 1e4) / 1e4;
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clamp = (lo, hi, v) => Math.min(hi, Math.max(lo, v));

/**
 * Fixed-order integer-binned feature definitions (<= 16 bins each) for the
 * glass-box monotone GAM ranker.
 */
export const GAM_FEATURES = Object.freeze([
  { name: 'calibratedLogOdds', bins: 16, monotone: 1 },
  { name: 'tier1Anchor', bins: 2, monotone: 1 },
  { name: 'tier2Anchor', bins: 2, monotone: 1 },
  { name: 'kindPrior', bins: 6, monotone: 1 },
  { name: 'pathDepth', bins: 8, monotone: 0 },
  { name: 'fileLength', bins: 8, monotone: 0 },
  { name: 'hitsAuthority', bins: 8, monotone: 0 },
  { name: 'grammarConf', bins: 8, monotone: 1 },
  { name: 'recency', bins: 8, monotone: 1 },
  { name: 'keyConceptCoverage', bins: 8, monotone: 1 },
  { name: 'historicalPrecisionPrior', bins: 8, monotone: 1 },
]);

export const SHIPPED_GAM_PRIOR = Object.freeze({
  calibratedLogOdds: [-4.2, -3.5, -2.8, -2.1, -1.4, -0.7, -0.2, 0.2, 0.7, 1.4, 2.1, 2.8, 3.5, 4.2, 4.9, 5.6],
  tier1Anchor: [0, 1.8],
  tier2Anchor: [0, 0.35],
  kindPrior: [-0.8, -0.35, 0, 0.1, 0.25, 0.4],
  pathDepth: [0, 0, 0, 0, -0.05, -0.05, -0.1, -0.15],
  fileLength: [0, 0, 0, 0, 0, 0, -0.05, -0.1],
  hitsAuthority: [0, 0, 0, 0.05, 0.05, 0.05, 0, 0],
  grammarConf: [0, 0.05, 0.1, 0.18, 0.25, 0.35, 0.45, 0.55],
  recency: [0, 0.05, 0.1, 0.15, 0.2, 0.28, 0.35, 0.45],
  keyConceptCoverage: [-0.2, -0.05, 0.05, 0.15, 0.28, 0.42, 0.58, 0.75],
  historicalPrecisionPrior: [-0.35, -0.18, -0.05, 0, 0.08, 0.18, 0.28, 0.38],
});

function binLinear(value, minVal, maxVal, numBins) {
  if (!(typeof value === 'number' && Number.isFinite(value))) return 0;
  const norm = (value - minVal) / (maxVal - minVal || 1);
  return clamp(0, numBins - 1, Math.floor(clamp(0, 0.999999, norm) * numBins));
}

export function featurizeBins(features) {
  const bytes = Math.max(1, Number(features.bytes ?? 256));
  const lengthRaw = Math.floor(Math.log2(Math.max(1, bytes / 64)));
  return [
    binLinear(features.calibratedLogOdds ?? 0, -6, 6, 16),
    features.tier1Anchor ? 1 : 0,
    features.tier2Anchor ? 1 : 0,
    binLinear(features.kindPrior ?? 1, 0, 1.5, 6),
    clamp(0, 7, Math.max(0, Number(features.depth ?? 2) - 1)),
    clamp(0, 7, lengthRaw),
    binLinear(features.authority ?? 0, 0, 1, 8),
    binLinear(features.grammarConf ?? 0, 0, 1, 8),
    binLinear(features.recency ?? 0, 0, 1, 8),
    binLinear(features.keyConceptCoverage ?? 0, 0, 1, 8),
    binLinear(features.historicalPrecisionPrior ?? 0.5, 0, 1, 8),
  ];
}

/** Monotone PAV projection of a 1D lookup table (`dir = 1` non-decreasing, `dir = -1` non-increasing). */
function projectMonotone(values, weights, dir) {
  if (dir === 0) return values.map((v) => round4(clamp(-8, 8, v)));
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
    const v = round4(clamp(-8, 8, sign * blk.val));
    for (const i of blk.idx) out[i] = v;
  }
  return out;
}

/**
 * Beta(1, 1)-smoothed per-file historical precision prior over training folds:
 * how often a file that hit rank 1 was actually gold.
 */
export function computeHistoricalPrecisionPriors(trainExamples) {
  const rank1Total = new Map();
  const rank1Gold = new Map();
  for (const ex of trainExamples ?? []) {
    const topPath = ex.v3Order?.[0];
    if (!topPath) continue;
    rank1Total.set(topPath, (rank1Total.get(topPath) ?? 0) + 1);
    if (ex.positives?.includes(topPath)) {
      rank1Gold.set(topPath, (rank1Gold.get(topPath) ?? 0) + 1);
    }
  }
  const priors = {};
  for (const path of [...rank1Total.keys()].sort(cmp)) {
    const tot = rank1Total.get(path);
    const gold = rank1Gold.get(path) ?? 0;
    priors[path] = round4((gold + 1) / (tot + 2));
  }
  return priors;
}

function calibratedLogOddsForCandidate(cand, ex, calibration) {
  if (!calibration?.curves || !calibration.channels?.length) return 0;
  const baseLogit = logit(calibration.baseRate ?? 0.05);
  let total = baseLogit;
  for (const id of calibration.channels) {
    const curveSet = calibration.curves[id];
    if (!curveSet) continue;
    const phi = ex.channelQpp?.[id]?.phi ?? 0;
    const b = qppBucketFor(phi, calibration.thresholds?.[id]);
    const bin = rankToBin(cand.channels?.[id]?.rank ?? null);
    const p = (curveSet[b] ?? curveSet[1])[bin] ?? calibration.baseRate ?? 0.05;
    total += (calibration.shrinkage?.[id] ?? 0.5) * (logit(p) - baseLogit);
  }
  return round6(total);
}

function buildFeatureVector(cand, ex, calibration, precisionPriors, recencyMap = null) {
  const f = cand.features ?? {};
  const tier1 = cand.channels?.entity?.rank === 1 && (cand.channels?.entity?.score ?? 0) >= 1 ? 1 : 0;
  const tier2 = !tier1 && cand.channels?.entity ? 1 : 0;
  const calLogOdds = cand.calibratedLogOdds !== undefined
    ? cand.calibratedLogOdds
    : calibratedLogOddsForCandidate(cand, ex, calibration);
  const recency = f.recency !== undefined ? f.recency : (recencyMap?.get(cand.path) ?? 0);
  const prior = precisionPriors?.[cand.path] ?? 0.5;
  return {
    calibratedLogOdds: calLogOdds,
    tier1Anchor: tier1,
    tier2Anchor: tier2,
    kindPrior: f.kindPrior ?? 1,
    depth: f.depth ?? cand.path.split('/').length,
    bytes: f.bytes ?? 256,
    authority: f.authority ?? 0,
    grammarConf: f.grammarConf ?? 0,
    recency,
    keyConceptCoverage: f.keyConceptCoverage ?? 0,
    historicalPrecisionPrior: prior,
  };
}

/**
 * Fit the glass-box monotone GAM by cyclic coordinate boosting on pairwise
 * logistic loss over (positive, negative) pairs from rolling-origin training folds.
 * 200 rounds, learning rate 0.05, L2 0.1, fixed feature order, 1e-4 quantised.
 */
export function fitMonotoneGam(examples, calibration = null, {
  rounds = 200,
  learningRate = 0.05,
  l2 = 0.1,
  priorTables = SHIPPED_GAM_PRIOR,
  recencyMap = null,
} = {}) {
  const trainExamples = examples.filter((ex) => ex.fold === 'train');
  const fitExamples = trainExamples.length ? trainExamples : examples;
  const precisionPriors = computeHistoricalPrecisionPriors(fitExamples);

  const tables = GAM_FEATURES.map((def) => {
    const src = priorTables?.[def.name];
    return Array.from({ length: def.bins }, (_, i) => round4(src?.[i] ?? 0));
  });

  // Pre-bin all training candidates and collect (pos, neg) pairs into typed arrays
  const candBins = [];
  const pairPos = [];
  const pairNeg = [];

  for (const ex of fitExamples) {
    const cands = ex.candidates ?? [];
    const posIndices = [];
    const negIndices = [];
    for (const c of cands) {
      const fv = buildFeatureVector(c, ex, calibration, precisionPriors, recencyMap);
      const bins = featurizeBins(fv);
      const cid = candBins.length;
      candBins.push(bins);
      if (c.label) posIndices.push(cid);
      else negIndices.push(cid);
    }
    for (const pIdx of posIndices) {
      for (const nIdx of negIndices) {
        pairPos.push(pIdx);
        pairNeg.push(nIdx);
      }
    }
  }

  const numCands = candBins.length;
  const numPairs = pairPos.length;
  const flatBins = new Int32Array(numCands * GAM_FEATURES.length);
  for (let i = 0; i < numCands; i += 1) {
    const b = candBins[i];
    for (let j = 0; j < GAM_FEATURES.length; j += 1) {
      flatBins[i * GAM_FEATURES.length + j] = b[j];
    }
  }

  const scores = new Float64Array(numCands);
  for (let i = 0; i < numCands; i += 1) {
    let s = 0;
    const base = i * GAM_FEATURES.length;
    for (let j = 0; j < GAM_FEATURES.length; j += 1) {
      s += tables[j][flatBins[base + j]];
    }
    scores[i] = s;
  }

  if (numPairs > 0) {
    const effL2 = l2 * Math.max(1, numPairs / 10);
    for (let round = 0; round < rounds; round += 1) {
      for (let j = 0; j < GAM_FEATURES.length; j += 1) {
        const def = GAM_FEATURES[j];
        const tbl = tables[j];
        const prior = priorTables?.[def.name] ?? [];
        const grad = new Float64Array(def.bins);
        const hess = new Float64Array(def.bins);
        const counts = new Float64Array(def.bins);

        for (let k = 0; k < numPairs; k += 1) {
          const p = pairPos[k];
          const n = pairNeg[k];
          const bp = flatBins[p * GAM_FEATURES.length + j];
          const bn = flatBins[n * GAM_FEATURES.length + j];
          if (bp === bn) continue;
          const diff = clamp(-20, 20, scores[p] - scores[n]);
          const g = 1 / (1 + Math.exp(diff));
          const h = g * (1 - g);
          grad[bp] -= g;
          grad[bn] += g;
          hess[bp] += h;
          hess[bn] += h;
          counts[bp] += 1;
          counts[bn] += 1;
        }

        const nextTbl = new Array(def.bins);
        const weights = new Array(def.bins);
        for (let b = 0; b < def.bins; b += 1) {
          const p0 = prior[b] ?? 0;
          const reg = effL2 * (tbl[b] - p0);
          const step = -learningRate * (grad[b] + reg) / (hess[b] + effL2 + 1e-6);
          nextTbl[b] = tbl[b] + step;
          weights[b] = counts[b] + effL2;
        }
        const projected = projectMonotone(nextTbl, weights, def.monotone);
        // Update cached scores in-place for exact cyclic Gauss-Seidel boosting
        for (let i = 0; i < numCands; i += 1) {
          const b = flatBins[i * GAM_FEATURES.length + j];
          scores[i] += projected[b] - tbl[b];
        }
        tables[j] = projected;
      }
    }
  }

  const featureTables = {};
  for (let j = 0; j < GAM_FEATURES.length; j += 1) {
    featureTables[GAM_FEATURES[j].name] = tables[j];
  }

  return {
    version: 1,
    rounds,
    learningRate,
    l2,
    tables: featureTables,
    precisionPriors,
  };
}

export function scoreGamCandidate(features, model) {
  const bins = featurizeBins(features);
  let score = 0;
  const contributions = [];
  for (let j = 0; j < GAM_FEATURES.length; j += 1) {
    const name = GAM_FEATURES[j].name;
    const bin = bins[j];
    const value = model?.tables?.[name]?.[bin] ?? SHIPPED_GAM_PRIOR[name]?.[bin] ?? 0;
    score += value;
    contributions.push({ feature: name, bin, value: round4(value) });
  }
  return { score: round6(score), contributions };
}

function reciprocalRank(order, positives) {
  const posSet = new Set(positives ?? []);
  for (let i = 0; i < order.length; i += 1) {
    if (posSet.has(order[i])) return 1 / (i + 1);
  }
  return 0;
}

/** Paired bootstrap lower bound (95% CI, B=500) over per-task RR deltas. */
function pairedBootstrapLower95(deltas, iterations = 500) {
  const n = deltas.length;
  if (n === 0) return 0;
  let state = 0x51a70007;
  const nextInt = (max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
  const means = new Float64Array(iterations);
  for (let b = 0; b < iterations; b += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += deltas[nextInt(n)];
    }
    means[b] = sum / n;
  }
  means.sort();
  return round6(means[Math.floor(0.025 * iterations)]);
}

/**
 * Guarded adoption check on held-out fold:
 * adopt only if paired bootstrap lower bound of delta MRR > 0 AND <= 2% of tasks lose >= 0.25 RR.
 */
export function evaluateGamAdoption(examples, model, calibration = null, { recencyMap = null } = {}) {
  const holdout = examples.filter((ex) => ex.fold === 'holdout');
  if (holdout.length < 5) {
    return {
      adopted: 0,
      holdoutCount: holdout.length,
      meanV3Mrr: 0,
      meanGamMrr: 0,
      deltaMrrMean: 0,
      deltaMrrLower95: 0,
      regressionRate: 0,
      reason: 'insufficient-holdout',
    };
  }

  const deltas = [];
  let sumV3 = 0;
  let sumGam = 0;
  let regressions = 0;

  for (const ex of holdout) {
    const v3Order = ex.v3Order ?? [];
    // Score only candidates that were in v3 top-50 (or all candidates in pool) — preserve pool parity
    const pool = (ex.candidates ?? []).filter((c) => c.inV3Pool !== false);
    const scored = pool.map((c) => {
      const fv = buildFeatureVector(c, ex, calibration, model.precisionPriors, recencyMap);
      return { path: c.path, score: scoreGamCandidate(fv, model).score };
    }).sort((a, b) => b.score - a.score || cmp(a.path, b.path));

    const v3RR = reciprocalRank(v3Order, ex.positives);
    const gamRR = reciprocalRank(scored.map((r) => r.path), ex.positives);
    const d = gamRR - v3RR;
    deltas.push(d);
    sumV3 += v3RR;
    sumGam += gamRR;
    if (d <= -0.25) regressions += 1;
  }

  const n = holdout.length;
  const deltaMrrMean = round6((sumGam - sumV3) / n);
  const deltaMrrLower95 = pairedBootstrapLower95(deltas);
  const regressionRate = round6(regressions / n);
  const adopted = deltaMrrLower95 > 0 && regressionRate <= 0.02 ? 1 : 0;

  return {
    adopted,
    holdoutCount: n,
    meanV3Mrr: round6(sumV3 / n),
    meanGamMrr: round6(sumGam / n),
    deltaMrrMean,
    deltaMrrLower95,
    regressionRate,
    reason: adopted ? 'adopted' : (deltaMrrLower95 <= 0 ? 'no-significant-gain' : 'regression-budget-exceeded'),
  };
}

/** Read persisted GAM + adoption status from SQLite learning_state. */
export async function readRankerState(root) {
  if (!root) return null;
  const { rows, error } = await readSqliteRows(
    root,
    'select key, value from learning_state where key in (?, ?)',
    [RANKER_STATE_KEY, RANKER_ADOPTION_KEY],
    { legacySql: null },
  );
  if (error || !rows?.length) return null;
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const rawAdoption = byKey.get(RANKER_ADOPTION_KEY);
  const rawModel = byKey.get(RANKER_STATE_KEY);
  try {
    const adoption = rawAdoption ? JSON.parse(rawAdoption) : null;
    const model = rawModel ? JSON.parse(rawModel) : null;
    if (!adoption && !model) return null;
    return {
      adopted: adoption ? (adoption.adopted === 1 || adoption.adopted === true) : false,
      adoption,
      model,
    };
  } catch {
    return null;
  }
}

/**
 * Orchestrate training-set construction, calibrated fusion, and guarded GAM fitting inside `reindex()` under the 25-commit refit gate (ADR-275).
 */
export function fitAndPersistLearning(db, {
  root = null,
  commitRecords = [],
  ftsRows = [],
  files = [],
  symbols = [],
  edges = [],
  hitsMap = null,
  minNewCommits = REFIT_MIN_COMMITS,
  force = false,
} = {}) {
  const lastMeta = readLearningState(db, 'training_meta');
  const gate = shouldRefitModels(lastMeta, commitRecords, { minNewCommits, force });
  if (!gate.refit) {
    const prevAdopt = readLearningState(db, RANKER_ADOPTION_KEY);
    return {
      reused: true,
      reason: gate.reason,
      adopted: prevAdopt?.adopted ?? 0,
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
    hitsMap,
    lastState: lastMeta,
    minNewCommits,
    force: true,
  });

  const calibration = fitChannelCalibration(built.examples);
  const ranker = fitMonotoneGam(built.examples, calibration);
  const adoption = evaluateGamAdoption(built.examples, ranker, calibration);
  const holdoutEx = built.examples.filter((ex) => ex.fold === 'holdout');
  const conformal = fitConformalThreshold(holdoutEx.length ? holdoutEx : built.examples, {
    getCandidateProb: (cand, ex) => {
      const z = calibratedLogOddsForCandidate(cand, ex, calibration);
      if (Array.isArray(calibration.candidateCalib) && calibration.candidateCalib.length) {
        for (const bin of calibration.candidateCalib) {
          if (z <= bin.maxScore) return bin.p;
        }
        return calibration.candidateCalib[calibration.candidateCalib.length - 1].p;
      }
      return sigmoid(z);
    },
  });
  const summary = {
    ...adoption,
    holdoutEce: calibration.metrics.holdoutEce,
    holdoutTop1Ece: calibration.metrics.holdoutTop1Ece,
    conformalTau: conformal.tau,
    conformalCoverage: conformal.coverage,
  };

  writeLearningState(db, 'training_meta', built.state);
  writeLearningState(db, CALIBRATION_STATE_KEY, calibration);
  writeLearningState(db, RANKER_STATE_KEY, ranker);
  writeLearningState(db, RANKER_ADOPTION_KEY, summary);
  writeLearningState(db, CONFORMAL_STATE_KEY, conformal);

  return {
    reused: false,
    ...summary,
  };
}

/** Apply adopted GAM ranker over stage-1 fused candidates in `rankMapV2`. */
export function applyGamRanker(candidates, {
  rankerModel,
  calibratedContribs = null,
  entities = null,
  filesByPath = null,
  hitsMap = null,
  grammarConfMap = null,
  recencyMap = null,
  qTermsCount = 0,
  docTokensByPath = null,
  queryTerms = null,
  intent = 'default',
  root = null,
  kindPriorFn = null,
} = {}) {
  const entityMap = new Map((entities?.candidates ?? []).map((c) => [c.path, c]));
  return candidates.map((row) => {
    const ent = entityMap.get(row.path);
    const tier1Anchor = ent?.tier === 1 ? 1 : 0;
    const tier2Anchor = ent?.tier === 2 ? 1 : 0;
    const fileInfo = filesByPath?.get(row.path);
    const cal = calibratedContribs?.get(row.path);
    const fv = {
      calibratedLogOdds: cal?.rank ?? row.rank ?? 0,
      tier1Anchor,
      tier2Anchor,
      kindPrior: kindPriorFn ? kindPriorFn(row.path, intent, isTestPath(row.path, root)) : 1,
      depth: row.path.split('/').length,
      bytes: fileInfo?.bytes ?? 256,
      authority: hitsMap?.get(row.path)?.authority ?? 0,
      grammarConf: grammarConfMap?.get(row.path) ?? 0,
      recency: recencyMap?.get(row.path) ?? 0,
      keyConceptCoverage: qTermsCount > 0 && docTokensByPath?.get(row.path)
        ? [...queryTerms].filter((t) => docTokensByPath.get(row.path).has(t)).length / qTermsCount
        : 0,
      historicalPrecisionPrior: rankerModel?.precisionPriors?.[row.path] ?? 0.5,
    };
    const { score, contributions } = scoreGamCandidate(fv, rankerModel);
    return {
      ...row,
      rank: score,
      gamScore: score,
      gamContribs: contributions,
    };
  }).sort((a, b) => b.rank - a.rank || cmp(a.path, b.path));
}

/**
 * Load training inputs from `db` and run `fitAndPersistLearning` only when
 * `>= 25` new commits have landed (or `force` is set) and `commitRecords.length >= 8`.
 */
export function syncLearningFromDb(db, {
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
  if (!Array.isArray(records) || records.length < 8) return null;

  const lastMeta = readLearningState(db, 'training_meta');
  const gate = shouldRefitModels(lastMeta, records, { minNewCommits, force });
  if (!gate.refit) {
    const prevAdopt = readLearningState(db, RANKER_ADOPTION_KEY);
    return prevAdopt ? { reused: true, reason: gate.reason, ...prevAdopt } : null;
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
      return null;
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

  return fitAndPersistLearning(db, {
    root,
    commitRecords: records,
    ftsRows,
    files,
    symbols,
    edges,
    symbolEdges,
    hitsMap,
    minNewCommits,
    force: true,
  });
}

export { fuseCalibratedChannels };
