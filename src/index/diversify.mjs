import { dirname } from 'node:path';

import { cmp } from '../util/sort.mjs';

export const DIVERSIFY_DEFAULTS = Object.freeze({
  protectedHead: 3,
  windowEnd: 30,
  lambda: 0.5,
  coverageDecay: 0.85,
});

function roleTemplateOf(path) {
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const tpl = base.replace(/^[^.]+/, '{x}');
  return `${dir}${tpl}`;
}

function subsystemOf(path) {
  const d = dirname(path);
  if (!d || d === '.') return '.';
  const parts = d.split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function buildAspects(pool, {
  queryTerms = [],
  termWeights = null,
  docTokensByPath = null,
  grammarRoles = null,
} = {}) {
  const aspects = [];

  // 1. Query key concepts (R08)
  for (const term of queryTerms) {
    if (!term) continue;
    const w = termWeights?.get(term) ?? 1;
    if (!(w > 0)) continue;
    const coveredBy = new Set();
    for (const row of pool) {
      if (docTokensByPath?.get(row.path)?.has(term)) coveredBy.add(row.path);
    }
    if (coveredBy.size > 0) {
      aspects.push({ id: `concept:${term}`, weight: w, coveredBy });
    }
  }

  // 2. Subsystems (directory)
  const bySub = new Map();
  for (const row of pool) {
    const sub = subsystemOf(row.path);
    let set = bySub.get(sub);
    if (!set) {
      set = new Set();
      bySub.set(sub, set);
    }
    set.add(row.path);
  }
  const subWeight = bySub.size > 0 ? 0.6 / bySub.size : 0;
  for (const [sub, coveredBy] of bySub) {
    aspects.push({ id: `sub:${sub}`, weight: subWeight, coveredBy });
  }

  // 3. Change-grammar roles (R07)
  const byRole = new Map();
  for (const row of pool) {
    const role = grammarRoles?.get(row.path) ?? roleTemplateOf(row.path);
    if (!role) continue;
    let set = byRole.get(role);
    if (!set) {
      set = new Set();
      byRole.set(role, set);
    }
    set.add(row.path);
  }
  const roleWeight = byRole.size > 0 ? 0.4 / byRole.size : 0;
  for (const [role, coveredBy] of byRole) {
    aspects.push({ id: `role:${role}`, weight: roleWeight, coveredBy });
  }

  let sum = 0;
  for (const a of aspects) sum += a.weight;
  if (sum > 0) {
    for (const a of aspects) a.weight /= sum;
  }
  return aspects;
}

/**
 * Protected-head xQuAD diversification over ranks 4..30 (`protectedHead = 3`, `lambda = 0.5`).
 * Ranks 1..3 remain byte-identically fixed.
 */
export function diversifyRankedList(ranked, {
  protectedHead = DIVERSIFY_DEFAULTS.protectedHead,
  windowEnd = DIVERSIFY_DEFAULTS.windowEnd,
  lambda = DIVERSIFY_DEFAULTS.lambda,
  coverageDecay = DIVERSIFY_DEFAULTS.coverageDecay,
  queryTerms = [],
  termWeights = null,
  docTokensByPath = null,
  grammarRoles = null,
} = {}) {
  if (!Array.isArray(ranked) || ranked.length <= protectedHead + 1) {
    return { ranked: ranked ?? [], diversified: [] };
  }

  const head = ranked.slice(0, protectedHead);
  const windowSlice = ranked.slice(protectedHead, windowEnd);
  const tail = ranked.slice(windowEnd);
  const pool = [...head, ...windowSlice];

  const aspects = buildAspects(pool, {
    queryTerms,
    termWeights,
    docTokensByPath,
    grammarRoles,
  });

  if (!aspects.length) {
    return { ranked, diversified: [] };
  }

  // Track residual unmet probability per aspect after the fixed protected head
  const unmet = new Float64Array(aspects.length);
  for (let i = 0; i < aspects.length; i += 1) {
    let rem = 1;
    for (const item of head) {
      if (aspects[i].coveredBy.has(item.path)) rem *= (1 - coverageDecay);
    }
    unmet[i] = rem;
  }

  const maxScore = windowSlice[0]?.rank ?? 1;
  const minScore = windowSlice[windowSlice.length - 1]?.rank ?? 0;
  const span = maxScore - minScore;

  const remaining = windowSlice.map((item, idx) => ({
    item,
    origIdx: idx,
    rel: minScore >= 0 && maxScore > 0
      ? item.rank / maxScore
      : (span > 1e-9 ? (item.rank - minScore + 0.25 * span) / (1.25 * span) : 1 / (idx + 1)),
  }));

  const selected = [];
  const diversified = [];

  while (remaining.length > 0) {
    let bestPos = 0;
    let bestObj = -Infinity;
    let bestDivGain = 0;

    for (let r = 0; r < remaining.length; r += 1) {
      const cand = remaining[r];
      let divGain = 0;
      for (let i = 0; i < aspects.length; i += 1) {
        if (aspects[i].coveredBy.has(cand.item.path)) {
          divGain += aspects[i].weight * unmet[i];
        }
      }
      const obj = (1 - lambda) * cand.rel + lambda * divGain;
      if (
        obj > bestObj + 1e-12
        || (Math.abs(obj - bestObj) <= 1e-12
          && (cand.origIdx < remaining[bestPos].origIdx
            || (cand.origIdx === remaining[bestPos].origIdx && cmp(cand.item.path, remaining[bestPos].item.path) < 0)))
      ) {
        bestObj = obj;
        bestPos = r;
        bestDivGain = divGain;
      }
    }

    const [chosen] = remaining.splice(bestPos, 1);
    selected.push(chosen.item);
    diversified.push({
      path: chosen.item.path,
      rank: protectedHead + selected.length,
      fromRank: protectedHead + chosen.origIdx + 1,
      xquadScore: Math.round(bestObj * 1e6) / 1e6,
      diversityGain: Math.round(bestDivGain * 1e6) / 1e6,
    });

    for (let i = 0; i < aspects.length; i += 1) {
      if (aspects[i].coveredBy.has(chosen.item.path)) {
        unmet[i] *= (1 - coverageDecay);
      }
    }
  }

  return {
    ranked: [...head, ...selected, ...tail],
    diversified,
  };
}
