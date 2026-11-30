// PhaseGraph continuous distribution-normalized rank-score energy fusion (Plan 0008 X06).
//
// Combines DBSF-Clip score normalization (arXiv:2603.28886), rank-score hybrid
// utility (arXiv:2609.22770), per-channel maxPhi governance, and 4-family
// orthogonal consensus CombMNZ to prevent double-counting correlated channels.

import { cmp } from '../util/sort.mjs';
import { computeQppMetrics } from './qpp.mjs';

const EPS = 1e-9;
const DEFAULT_KAPPA = 15;
const CONFIDENT_FAMILY_PHI = 0.70;
const FAMILY_TOP_K = 25;
const CONSENSUS_ALPHA = 0.14;
const DBSF_TOP_M = 30;

const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clamp = (low, high, v) => Math.min(high, Math.max(low, v));

export const CHANNEL_FAMILY = Object.freeze({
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

export const PHASE_MAX_PHI = Object.freeze({
  bm25f: 1.6,
  entity: 1.5,
  stem: 1.4,
  commit_ir: 1.4,
  code_lsa: 1.25,
  translation: 1.25,
  embedding: 1.25,
  hyper_walk: 1.0,
  commit_walk: 1.0,
  directional: 1.0,
  coupling: 1.0,
  pagerank: 1.0,
  resolver: 1.0,
  ccae: 1.0,
});

export const PHASE_LAMBDA = Object.freeze({
  bm25f: 0.55,
  commit_ir: 0.55,
  code_lsa: 0.55,
  translation: 0.55,
  embedding: 0.55,
  hyper_walk: 0.35,
  commit_walk: 0.35,
  directional: 0.35,
  pagerank: 0.35,
  coupling: 0.35,
  entity: 0.25,
  stem: 0.25,
  resolver: 0.25,
  ccae: 0.25,
});

export function channelFamilyOf(id) {
  return CHANNEL_FAMILY[id] ?? id;
}

export function extractItemScore(entry, index) {
  if (typeof entry === 'object' && entry !== null && typeof entry.score === 'number' && Number.isFinite(entry.score)) {
    return entry.score;
  }
  return 1 / (index + 1);
}

/**
 * DBSF-Clip normalization over top min(30, m) scores into [0, 1].
 * Preserves relative score gaps without collapsing under single outliers.
 */
export function dbsfClipStats(scores) {
  const m = scores.length;
  if (m === 0) return { mean: 0, std: 0, singlePositive: false };
  if (m === 1) return { mean: scores[0], std: 0, singlePositive: scores[0] > 0 };
  const topM = scores.slice(0, Math.min(DBSF_TOP_M, m));
  let sum = 0;
  for (let i = 0; i < topM.length; i += 1) sum += topM[i];
  const mean = sum / topM.length;
  let varSum = 0;
  for (let i = 0; i < topM.length; i += 1) {
    const d = topM[i] - mean;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / topM.length);
  return { mean, std, singlePositive: false };
}

export function dbsfNormalizeScore(score, stats) {
  if (stats.singlePositive) return 1.0;
  const low = stats.mean - 0.5 * stats.std;
  const denom = 3.5 * stats.std + EPS;
  return clamp(0, 1, (score - low) / denom);
}

export function fusePhaseChannels(lists, {
  kappa = DEFAULT_KAPPA,
  consensusAlpha = CONSENSUS_ALPHA,
  familyTopK = FAMILY_TOP_K,
  confidentPhi = CONFIDENT_FAMILY_PHI,
  familyWeights = null,
} = {}) {
  const fused = new Map();
  const bestScore = new Map();
  const docFamilies = new Map();
  const docChannelExplain = new Map();
  const channelStats = {};

  for (const list of lists ?? []) {
    const { id, qppId, items = [], weight = 1 } = list ?? {};
    if (!id || !Array.isArray(items) || !(weight > 0) || !items.length) continue;

    const family = channelFamilyOf(id);
    const famScale = familyWeights && Number.isFinite(familyWeights[family])
      ? Math.max(0, familyWeights[family])
      : 1;
    const effectiveBaseWeight = weight * famScale;
    if (!(effectiveBaseWeight > 0)) continue;

    const maxPhi = list.maxPhi ?? PHASE_MAX_PHI[id] ?? 1.25;
    const lambda = list.lambda ?? PHASE_LAMBDA[id] ?? 0.40;
    const rawQpp = computeQppMetrics(items, effectiveBaseWeight);
    const phi = clamp(0.25, maxPhi, rawQpp.phi);
    const effectiveWeight = round6(effectiveBaseWeight * phi);

    const key = qppId ?? (Object.hasOwn(channelStats, id) ? `${id}_2` : id);
    channelStats[key] = {
      baseWeight: round6(effectiveBaseWeight),
      nqc: rawQpp.nqc,
      topGap: rawQpp.topGap,
      phi: round6(phi),
      effectiveWeight,
      family,
    };

    const rawScores = items.map((entry, idx) => extractItemScore(entry, idx));
    const stats = dbsfClipStats(rawScores);

    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i];
      const path = typeof entry === 'string' ? entry : entry?.path;
      if (!path) continue;

      const rawScore = rawScores[i];
      const normScore = dbsfNormalizeScore(rawScore, stats);
      const rankKernel = (kappa + 1) / (kappa + (i + 1));
      const utility = lambda * normScore + (1 - lambda) * rankKernel;
      const contrib = effectiveBaseWeight * phi * utility;

      fused.set(path, (fused.get(path) ?? 0) + contrib);

      if (i < familyTopK && phi >= confidentPhi) {
        let fams = docFamilies.get(path);
        if (!fams) {
          fams = new Set();
          docFamilies.set(path, fams);
        }
        fams.add(family);
      }

      if (typeof entry === 'object' && entry !== null && typeof entry.score === 'number' && Number.isFinite(entry.score)) {
        bestScore.set(path, Math.max(bestScore.get(path) ?? 0, entry.score));
      }

      let explainById = docChannelExplain.get(path);
      if (!explainById) {
        explainById = {};
        docChannelExplain.set(path, explainById);
      }
      const prevExplain = explainById[id];
      const detail = {
        normScore: round6(normScore),
        rankKernel: round6(rankKernel),
        phi: round6(phi),
        family,
        contrib: round6(contrib),
      };
      if (!prevExplain) {
        explainById[id] = detail;
      } else {
        explainById[id] = {
          ...prevExplain,
          contrib: round6(prevExplain.contrib + contrib),
        };
      }
    }
  }

  const phaseContribs = new Map();
  const ranked = [...fused.entries()]
    .map(([path, baseEnergy]) => {
      const familyConsensusCount = docFamilies.get(path)?.size ?? 0;
      const consensusMult = 1 + consensusAlpha * Math.max(0, familyConsensusCount - 1);
      const rank = round6(baseEnergy * consensusMult);
      phaseContribs.set(path, {
        baseScore: round6(baseEnergy),
        familyConsensusCount,
        consensusMult: round6(consensusMult),
        channels: docChannelExplain.get(path) ?? {},
      });
      return {
        path,
        rank,
        score: bestScore.get(path) ?? 0,
        familyConsensusCount,
      };
    })
    .sort((a, b) => (a.rank !== b.rank ? (a.rank < b.rank ? 1 : -1) : cmp(a.path, b.path)));

  return { ranked, qpp: channelStats, phaseContribs };
}
