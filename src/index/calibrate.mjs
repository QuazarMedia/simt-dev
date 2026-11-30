import { cmp } from '../util/sort.mjs';
import { readSqliteRows } from './persist.mjs';
import { computeQppMetrics } from './qpp.mjs';

export const CALIBRATION_STATE_KEY = 'calibration_v4';
export const RANKER_ADOPTION_KEY = 'ranker_adoption_v4';
export const RANK_BIN_EDGES = Object.freeze([1, 2, 3, 5, 8, 12, 20, 35, 80, 200]);
export const ABSENT_RANK_BIN = RANK_BIN_EDGES.length;
export const SHRINKAGE_GRID = Object.freeze([0.25, 0.5, 0.75, 1]);
export const CALIBRATED_CHANNELS = Object.freeze([
  'entity', 'bm25f', 'ccae', 'stem', 'resolver', 'pagerank',
  'directional', 'commit_ir', 'commit_walk', 'translation', 'code_lsa', 'coupling', 'embedding',
]);

const PROB_MIN = 1e-4;
const PROB_MAX = 1 - 1e-4;
const round4 = (v) => Math.round(v * 1e4) / 1e4;
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clampProb = (p) => Math.min(PROB_MAX, Math.max(PROB_MIN, p));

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
    blocks.push({
      bins: [i],
      pos,
      tot,
      val: (pos + 1) / (tot + 2),
    });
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

  // Fill any unobserved rank bins while preserving monotone non-increasing order
  for (let i = 0; i < n; i += 1) {
    if (out[i] !== null) continue;
    let left = null;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (out[j] !== null) {
        left = out[j];
        break;
      }
    }
    let right = null;
    for (let j = i + 1; j < n; j += 1) {
      if (out[j] !== null) {
        right = out[j];
        break;
      }
    }
    if (left !== null && right !== null) out[i] = round4(clampProb((left + right) / 2));
    else if (left !== null) out[i] = left;
    else out[i] = right;
  }

  // Enforce strict non-increasing invariant after rounding
  for (let i = 1; i < n; i += 1) {
    if (out[i] > out[i - 1]) out[i] = out[i - 1];
  }
  return out;
}

/** Monotone non-decreasing PAV over sorted scalar score buckets for top-1 / final probability calibration. */
function fitScoreCalibrationBins(pairs, numBins = 12) {
  if (!pairs.length) return [];
  const sorted = [...pairs].sort((a, b) => a.score - b.score || a.label - b.label);
  const effectiveBins = Math.min(numBins, Math.max(1, Math.floor(pairs.length / 25)));
  const binSize = Math.max(1, Math.ceil(sorted.length / effectiveBins));
  const rawBins = [];
  for (let i = 0; i < sorted.length; i += binSize) {
    const slice = sorted.slice(i, i + binSize);
    let pos = 0;
    for (const item of slice) pos += item.label ? 1 : 0;
    rawBins.push({
      maxScore: slice[slice.length - 1].score,
      pos,
      tot: slice.length,
    });
  }
  const blocks = [];
  for (let i = 0; i < rawBins.length; i += 1) {
    const b = rawBins[i];
    blocks.push({
      bins: [i],
      pos: b.pos,
      tot: b.tot,
      val: (b.pos + 1) / (b.tot + 2),
    });
    while (blocks.length >= 2) {
      const curr = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.val <= curr.val) break;
      blocks.pop();
      prev.bins.push(...curr.bins);
      prev.pos += curr.pos;
      prev.tot += curr.tot;
      prev.val = (prev.pos + 1) / (prev.tot + 2);
    }
  }
  const result = [];
  for (const blk of blocks) {
    const p = round4(clampProb(blk.val));
    for (const idx of blk.bins) {
      result.push({ maxScore: round6(rawBins[idx].maxScore), p });
    }
  }
  return result;
}

