import { createRng } from '../measure/stats.mjs';
import { cmp } from '../util/sort.mjs';
import { groupCommitViews, meanByCommit } from './learning-views.mjs';
import { fusePhaseChannels } from './phase-fusion.mjs';
import { openResolvedRead } from './sqlite-read.mjs';

export const SHRINKAGE_ETA = Object.freeze([0.0, 0.125, 0.25, 0.5, 0.75, 1.0]);
export const SIMPLEX_ALPHA = Object.freeze([0, 0.25, 0.5]);
export const DEFAULT_FAMILY_WEIGHTS = Object.freeze({ F_lex: 1, F_hist: 1, F_sem: 1, F_graph: 1 });
export const FILE_RECENCY_KEY = 'file_recency';

export function parseFileRecencySummary(rawValue) {
  const recencyMap = new Map();
  const commitCountMap = new Map();
  if (!rawValue) return { recencyMap, commitCountMap };
  try {
    const obj = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
    if (obj && typeof obj === 'object') {
      for (const [path, entry] of Object.entries(obj)) {
        if (Array.isArray(entry)) {
          recencyMap.set(path, Number(entry[0] ?? 0));
          commitCountMap.set(path, Number(entry[1] ?? 0));
        }
      }
    }
  } catch { /* ignore malformed recency summary */ }
  return { recencyMap, commitCountMap };
}

const round4 = (v) => Math.round(v * 1e4) / 1e4;
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clamp = (lo, hi, v) => Math.min(hi, Math.max(lo, v));

const FAMILIES = Object.freeze(['F_lex', 'F_hist', 'F_sem', 'F_graph']);
const CHANNEL_TO_FAMILY = Object.freeze({
  entity: 'F_lex',
  bm25f: 'F_lex',
  stem: 'F_lex',
  ccae: 'F_lex',
  commit_ir: 'F_hist',
  commit_walk: 'F_hist',
  hyper_walk: 'F_hist',
  translation: 'F_sem',
  code_lsa: 'F_sem',
  embedding: 'F_sem',
  resolver: 'F_graph',
  directional: 'F_graph',
  pagerank: 'F_graph',
  coupling: 'F_graph',
});

export function reciprocalRank(order, positives) {
  const posSet = new Set(positives ?? []);
  for (let i = 0; i < order.length; i += 1) {
    if (posSet.has(order[i])) return 1 / (i + 1);
  }
  return 0;
}

export function recallAtK(order, positives, k = 10) {
  const posSet = new Set(positives ?? []);
  if (!posSet.size) return 0;
  let hits = 0;
  const lim = Math.min(k, order.length);
  for (let i = 0; i < lim; i += 1) {
    if (posSet.has(order[i])) hits += 1;
  }
  return hits / posSet.size;
}

/** Paired bootstrap lower bound (95% CI, default B=2000) over per-task metric deltas. */
export function pairedBootstrapLower95(deltas, iterations = 2000, lowerTail = 0.025) {
  const n = deltas.length;
  if (n === 0) return 0;
  // A mod-2^32 LCG's low bits cycle, so `state % n` made every resample a permutation when n
  // was a power of two and the bound collapsed to the sample mean.
  const rng = createRng(0x51a70007);
  const means = new Float64Array(iterations);
  for (let b = 0; b < iterations; b += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += deltas[Math.floor(rng() * n)];
    }
    means[b] = sum / n;
  }
  means.sort();
  return round6(means[Math.floor(lowerTail * iterations)]);
}

function candidateFamilyVector(cand) {
  const vec = { F_lex: 0, F_hist: 0, F_sem: 0, F_graph: 0 };
  for (const [id, hit] of Object.entries(cand?.channels ?? {})) {
    if (!hit) continue;
    const f = CHANNEL_TO_FAMILY[id];
    if (!f) continue;
    const rankTerm = hit.rank > 0 ? 1 / (10 + hit.rank) : 0;
    const scoreTerm = Number.isFinite(hit.score) ? Math.max(0, Math.min(1, hit.score / 10)) : 0;
    vec[f] += rankTerm + 0.5 * scoreTerm;
  }
  return vec;
}

