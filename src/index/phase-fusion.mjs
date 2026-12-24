// PhaseGraph continuous distribution-normalized rank-score energy fusion.
//
// Combines DBSF-Clip score normalization (arXiv:2603.28886), rank-score hybrid
// utility (arXiv:2609.22770), per-channel maxPhi governance, and 4-family
// orthogonal consensus CombMNZ to prevent double-counting correlated channels.

import { cmp } from '../util/sort.mjs';
import { computeQppMetrics } from './qpp.mjs';

const EPS = 1e-9;
const CONFIDENT_FAMILY_PHI = 0.70;
const FAMILY_TOP_K = 10;
const CONSENSUS_ALPHA = 0.14;
const CCAE_RESIDUAL_WEIGHT = 0.35;
const LEX_MARGIN_CHANNELS = new Set(['bm25f', 'entity']);
const LEX_MARGIN_ATTEN_THRESHOLD = 0.25;
const DBSF_TOP_M = 30;

const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clamp = (low, high, v) => Math.min(high, Math.max(low, v));

export const CHANNEL_FAMILY = Object.freeze({
  entity: 'F_lex',
  bm25f: 'F_lex',
  stem: 'F_lex',
  ccae: 'F_lex',
  commit_ir: 'F_hist',
  commit_dense: 'F_hist',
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

// Each family pools as max + residual * rest. dev:ADR-303 keeps these measured weights over the
// uniform 0.35 of dev:ADR-290: uniform 0.35 cost v5 reciprocal rank and severe rows on the panel.
export const PHASE_FAMILY_RESIDUAL = Object.freeze({
  F_lex: 1.0,
  F_hist: 0.65,
  F_sem: 0.50,
  F_graph: 1.0,
});

export const PHASE_MAX_PHI = Object.freeze({
  bm25f: 2.0,
  entity: 2.0,
  stem: 2.0,
  commit_ir: 2.0,
  commit_dense: 1.25,
  code_lsa: 1.25,
  translation: 0.90,
  embedding: 1.0,
  hyper_walk: 1.25,
  commit_walk: 1.25,
  directional: 1.0,
  coupling: 1.0,
  pagerank: 1.0,
  resolver: 2.0,
  ccae: 0.9,
});

export const PHASE_LAMBDA = Object.freeze({
  bm25f: 0.96,
  commit_ir: 0.96,
  commit_dense: 0.96,
  code_lsa: 0.96,
  translation: 0.96,
  embedding: 0.96,
  hyper_walk: 0.96,
  commit_walk: 0.96,
  directional: 0.96,
  pagerank: 0.96,
  coupling: 0.96,
  entity: 0.96,
  stem: 0.96,
  resolver: 0.96,
  ccae: 0.96,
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
  consensusAlpha = CONSENSUS_ALPHA,
  familyTopK = FAMILY_TOP_K,
  confidentPhi = CONFIDENT_FAMILY_PHI,
  familyWeights = null,
} = {}) {
  const docFamilyChannels = new Map();
  const bestScore = new Map();
  const docFamilyWeights = new Map();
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

    const maxPhi = PHASE_MAX_PHI[id] !== undefined
      ? Math.min(list.maxPhi ?? Infinity, PHASE_MAX_PHI[id])
      : (list.maxPhi ?? 1.25);
    const lambda = list.lambda ?? PHASE_LAMBDA[id] ?? 0.50;
    const minPhi = list.minPhi ?? 0.25;
    const rawQpp = computeQppMetrics(items, effectiveBaseWeight, { minPhi });
    const phi = clamp(minPhi, maxPhi, rawQpp.phi);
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
    const span = rawQpp.maxScore - rawQpp.minScore;
    // Competition ranking: equal scores share the first one's rank, so identical evidence
    // earns identical utility whatever order the path tie-break left the items in.
    const ranks = rawScores.map((_, idx) => idx);
    for (let idx = 1; idx < ranks.length; idx += 1) {
      if (rawScores[idx] === rawScores[idx - 1]) ranks[idx] = ranks[idx - 1];
    }

    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i];
      const path = typeof entry === 'string' ? entry : entry?.path;
      if (!path) continue;

      const rawScore = rawScores[i];
      const dbsfTop30 = dbsfNormalizeScore(rawScore, stats);
      const minMaxTop30 = span > EPS
        ? clamp(0, 1, (rawScore - rawQpp.minScore) / span)
        : (items.length === 1 && rawQpp.maxScore > 0 ? 1 : (rawQpp.maxScore > 0 ? 0.5 : 0));
      const normScore = 0.95 * minMaxTop30 + 0.05 * dbsfTop30;
      const rankKernel = 41 / (41 + ranks[i]);
      const utility = lambda * normScore + (1 - lambda) * rankKernel;
      const contrib = effectiveBaseWeight * phi * utility;

      let famMap = docFamilyChannels.get(path);
      if (!famMap) {
        famMap = new Map();
        docFamilyChannels.set(path, famMap);
      }
      let chMap = famMap.get(family);
      if (!chMap) {
        chMap = new Map();
        famMap.set(family, chMap);
      }
      chMap.set(id, (chMap.get(id) ?? 0) + contrib);

      if (ranks[i] < familyTopK && phi >= confidentPhi) {
        const rankWeight = 1 / (1 + ranks[i] / 3);
        let fams = docFamilyWeights.get(path);
        if (!fams) {
          fams = new Map();
          docFamilyWeights.set(path, fams);
        }
        const prevW = fams.get(family) ?? 0;
        if (rankWeight > prevW) fams.set(family, rankWeight);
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

  // Aggregate within each orthogonal family using max_contrib + residual * sum(remaining_contribs)
  // and measure the bm25f/entity top-1 margin to gate consensus amplification when lexical head is decisive.
  const docAgg = new Map();
  const lexEnergies = [];
  for (const [path, famMap] of docFamilyChannels) {
    let baseEnergy = 0;
    let marginEnergy = 0;
    for (const [family, chMap] of famMap) {
      const expansion = family === 'F_lex' ? (chMap.get('ccae') ?? 0) : 0;
      const entries = [...chMap].filter(([id]) => !(expansion && id === 'ccae'));
      const residualW = PHASE_FAMILY_RESIDUAL[family] ?? 0.35;
      const contribs = entries.map(([id, value]) => ({ id, value }))
        .sort((a, b) => b.value - a.value || cmp(a.id, b.id));
      let famEnergy = contribs[0]?.value ?? 0;
      for (let j = 1; j < contribs.length; j += 1) {
        famEnergy += residualW * contribs[j].value;
      }
      if (expansion) {
        // Expansion uses terms discovered through lexical evidence. Count it as
        // a residual when the candidate already has direct lexical evidence.
        const pooled = contribs.length ? CCAE_RESIDUAL_WEIGHT * Math.min(expansion, contribs[0].value) : expansion;
        famEnergy += pooled;
        docChannelExplain.get(path).ccae.contrib = round6(pooled);
      }
      baseEnergy += famEnergy;
      if (family === 'F_lex') {
        // Stem and expansion hits on a rival are weak evidence of its strength; measuring
        // the margin with them let one stem hit cut it from 0.49 to 0.30.
        const lexical = contribs.filter(({ id }) => LEX_MARGIN_CHANNELS.has(id)).map(({ value }) => value);
        if (lexical.length) {
          marginEnergy = lexical[0] + lexical.slice(1).reduce((sum, v) => sum + residualW * v, 0);
        }
      }
    }
    docAgg.set(path, baseEnergy);
    if (marginEnergy > 0) lexEnergies.push(marginEnergy);
  }
  lexEnergies.sort((a, b) => b - a);
  const lexTop1Margin = lexEnergies.length > 0 && lexEnergies[0] > 0
    ? (lexEnergies[0] - (lexEnergies[1] ?? 0)) / lexEnergies[0]
    : 0;
  const marginAtten = lexTop1Margin >= LEX_MARGIN_ATTEN_THRESHOLD
    ? Math.max(0.15, 1 - (lexTop1Margin - LEX_MARGIN_ATTEN_THRESHOLD) / 0.45)
    : 1.0;

  const phaseContribs = new Map();
  const ranked = [...docAgg.entries()]
    .map(([path, baseEnergy]) => {
      const famWeights = docFamilyWeights.get(path);
      const familyConsensusCount = famWeights?.size ?? 0;
      const hasSemanticOrHist = Boolean(famWeights?.has('F_hist') || famWeights?.has('F_sem'));
      let cEff = 0;
      if (famWeights && (hasSemanticOrHist || familyConsensusCount >= 3)) {
        for (const w of famWeights.values()) cEff += w;
      }
      cEff = round6(Math.min(4, cEff));
      const consensusMult = 1 + consensusAlpha * marginAtten * Math.max(0, cEff - 1);
      const rank = round6(baseEnergy * consensusMult);
      phaseContribs.set(path, {
        baseScore: round6(baseEnergy),
        familyConsensusCount,
        cEff,
        consensusMult: round6(consensusMult),
        lexTop1Margin: round6(lexTop1Margin),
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