function lookupScoreCalib(score, bins, fallback) {
  if (!Array.isArray(bins) || !bins.length) return fallback;
  for (const bin of bins) {
    if (score <= bin.maxScore) return bin.p;
  }
  return bins[bins.length - 1].p;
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
    const avgP = binProbSum[b] / binCount[b];
    const avgY = binLabelSum[b] / binCount[b];
    ece += (binCount[b] / n) * Math.abs(avgP - avgY);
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

/** Fit calibrated PAV curves per (channel, QPP tertile) and dependence shrinkage lambda. */
export function fitChannelCalibration(examples, { channels = CALIBRATED_CHANNELS } = {}) {
  const trainExamples = examples.filter((ex) => ex.fold === 'train');
  const fitSet = trainExamples.length ? trainExamples : examples;
  const holdoutExamples = examples.filter((ex) => ex.fold === 'holdout');
  const valSet = holdoutExamples.length ? holdoutExamples : fitSet;

  // Compute base rate pi across training candidates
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

    const bucketPos = [
      new Array(ABSENT_RANK_BIN + 1).fill(0),
      new Array(ABSENT_RANK_BIN + 1).fill(0),
      new Array(ABSENT_RANK_BIN + 1).fill(0),
    ];
    const bucketTot = [
      new Array(ABSENT_RANK_BIN + 1).fill(0),
      new Array(ABSENT_RANK_BIN + 1).fill(0),
      new Array(ABSENT_RANK_BIN + 1).fill(0),
    ];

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
    curves[ch] = [0, 1, 2].map((b) => {
      const hasSamples = bucketTot[b].some((t) => t > 0);
      return hasSamples ? fitMonotoneNonIncreasingPav(bucketPos[b], bucketTot[b], baseRate) : [...pooledCurve];
    });
    shrinkage[ch] = 0.5;
  }

  // Precompute per-channel log-odds deltas on validation examples for fast grid search
  const valRows = [];
  for (const ex of valSet) {
    const deltasByCh = {};
    for (const ch of activeChannels) {
      const phi = ex.channelQpp?.[ch]?.phi ?? 0;
      const b = qppBucketFor(phi, thresholds[ch]);
      deltasByCh[ch] = (ex.candidates ?? []).map((cand) => {
        const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
        return logit(curves[ch][b][bin]) - baseLogit;
      });
    }
    valRows.push({
      labels: (ex.candidates ?? []).map((c) => (c.label ? 1 : 0)),
      deltasByCh,
    });
  }

  function evalValLoss(lambdas) {
    const probs = [];
    const labels = [];
    for (const row of valRows) {
      for (let i = 0; i < row.labels.length; i += 1) {
        let z = baseLogit;
        for (const ch of activeChannels) {
          z += (lambdas[ch] ?? 0.5) * row.deltasByCh[ch][i];
        }
        probs.push(sigmoid(z));
        labels.push(row.labels[i]);
      }
    }
    return {
      logLoss: binaryLogLoss(probs, labels),
      ece: expectedCalibrationError(probs, labels),
    };
  }

  // Coordinate descent over lambda_theta in {0.25, 0.5, 0.75, 1} on held-out log-loss
  for (let pass = 0; pass < 2; pass += 1) {
    for (const ch of activeChannels) {
      let bestLam = shrinkage[ch];
      let bestLoss = evalValLoss(shrinkage).logLoss;
      for (const candidateLam of SHRINKAGE_GRID) {
        shrinkage[ch] = candidateLam;
        const { logLoss } = evalValLoss(shrinkage);
        if (logLoss < bestLoss - 1e-7) {
          bestLoss = logLoss;
          bestLam = candidateLam;
        }
      }
      shrinkage[ch] = bestLam;
    }
  }

  // Fit monotone calibration curves over raw log-odds on fitSet so probabilities (and P(top-1 rel)) are calibrated
  const fitCandPairs = [];
  const fitTop1Pairs = [];
  for (const ex of fitSet) {
    let bestScore = -Infinity;
    let bestLabel = 0;
    for (const cand of ex.candidates ?? []) {
      let z = baseLogit;
      for (const ch of activeChannels) {
        const phi = ex.channelQpp?.[ch]?.phi ?? 0;
        const b = qppBucketFor(phi, thresholds[ch]);
        const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
        z += shrinkage[ch] * (logit(curves[ch][b][bin]) - baseLogit);
      }
      fitCandPairs.push({ score: z, label: cand.label ? 1 : 0 });
      if (z > bestScore) {
        bestScore = z;
        bestLabel = cand.label ? 1 : 0;
      }
    }
    if (bestScore > -Infinity) fitTop1Pairs.push({ score: bestScore, label: bestLabel });
  }

  const candidateCalib = fitScoreCalibrationBins(fitCandPairs, 12);
  const top1Calib = fitScoreCalibrationBins(fitTop1Pairs, 8);

  // Measure final held-out ECE on calibrated probabilities
  const holdProbs = [];
  const holdLabels = [];
  const top1Probs = [];
  const top1Labels = [];
  for (const ex of valSet) {
    let bestZ = -Infinity;
    let bestY = 0;
    for (const cand of ex.candidates ?? []) {
      let z = baseLogit;
      for (const ch of activeChannels) {
        const phi = ex.channelQpp?.[ch]?.phi ?? 0;
        const b = qppBucketFor(phi, thresholds[ch]);
        const bin = rankToBin(cand.channels?.[ch]?.rank ?? null);
        z += shrinkage[ch] * (logit(curves[ch][b][bin]) - baseLogit);
      }
      holdProbs.push(lookupScoreCalib(z, candidateCalib, sigmoid(z)));
      holdLabels.push(cand.label ? 1 : 0);
      if (z > bestZ) {
        bestZ = z;
        bestY = cand.label ? 1 : 0;
      }
    }
    if (bestZ > -Infinity) {
      top1Probs.push(lookupScoreCalib(bestZ, top1Calib, sigmoid(bestZ)));
      top1Labels.push(bestY);
    }
  }

  return {
    version: 1,
    baseRate,
    channels: activeChannels,
    thresholds,
    curves,
    shrinkage,
    candidateCalib,
    top1Calib,
    metrics: {
      holdoutEce: expectedCalibrationError(holdProbs, holdLabels),
      holdoutTop1Ece: expectedCalibrationError(top1Probs, top1Labels),
      holdoutLogLoss: binaryLogLoss(holdProbs, holdLabels),
    },
  };
}