const V5_DEFAULT_CHANNEL_WEIGHTS = Object.freeze({
  entity: 3,
  bm25f: 2.35,
  ccae: 0.70,
  stem: 0.70,
  resolver: 0.65,
  pagerank: 0.30,
  directional: 0.90,
  commit_ir: 0.70,
  commit_walk: 0.65,
  hyper_walk: 0.65,
  translation: 0.45,
  code_lsa: 0.75,
  coupling: 0.15,
  embedding: 1.5,
});

function buildExamplePhaseLists(ex) {
  if (Array.isArray(ex.lists) && ex.lists.length) return ex.lists;
  const useV5Weights = Boolean(ex.channelWeights || (ex.channelQpp && Object.keys(ex.channelQpp).length));
  const ids = new Set();
  for (const c of ex.candidates ?? []) {
    for (const id of Object.keys(c.channels ?? {})) ids.add(id);
  }
  const lists = [];
  for (const id of [...ids].sort(cmp)) {
    const items = (ex.candidates ?? [])
      .filter((c) => c.channels?.[id])
      .sort((a, b) => (a.channels[id].rank ?? 999999) - (b.channels[id].rank ?? 999999) || cmp(a.path, b.path))
      .map((c) => ({
        path: c.path,
        score: Number.isFinite(c.channels[id].score)
          ? c.channels[id].score
          : (1 / Math.max(1, c.channels[id].rank ?? 1)),
      }));
    if (!items.length) continue;
    const weight = ex.channelWeights?.[id] ?? (useV5Weights ? (V5_DEFAULT_CHANNEL_WEIGHTS[id] ?? 1) : 1);
    lists.push({ id, weight, items });
  }
  return lists;
}

/**
 * Tune the 4-family base weights `(F_lex, F_hist, F_sem, F_graph)` on a 5-point simplex
 * shrinkage grid (`alpha_mix in {0, 0.25, 0.5}`) by invoking `fusePhaseChannels()` directly.
 */
