import { dirname } from 'node:path';

import { isMetaDocPath } from '../brief/kind.mjs';
import { cmp } from '../util/sort.mjs';
import { channelFamilyOf } from './phase-fusion.mjs';

export const DIVERSIFY_DEFAULTS = Object.freeze({
  protectedHead: 3,
  windowEnd: 20,
  beta: 0.25,
  lambda: 0.20,
  coverageDecay: 0.85,
});

export const XQUAD_DEFAULTS = Object.freeze({
  protectedHead: 3,
  windowEnd: 20,
  lambda: 0.15,
  coverageDecay: 0.85,
});

const FAMILY_PRIOR_WEIGHTS = Object.freeze({
  concept: 0.40,
  sub: 0.25,
  role: 0.20,
  family: 0.15,
});

function roleTemplateOf(path) {
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const tpl = base.replace(/^[^.]+/, '{x}');
  return `${dir}${tpl}`;
}

function fileKindOf(path) {
  const lower = path.toLowerCase();
  if (/(^|\/)(test|tests|spec|__tests__)(\/|$)|\.(test|spec)\./.test(lower)) return 'spec';
  if (/(^|\/)docs?(\/|$)|\.(md|mdx|rst|txt)$/.test(lower)) return 'doc';
  if (/\.(json|ya?ml|toml|ini|conf|lock)$|(^|\/)(package\.json|tsconfig|simt\.json)$/.test(lower)) return 'config';
  return 'code';
}