/**
 * Score and rank candidate paths using calibrated log-odds fusion.
 * When `calibration` is absent or `adopted === false`, returns `{ adopted: false }`
 * so callers preserve v3 QPP fusion unchanged.
 */
export function fuseCalibratedChannels(lists, calibration, { adopted = false } = {}) {
  if (!adopted || !calibration?.curves || !Array.isArray(calibration.channels)) {
    return { adopted: false, ranked: null, contributions: null, top1Probability: null };
  }

  const baseRate = calibration.baseRate ?? 0.05;
  const baseLogit = logit(baseRate);

  // Merge duplicate channel ids (e.g. entity tier1 + tier2) keeping best rank per path
  const channelRanks = new Map();
  const channelWeights = new Map();
  const channelQpp = {};
  const allPaths = new Set();

  for (const ch of lists ?? []) {
    if (!ch?.items?.length) continue;
    const id = ch.id;
    let map = channelRanks.get(id);
    if (!map) {
      map = new Map();
      channelRanks.set(id, map);
    }
    const w = Number(ch.weight ?? 1);
    if (w > (channelWeights.get(id) ?? 0)) channelWeights.set(id, w);
    const qpp = computeQppMetrics(ch.items, ch.weight ?? 1);
    if (!channelQpp[id] || qpp.phi > channelQpp[id].phi) channelQpp[id] = qpp;
    for (let idx = 0; idx < ch.items.length; idx += 1) {
      const path = ch.items[idx]?.path;
      if (!path) continue;
      allPaths.add(path);
      const r = idx + 1;
      const prev = map.get(path);
      if (prev === undefined || r < prev) map.set(path, r);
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
    ? [
      Math.min(0.95, baseRate * 4),
      Math.min(0.9, baseRate * 2.5),
      Math.min(0.8, baseRate * 1.5),
      Math.min(0.7, baseRate * 1.1),
      Math.max(1e-4, baseRate * 0.9),
    ]
    : null;

  for (const path of allPaths) {
    let totalLogit = baseLogit;
    const chContrib = {};
    for (const id of evalChannels) {
      const curveSet = calibration.curves[id];
      const isCustom = !curveSet && id !== 'embedding';
      if (!curveSet && id !== 'embedding' && !customChannels.includes(id)) continue;
      const rank = channelRanks.get(id)?.get(path) ?? null;
      if (isCustom && rank === null) continue;
      const phi = channelQpp[id]?.phi ?? 0;
      const bucket = curveSet ? qppBucketFor(phi, calibration.thresholds?.[id]) : 1;
      const curve = curveSet ? (curveSet[bucket] ?? curveSet[1]) : fallbackDenseCurve;
      const bin = rankToBin(rank);
      const p = curve[bin] ?? (isCustom ? Math.min(0.95, baseRate * 1.2) : baseRate);
      const lam = curveSet
        ? (calibration.shrinkage?.[id] ?? 0.5)
        : (isCustom ? (channelWeights.get(id) ?? 1) : (calibration.shrinkage?.[id] ?? 0.5));
      const nats = round6(lam * (logit(p) - baseLogit));
      totalLogit += nats;
      chContrib[id] = {
        nats,
        p,
        rank,
        qppBucket: bucket,
        absent: rank === null,
      };
    }
    const prob = lookupScoreCalib(totalLogit, calibration.candidateCalib, sigmoid(totalLogit));
    const entry = {
      path,
      rank: round6(totalLogit),
      prob: round4(prob),
      baseNats: round6(baseLogit),
      channels: chContrib,
    };
    contributions.set(path, entry);
    scored.push({ path, rank: round6(totalLogit), prob: entry.prob });
  }

  scored.sort((a, b) => b.rank - a.rank || cmp(a.path, b.path));
  const top1Z = scored[0]?.rank ?? baseLogit;
  const top1Probability = round4(lookupScoreCalib(top1Z, calibration.top1Calib, sigmoid(top1Z)));

  return {
    adopted: true,
    ranked: scored,
    contributions,
    top1Probability,
  };
}

/** Format calibrated per-channel nats for `--explain` output. */
export function formatChannelNatsExplain(contribution) {
  if (!contribution?.channels) return '';
  return Object.entries(contribution.channels)
    .sort(([, a], [, b]) => Math.abs(b.nats) - Math.abs(a.nats))
    .map(([id, info]) => `${id}:${info.nats >= 0 ? '+' : ''}${info.nats.toFixed(3)} nats`)
    .join(' ');
}

export async function readCalibrationState(root) {
  if (!root) return null;
  const { rows, error } = await readSqliteRows(
    root,
    'select key, value from learning_state where key in (?, ?)',
    [CALIBRATION_STATE_KEY, RANKER_ADOPTION_KEY],
    { legacySql: null },
  );
  if (error || !rows?.length) return null;
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const rawModel = byKey.get(CALIBRATION_STATE_KEY);
  const rawAdoption = byKey.get(RANKER_ADOPTION_KEY);
  if (!rawModel) return null;
  try {
    const model = JSON.parse(rawModel);
    const adoption = rawAdoption ? JSON.parse(rawAdoption) : null;
    const adopted = adoption ? adoption.adopted === 1 || adoption.adopted === true : Boolean(model.adopted);
    return { model, adopted };
  } catch {
    return null;
  }
}