export function tuneFamilyWeights(examples) {
  const train = examples.filter((ex) => ex.fold === 'train');
  const holdout = examples.filter((ex) => ex.fold === 'holdout');
  if (train.length < 5 || holdout.length < 5) {
    return { familyWeights: { ...DEFAULT_FAMILY_WEIGHTS }, alphaMix: 0, adopted: 0, reason: 'insufficient-data' };
  }

  const sep = { F_lex: 0, F_hist: 0, F_sem: 0, F_graph: 0 };
  let trainUsed = 0;
  for (const ex of train) {
    const pos = [];
    const neg = [];
    for (const c of ex.candidates ?? []) {
      const v = candidateFamilyVector(c);
      if (c.label) pos.push(v);
      else neg.push(v);
    }
    if (!pos.length || !neg.length) continue;
    trainUsed += 1;
    for (const f of FAMILIES) {
      const mp = pos.reduce((a, v) => a + v[f], 0) / pos.length;
      const mn = neg.reduce((a, v) => a + v[f], 0) / neg.length;
      sep[f] += Math.max(0, mp - mn);
    }
  }
  const sumSep = trainUsed ? FAMILIES.reduce((a, f) => a + sep[f], 0) : 0;
  const emp = { ...DEFAULT_FAMILY_WEIGHTS };
  if (sumSep > 1e-6) {
    for (const f of FAMILIES) emp[f] = clamp(0.4, 1.8, (sep[f] / sumSep) * 4);
  }

  const corners = [
    emp,
    { F_lex: 1.6, F_hist: 0.8, F_sem: 0.8, F_graph: 0.8 },
    { F_lex: 0.8, F_hist: 1.6, F_sem: 0.8, F_graph: 0.8 },
    { F_lex: 0.8, F_hist: 0.8, F_sem: 1.6, F_graph: 0.8 },
    { F_lex: 0.8, F_hist: 0.8, F_sem: 0.8, F_graph: 1.6 },
  ];
  const candidates = [];
  for (const alpha of SIMPLEX_ALPHA) {
    if (alpha === 0) continue;
    for (const target of corners) {
      const w = {};
      for (const f of FAMILIES) w[f] = round4((1 - alpha) + alpha * target[f]);
      candidates.push({ alphaMix: alpha, weights: w });
    }
  }

  const evalPool = holdout.map((ex) => {
    const lists = buildExamplePhaseLists(ex);
    const baseOrder = ex.stage1Order?.length
      ? ex.stage1Order
      : (lists.length ? fusePhaseChannels(lists, { familyWeights: DEFAULT_FAMILY_WEIGHTS }).ranked.map((r) => r.path) : (ex.v3Order ?? []));
    return {
      ex,
      lists,
      baseRR: reciprocalRank(baseOrder, ex.positives),
      baseR10: recallAtK(baseOrder, ex.positives, 10),
    };
  });

  let best = null;
  for (const cand of candidates) {
    const dMrr = [];
    const dR10 = [];
    let drops = 0;
    for (const item of evalPool) {
      const ord = item.lists.length
        ? fusePhaseChannels(item.lists, { familyWeights: cand.weights }).ranked.map((r) => r.path)
        : [];
      const dm = reciprocalRank(ord, item.ex.positives) - item.baseRR;
      const dr = recallAtK(ord, item.ex.positives, 10) - item.baseR10;
      dMrr.push(dm);
      dR10.push(dr);
      if (dm <= -0.25) drops += 1;
    }
    const dropRate = drops / evalPool.length;
    if (dropRate > 0.015) continue;
    const lbMrr = pairedBootstrapLower95(dMrr);
    const lbR10 = pairedBootstrapLower95(dR10);
    const gainOk = (lbMrr > 0 && lbR10 >= -0.005) || (lbR10 > 0 && lbMrr >= -0.005);
    if (!gainOk) continue;
    const meanMrr = dMrr.reduce((a, b) => a + b, 0) / evalPool.length;
    if (!best || meanMrr > best.meanMrr) {
      best = {
        familyWeights: cand.weights,
        alphaMix: cand.alphaMix,
        adopted: 1,
        deltaMrrLower95: lbMrr,
        deltaR10Lower95: lbR10,
        severeDropRate: round6(dropRate),
        meanMrr: round6(meanMrr),
        reason: 'adopted',
      };
    }
  }
  return best ?? { familyWeights: { ...DEFAULT_FAMILY_WEIGHTS }, alphaMix: 0, adopted: 0, reason: 'uniform-retained' };
}

/**
 * Guarded tiered shrinkage adoption check on held-out fold (`eta in {0, 0.25, 0.5, 0.75, 1.0}`).
 */