function subsystemOf(path) {
  const d = dirname(path);
  if (!d || d === '.') return '.';
  const parts = d.split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function buildFamilyMembership(lists) {
  const map = new Map();
  for (const list of lists ?? []) {
    if (!list?.id || !Array.isArray(list.items) || (list.weight ?? 1) <= 0) continue;
    const fam = channelFamilyOf(list.id);
    const lim = Math.min(25, list.items.length);
    for (let i = 0; i < lim; i += 1) {
      const p = list.items[i]?.path;
      if (!p) continue;
      let set = map.get(p);
      if (!set) { set = new Set(); map.set(p, set); }
      set.add(fam);
    }
  }
  return map;
}

function buildAspects(pool, {
  queryTerms = [],
  termWeights = null,
  docTokensByPath = null,
  grammarRoles = null,
  lists = null,
  coverageDecay = DIVERSIFY_DEFAULTS.coverageDecay,
  intent = 'default',
  isMeta = null,
} = {}) {
  const buckets = { concept: [], sub: [], role: [], family: [] };
  const metaCheck = isMeta ?? isMetaDocPath;
  const allowNovelAspect = (path) => {
    if (intent !== 'docs' && metaCheck(path)) return false;
    if (intent !== 'config' && fileKindOf(path) === 'config') return false;
    return true;
  };

  // 1. Top-8 query key concepts (weight 0.40)
  const rankedTerms = [...new Set(queryTerms.filter(Boolean))]
    .map((term) => ({ term, w: termWeights?.get(term) ?? 1 }))
    .filter((t) => t.w > 0)
    .sort((a, b) => b.w - a.w || cmp(a.term, b.term))
    .slice(0, 8);
  for (const { term, w } of rankedTerms) {
    const coveredBy = new Set();
    for (const row of pool) {
      if (docTokensByPath?.get(row.path)?.has(term)) coveredBy.add(row.path);
    }
    if (coveredBy.size > 0) buckets.concept.push({ id: `concept:${term}`, rawW: w, coveredBy });
  }

  // 2. Directory subsystems (weight 0.25)
  const bySub = new Map();
  for (const row of pool) {
    if (!allowNovelAspect(row.path)) continue;
    const sub = subsystemOf(row.path);
    let set = bySub.get(sub);
    if (!set) { set = new Set(); bySub.set(sub, set); }
    set.add(row.path);
  }
  for (const [sub, coveredBy] of bySub) {
    buckets.sub.push({ id: `sub:${sub}`, rawW: 1, coveredBy });
  }

  // 3. Grammar templates + file kinds {code, doc, config, spec} (weight 0.20)
  const byRole = new Map();
  for (const row of pool) {
    if (!allowNovelAspect(row.path)) continue;
    const role = grammarRoles?.get(row.path) ?? `${fileKindOf(row.path)}:${roleTemplateOf(row.path)}`;
    let set = byRole.get(role);
    if (!set) { set = new Set(); byRole.set(role, set); }
    set.add(row.path);
  }
  for (const [role, coveredBy] of byRole) {
    buckets.role.push({ id: `role:${role}`, rawW: 1, coveredBy });
  }

  // 4. Evidence family origins {F_lex, F_hist, F_sem, F_graph} (weight 0.15)
  const famMap = buildFamilyMembership(lists);
  const byFam = new Map();
  for (const row of pool) {
    const fams = row.families ?? famMap.get(row.path);
    if (!fams) continue;
    for (const fam of fams) {
      let set = byFam.get(fam);
      if (!set) { set = new Set(); byFam.set(fam, set); }
      set.add(row.path);
    }
  }
  for (const [fam, coveredBy] of byFam) {
    buckets.family.push({ id: `family:${fam}`, rawW: 1, coveredBy });
  }

  // Normalize weights across present families using FAMILY_PRIOR_WEIGHTS
  const aspects = [];
  let totalFamMass = 0;
  for (const [key, items] of Object.entries(buckets)) {
    if (items.length > 0) totalFamMass += FAMILY_PRIOR_WEIGHTS[key];
  }
  if (!(totalFamMass > 0)) return aspects;

  for (const [key, items] of Object.entries(buckets)) {
    if (!items.length) continue;
    const famShare = FAMILY_PRIOR_WEIGHTS[key] / totalFamMass;
    let rawSum = 0;
    for (const item of items) rawSum += item.rawW;
    for (const item of items) {
      aspects.push({
        id: item.id,
        weight: famShare * (item.rawW / (rawSum || 1)),
        coveredBy: item.coveredBy,
        vTgt: coverageDecay,
      });
    }
  }
  return aspects;
}

/**
 * Conservative protected-head `xQuAD` diversification over ranks `4..20` (`v4`).
 */
export function diversifyXquad(ranked, {
  protectedHead = XQUAD_DEFAULTS.protectedHead,
  windowEnd = XQUAD_DEFAULTS.windowEnd,
  lambda = XQUAD_DEFAULTS.lambda,
  coverageDecay = XQUAD_DEFAULTS.coverageDecay,
  queryTerms = [],
  termWeights = null,
  docTokensByPath = null,
  intent = 'default',
  isMeta = null,
} = {}) {
  if (!Array.isArray(ranked) || ranked.length <= protectedHead + 1) {
    return { ranked: ranked ?? [], diversified: [] };
  }
  const head = ranked.slice(0, protectedHead);
  const windowSlice = ranked.slice(protectedHead, windowEnd);
  const tail = ranked.slice(windowEnd);
  const pool = [...head, ...windowSlice];
  const metaCheck = isMeta ?? isMetaDocPath;

  const aspects = [];
  const rankedTerms = [...new Set(queryTerms.filter(Boolean))]
    .map((term) => ({ term, w: termWeights?.get(term) ?? 1 }))
    .filter((t) => t.w > 0)
    .sort((a, b) => b.w - a.w || cmp(a.term, b.term))
    .slice(0, 8);
  let rawSum = 0;
  for (const { term, w } of rankedTerms) {
    const coveredBy = new Set();
    for (const row of pool) {
      if (docTokensByPath?.get(row.path)?.has(term)) coveredBy.add(row.path);
    }
    if (coveredBy.size > 0) {
      aspects.push({ id: `concept:${term}`, rawW: w, coveredBy });
      rawSum += w;
    }
  }
  const bySub = new Map();
  for (const row of pool) {
    if ((intent !== 'docs' && metaCheck(row.path)) || (intent !== 'config' && fileKindOf(row.path) === 'config')) continue;
    const sub = subsystemOf(row.path);
    let set = bySub.get(sub);
    if (!set) { set = new Set(); bySub.set(sub, set); }
    set.add(row.path);
  }
  for (const [sub, coveredBy] of bySub) {
    aspects.push({ id: `sub:${sub}`, rawW: 0.5, coveredBy });
    rawSum += 0.5;
  }
  if (!aspects.length || !(rawSum > 0)) {
    return { ranked, diversified: [] };
  }
  for (const a of aspects) a.weight = a.rawW / rawSum;

  const M = aspects.length;
  const unmet = new Float64Array(M);
  for (let i = 0; i < M; i += 1) {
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
    let bestGain = 0;
    for (let r = 0; r < remaining.length; r += 1) {
      const cand = remaining[r];
      let gain = 0;
      for (let i = 0; i < M; i += 1) {
        if (aspects[i].coveredBy.has(cand.item.path)) {
          gain += aspects[i].weight * unmet[i];
        }
      }
      const obj = (1 - lambda) * cand.rel + lambda * gain;
      if (
        obj > bestObj + 1e-12
        || (Math.abs(obj - bestObj) <= 1e-12
          && (cand.origIdx < remaining[bestPos].origIdx
            || (cand.origIdx === remaining[bestPos].origIdx && cmp(cand.item.path, remaining[bestPos].item.path) < 0)))
      ) {
        bestObj = obj;
        bestPos = r;
        bestGain = gain;
      }
    }
    const [chosen] = remaining.splice(bestPos, 1);
    selected.push(chosen.item);
    diversified.push({
      path: chosen.item.path,
      rank: protectedHead + selected.length,
      fromRank: protectedHead + chosen.origIdx + 1,
      xquadScore: Math.round(bestObj * 1e6) / 1e6,
      diversityGain: Math.round(bestGain * 1e6) / 1e6,
    });
    for (let i = 0; i < M; i += 1) {
      if (aspects[i].coveredBy.has(chosen.item.path)) unmet[i] *= (1 - coverageDecay);
    }
  }
  return { ranked: [...head, ...selected, ...tail], diversified };
}

/**
 * `VRisker` CVaR risk-minimizing tail diversification over ranks `4..20`
 * (`protectedHead = 3` strictly locked, `beta = 0.25`, `lambda = 0.20`).
 */
export function diversifyRankedList(ranked, {
  protectedHead = DIVERSIFY_DEFAULTS.protectedHead,
  windowEnd = DIVERSIFY_DEFAULTS.windowEnd,
  beta = DIVERSIFY_DEFAULTS.beta,
  lambda = DIVERSIFY_DEFAULTS.lambda,
  coverageDecay = DIVERSIFY_DEFAULTS.coverageDecay,
  queryTerms = [],
  termWeights = null,
  docTokensByPath = null,
  grammarRoles = null,
  lists = null,
  intent = 'default',
  isMeta = null,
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
    lists,
    coverageDecay,
    intent,
    isMeta,
  });
  if (!aspects.length) {
    return { ranked, diversified: [] };
  }

  // Track satisfaction v(a | S) = 1 - prod_{d in S}(1 - cov(d, a))
  const M = aspects.length;
  const unmet = new Float64Array(M);
  for (let i = 0; i < M; i += 1) {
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
  const losses = new Float64Array(M);
  const sortedLosses = new Float64Array(M);
  const tailRank = Math.max(0, Math.min(M - 1, Math.floor((1 - beta) * (M - 1))));

  while (remaining.length > 0) {
    for (let i = 0; i < M; i += 1) {
      const sat = 1 - unmet[i];
      const l = Math.max(0, aspects[i].vTgt - sat);
      losses[i] = l;
      sortedLosses[i] = l;
    }
    sortedLosses.sort();
    const zeta = sortedLosses[tailRank];

    let maxPossibleCvarGain = 0;
    for (let i = 0; i < M; i += 1) {
      if (losses[i] < zeta - 1e-12) continue;
      const nextSat = 1 - unmet[i] * (1 - coverageDecay);
      const nextLoss = Math.max(0, aspects[i].vTgt - nextSat);
      maxPossibleCvarGain += aspects[i].weight * (losses[i] - nextLoss);
    }

    let bestPos = 0;
    let bestObj = -Infinity;
    let bestCvarGain = 0;

    for (let r = 0; r < remaining.length; r += 1) {
      const cand = remaining[r];
      let rawCvarGain = 0;
      for (let i = 0; i < M; i += 1) {
        if (losses[i] < zeta - 1e-12) continue;
        if (!aspects[i].coveredBy.has(cand.item.path)) continue;
        const nextSat = 1 - unmet[i] * (1 - coverageDecay);
        const nextLoss = Math.max(0, aspects[i].vTgt - nextSat);
        rawCvarGain += aspects[i].weight * (losses[i] - nextLoss);
      }
      const cvarGain = maxPossibleCvarGain > 1e-12
        ? Math.min(1, Math.max(0, rawCvarGain / maxPossibleCvarGain))
        : 0;
      const obj = (1 - lambda) * cand.rel + lambda * cvarGain;
      if (
        obj > bestObj + 1e-12
        || (Math.abs(obj - bestObj) <= 1e-12
          && (cand.origIdx < remaining[bestPos].origIdx
            || (cand.origIdx === remaining[bestPos].origIdx && cmp(cand.item.path, remaining[bestPos].item.path) < 0)))
      ) {
        bestObj = obj;
        bestPos = r;
        bestCvarGain = cvarGain;
      }
    }

    const [chosen] = remaining.splice(bestPos, 1);
    selected.push(chosen.item);
    diversified.push({
      path: chosen.item.path,
      rank: protectedHead + selected.length,
      fromRank: protectedHead + chosen.origIdx + 1,
      vriskerScore: Math.round(bestObj * 1e6) / 1e6,
      cvarGain: Math.round(bestCvarGain * 1e6) / 1e6,
    });

    for (let i = 0; i < M; i += 1) {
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