export function evaluateShrinkageGrid(holdout, prepped, { eta = null, etaGrid = SHRINKAGE_ETA } = {}) {
  const groups = groupCommitViews(holdout);
  const n = groups.length;
  const clustered = (values) => meanByCommit(groups, values);
  const average = (values) => round6(values.reduce((a, b) => a + b, 0) / n);
  const meanV3Mrr = average(clustered(prepped.map((row) => row.baseRR)));
  const etas = eta !== null
    ? [eta]
    : [...etaGrid].filter((e) => e > 0).sort((a, b) => b - a);

  const preppedWithZero = prepped.map((item) => {
    const zeroOrder = item.scoredZero
      .map((c) => ({ path: c.path, score: c.baseScore }))
      .sort((a, b) => b.score - a.score || cmp(a.path, b.path))
      .map((r) => r.path);
    return {
      ...item,
      zeroRR: reciprocalRank(zeroOrder, item.ex.positives),
      zeroR10: recallAtK(zeroOrder, item.ex.positives, 10),
    };
  });

  // Two endpoints (MRR and Recall@10) across `etas.length` shrinkage tiers.
  const gainTail = 0.025 / Math.max(1, etas.length * 2);
  const etaGridResults = [];
  let selected = null;
  let bestDiagnostic = null;

  for (const e of etas) {
    const dMrr = [];
    const dMrrZero = [];
    const dMrrV3 = [];
    const dR10 = [];
    const dR10Zero = [];
    const gamRanks = [];
    const drops = [];
    for (const item of preppedWithZero) {
      const ord = item.scoredZero
        .map((c) => ({ path: c.path, score: c.baseScore + e * c.residualDelta }))
        .sort((a, b) => b.score - a.score || cmp(a.path, b.path))
        .map((r) => r.path);
      const gamRR = reciprocalRank(ord, item.ex.positives);
      const gamR10 = recallAtK(ord, item.ex.positives, 10);
      const dm = gamRR - item.baseRR;
      dMrr.push(dm);
      dMrrZero.push(gamRR - item.zeroRR);
      dMrrV3.push(gamRR - item.v3RR);
      dR10.push(gamR10 - item.baseR10);
      dR10Zero.push(gamR10 - item.zeroR10);
      gamRanks.push(gamRR);
      drops.push(Number(dm <= -0.25));
    }
    const mrrByCommit = clustered(dMrr);
    const mrrZeroByCommit = clustered(dMrrZero);
    const r10ByCommit = clustered(dR10);
    const r10ZeroByCommit = clustered(dR10Zero);
    const deltaMrrMean = average(mrrByCommit);
    const deltaR10Mean = average(r10ByCommit);
    const deltaMrrLower95 = pairedBootstrapLower95(mrrByCommit, 2000);
    const deltaMrrVsV3Lower95 = pairedBootstrapLower95(clustered(dMrrV3), 2000);
    const deltaR10Lower95 = pairedBootstrapLower95(r10ByCommit, 2000);
    const adjustedMrrLower95 = pairedBootstrapLower95(mrrByCommit, 2000, gainTail);
    const adjustedR10Lower95 = pairedBootstrapLower95(r10ByCommit, 2000, gainTail);
    const adjustedZeroMrrLower95 = pairedBootstrapLower95(mrrZeroByCommit, 2000, gainTail);
    const adjustedZeroR10Lower95 = pairedBootstrapLower95(r10ZeroByCommit, 2000, gainTail);
    const severeDropRate = average(clustered(drops));
    const dropsOk = severeDropRate <= 0.015;
    const gainOk = (adjustedMrrLower95 > 0 && adjustedZeroMrrLower95 > 0 && deltaR10Lower95 >= -0.005)
      || (adjustedR10Lower95 > 0 && adjustedZeroR10Lower95 > 0 && deltaMrrLower95 >= -0.005);
    const v3Ok = deltaMrrVsV3Lower95 >= -0.005;
    const passed = dropsOk && gainOk && v3Ok;

    const entry = {
      eta: e,
      passed,
      meanGamMrr: average(clustered(gamRanks)),
      deltaMrrMean,
      deltaMrrLower95,
      deltaMrrVsV3Lower95,
      adjustedMrrLower95,
      adjustedR10Lower95,
      adjustedZeroMrrLower95,
      adjustedZeroR10Lower95,
      deltaR10Mean,
      deltaR10Lower95,
      severeDropRate,
    };
    etaGridResults.push(entry);
    if (passed && !selected) selected = entry;
    if (!bestDiagnostic || deltaMrrLower95 > bestDiagnostic.deltaMrrLower95) bestDiagnostic = entry;
  }

  const ref = selected ?? bestDiagnostic;
  return {
    adopted: selected ? 1 : 0,
    eta: selected ? selected.eta : 0,
    holdoutCount: n,
    holdoutViews: holdout.length,
    gainTail,
    meanV3Mrr,
    meanGamMrr: selected ? selected.meanGamMrr : meanV3Mrr,
    deltaMrrMean: selected ? selected.deltaMrrMean : 0,
    deltaMrrLower95: ref?.deltaMrrLower95 ?? 0,
    deltaR10Mean: selected ? selected.deltaR10Mean : 0,
    deltaR10Lower95: ref?.deltaR10Lower95 ?? 0,
    regressionRate: ref?.severeDropRate ?? 0,
    severeDropRate: ref?.severeDropRate ?? 0,
    etaGridResults,
    reason: selected
      ? 'adopted'
      : ((ref?.severeDropRate ?? 0) > 0.015 ? 'regression-budget-exceeded' : 'no-significant-gain'),
  };
}

/**
 * Coalesce `change_grammar`, calibration, and ranker reads into a single
 * SQLite connection when not already preloaded by the caller.
 * Supports mode-isolated `v4` (`*_v4`) and `v5` (`*_v5`, with fallback to `*_v4`).
 */
export async function readRankerSupportBatch(root, {
  needGrammar = false,
  needCalibration = false,
  needRanker = false,
  mode = 'v4',
} = {}) {
  const empty = { grammar: [], calibration: null, ranker: null };
  if (!root || (!needGrammar && !needCalibration && !needRanker)) return empty;
  const { db, error } = await openResolvedRead(root);
  if (error || !db) return empty;
  try {
    let grammar = [];
    if (needGrammar) {
      try {
        grammar = db.prepare(
          'select lhs, rhs, support, confidence, lift from change_grammar order by confidence desc, lift desc, support desc, lhs asc, rhs asc',
        ).all();
      } catch {
        grammar = [];
      }
    }
    let calibration = null;
    let ranker = null;
    if (needCalibration || needRanker) {
      try {
        const keys = mode === 'v5'
          ? [
            'calibration_v5', 'cal_adoption_v5', 'ranker_adoption_v5', 'ranker_v5',
            'calibration_v4', 'cal_adoption_v4', 'ranker_adoption_v4', 'ranker_v4',
            ...(needRanker ? [FILE_RECENCY_KEY] : []),
          ]
          : [
            'calibration_v4', 'cal_adoption_v4', 'ranker_adoption_v4', 'ranker_v4',
            ...(needRanker ? [FILE_RECENCY_KEY] : []),
          ];
        const placeholders = keys.map(() => '?').join(', ');
        const rows = db.prepare(
          `select key, value from learning_state where key in (${placeholders})`,
        ).all(...keys);
        const byKey = new Map(rows.map((r) => [r.key, r.value]));
        if (needCalibration) {
          const useV5Cal = mode === 'v5' && byKey.has('calibration_v5');
          const rawCal = useV5Cal ? byKey.get('calibration_v5') : byKey.get('calibration_v4');
          const rawCalAdoption = useV5Cal ? byKey.get('cal_adoption_v5') : byKey.get('cal_adoption_v4');
          if (rawCal) {
            const model = JSON.parse(rawCal);
            const calAdoption = rawCalAdoption ? JSON.parse(rawCalAdoption) : null;
            const adopted = calAdoption
              ? (calAdoption.adopted === 1 || calAdoption.adopted === true)
              : Boolean(model.adopted);
            calibration = { model, adopted, adoption: calAdoption };
          }
        }
        if (needRanker) {
          const useV5Ranker = mode === 'v5' && (byKey.has('ranker_v5') || byKey.has('ranker_adoption_v5'));
          const rawAdoption = useV5Ranker ? byKey.get('ranker_adoption_v5') : byKey.get('ranker_adoption_v4');
          const rawModel = useV5Ranker ? byKey.get('ranker_v5') : byKey.get('ranker_v4');
          const adoption = rawAdoption ? JSON.parse(rawAdoption) : null;
          const model = rawModel ? JSON.parse(rawModel) : null;
          if (adoption || model) {
            const { recencyMap, commitCountMap } = parseFileRecencySummary(byKey.get(FILE_RECENCY_KEY));
            ranker = {
              adopted: adoption ? (adoption.adopted === 1 || adoption.adopted === true) : false,
              adoption,
              model,
              familyWeights: adoption?.familyWeights ?? model?.familyWeights ?? null,
              recencyMap,
              commitCountMap,
            };
          }
        }
      } catch {
        calibration = null;
        ranker = null;
      }
    }
    return { grammar, calibration, ranker };
  } finally {
    db.close();
  }
}
