import { cmp } from '../util/sort.mjs';

const EPS = 1e-9;
const COMBMNZ_GAMMA = 0.15;
const CONFIDENT_PHI = 0.8;
const RRF_K = 40;
const FAMILY_SECONDARY_DAMP = 0.5;

const round = (value) => Math.round(value * 1e6) / 1e6;
const clamp = (low, high, value) => Math.min(high, Math.max(low, value));

// `minPhi` is the confidence floor; a channel that measures its own confidence passes 0.
export function computeQppMetrics(items, baseWeight, { minPhi = 0.25 } = {}) {
  if (!Array.isArray(items) || !items.length || !(baseWeight > 0)) {
    return { count: 0, nqc: 0, topGap: 0, phi: 0, effectiveWeight: 0, minScore: 0, maxScore: 0 };
  }
  const scores = items.map((entry, index) => (
    typeof entry === 'object' && typeof entry?.score === 'number' && Number.isFinite(entry.score)
      ? entry.score
      : 1 / (index + 1)
  ));
  const sorted = [...scores].sort((a, b) => b - a);
  const maxScore = sorted[0];
  const tailLen = Math.min(30, sorted.length);
  const minScore = sorted[tailLen - 1];

  if (sorted.length === 1) {
    const phi = maxScore > 0 ? 1 : minPhi;
    return {
      count: 1,
      nqc: 0,
      topGap: maxScore > 0 ? 1 : 0,
      phi,
      effectiveWeight: round(baseWeight * phi),
      minScore,
      maxScore,
    };
  }

  const k = Math.min(10, sorted.length);
  const m = Math.min(30, sorted.length);
  const topSlice = sorted.slice(0, k);
  const tailSlice = sorted.slice(0, m);
  const meanTail = tailSlice.reduce((sum, value) => sum + value, 0) / tailSlice.length + EPS;
  const meanTop = topSlice.reduce((sum, value) => sum + value, 0) / topSlice.length;
  const variance = topSlice.reduce((sum, value) => sum + (value - meanTop) ** 2, 0) / topSlice.length;
  const nqc = Math.sqrt(variance) / meanTail;
  const fifth = sorted[Math.min(4, sorted.length - 1)];
  const topGap = maxScore > 0 ? Math.max(0, (maxScore - fifth) / maxScore) : 0;
  const rawPhi = 0.6 * Math.min(2.0, nqc) + 0.4 * (2.0 * topGap);
  const phi = round(clamp(minPhi, 2.0, rawPhi));

  return {
    count: sorted.length,
    nqc: round(nqc),
    topGap: round(topGap),
    phi,
    effectiveWeight: round(baseWeight * phi),
    minScore,
    maxScore,
  };
}

// `families` maps a channel id to its evidence family. Channels that learn from the same
// source (commit_ir, commit_walk and translation all read commits) are not independent
// votes, so a family contributes its strongest list in full and the rest damped, and
// CombMNZ counts confident families instead of confident lists. Absent, every list votes
// alone: the v3 path stays byte-identical (ADR-291).
export function fuseQppChannels(lists, { k = RRF_K, gamma = COMBMNZ_GAMMA, families = null, secondaryDamp = FAMILY_SECONDARY_DAMP } = {}) {
  if (families) return fuseQppByFamily(lists, { k, gamma, families, secondaryDamp });
  const fused = new Map();
  const bestScore = new Map();
  const confidentSum = new Map();
  const byChannel = new Map();
  const channelStats = {};

  for (const list of lists ?? []) {
    const { id, qppId, items = [], weight = 1, maxPhi = 2.0 } = list;
    if (!Array.isArray(items) || !(weight > 0) || !items.length) continue;
    const minPhi = list.minPhi ?? 0.25;
    const rawMetrics = computeQppMetrics(items, weight, { minPhi });
    const phi = clamp(minPhi, maxPhi, rawMetrics.phi);
    const metrics = {
      ...rawMetrics,
      phi,
      effectiveWeight: round(weight * phi),
    };
    const key = qppId ?? (Object.hasOwn(channelStats, id) ? `${id}_2` : id);
    channelStats[key] = {
      baseWeight: round(weight),
      nqc: metrics.nqc,
      topGap: metrics.topGap,
      phi: metrics.phi,
      effectiveWeight: metrics.effectiveWeight,
    };
    const span = metrics.maxScore - metrics.minScore;
    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i];
      const path = typeof entry === 'string' ? entry : entry?.path;
      if (!path) continue;
      const rawScore = typeof entry === 'object' && typeof entry?.score === 'number' && Number.isFinite(entry.score)
        ? entry.score
        : 1 / (i + 1);
      const normScore = span > EPS
        ? clamp(0, 1, (rawScore - metrics.minScore) / span)
        : (items.length === 1 && metrics.maxScore > 0 ? 1 : (metrics.maxScore > 0 ? 0.5 : 0));
      const contrib = metrics.effectiveWeight * (0.7 / (k + i + 1) + 0.3 * normScore);
      fused.set(path, (fused.get(path) ?? 0) + contrib);
      const perChannel = byChannel.get(path) ?? {};
      perChannel[id] = (perChannel[id] ?? 0) + contrib;
      byChannel.set(path, perChannel);
      if (metrics.phi >= CONFIDENT_PHI) {
        confidentSum.set(path, (confidentSum.get(path) ?? 0) + metrics.phi);
      }
      if (typeof entry === 'object' && typeof entry?.score === 'number') {
        bestScore.set(path, Math.max(bestScore.get(path) ?? 0, entry.score));
      }
    }
  }

  // The multiplier scales the whole sum, so each channel's share is scaled by it too: the shares then
  // add up to the `rank` the path is sorted on.
  const contribs = new Map();
  const ranked = [...fused.entries()]
    .map(([path, base]) => {
      const mnz = 1 + gamma * (confidentSum.get(path) ?? 0);
      contribs.set(path, Object.fromEntries(Object.entries(byChannel.get(path)).map(([id, value]) => [id, round(value * mnz)])));
      return {
        path,
        rank: Math.round(base * mnz * 1e9) / 1e9,
        score: bestScore.get(path) ?? 0,
      };
    })
    .sort((a, b) => (a.rank !== b.rank ? (a.rank < b.rank ? 1 : -1) : cmp(a.path, b.path)));

  return { ranked, qpp: channelStats, contribs };
}

function fuseQppByFamily(lists, { k, gamma, families, secondaryDamp }) {
  const perPath = new Map();
  const bestScore = new Map();
  const channelStats = {};
  for (const list of lists ?? []) {
    const { id, qppId, items = [], weight = 1, maxPhi = 2.0 } = list;
    if (!Array.isArray(items) || !(weight > 0) || !items.length) continue;
    const minPhi = list.minPhi ?? 0.25;
    const raw = computeQppMetrics(items, weight, { minPhi });
    const phi = clamp(minPhi, maxPhi, raw.phi);
    const effectiveWeight = round(weight * phi);
    const key = qppId ?? (Object.hasOwn(channelStats, id) ? `${id}_2` : id);
    channelStats[key] = { baseWeight: round(weight), nqc: raw.nqc, topGap: raw.topGap, phi, effectiveWeight };
    const span = raw.maxScore - raw.minScore;
    const family = families[id] ?? id;
    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i];
      const path = typeof entry === 'string' ? entry : entry?.path;
      if (!path) continue;
      const hasScore = typeof entry === 'object' && typeof entry?.score === 'number' && Number.isFinite(entry.score);
      const rawScore = hasScore ? entry.score : 1 / (i + 1);
      const normScore = span > EPS
        ? clamp(0, 1, (rawScore - raw.minScore) / span)
        : (items.length === 1 && raw.maxScore > 0 ? 1 : (raw.maxScore > 0 ? 0.5 : 0));
      const contrib = effectiveWeight * (0.7 / (k + i + 1) + 0.3 * normScore);
      let byFamily = perPath.get(path);
      if (!byFamily) { byFamily = new Map(); perPath.set(path, byFamily); }
      let slot = byFamily.get(family);
      if (!slot) { slot = { contribs: [], confident: 0 }; byFamily.set(family, slot); }
      slot.contribs.push({ id, value: contrib });
      if (phi >= CONFIDENT_PHI) slot.confident = Math.max(slot.confident, phi);
      if (typeof entry === 'object' && typeof entry?.score === 'number') bestScore.set(path, Math.max(bestScore.get(path) ?? 0, entry.score));
    }
  }
  const contribs = new Map();
  const ranked = [...perPath.entries()].map(([path, byFamily]) => {
    let base = 0;
    let confident = 0;
    const shares = {};
    for (const family of [...byFamily.keys()].sort()) {
      const slot = byFamily.get(family);
      slot.contribs.sort((a, b) => b.value - a.value);
      base += slot.contribs[0].value + secondaryDamp * slot.contribs.slice(1).reduce((sum, c) => sum + c.value, 0);
      confident += slot.confident;
      slot.contribs.forEach(({ id, value }, i) => { shares[id] = (shares[id] ?? 0) + (i === 0 ? value : secondaryDamp * value); });
    }
    const mnz = 1 + gamma * confident;
    contribs.set(path, Object.fromEntries(Object.entries(shares).map(([id, value]) => [id, round(value * mnz)])));
    return { path, rank: Math.round(base * mnz * 1e9) / 1e9, score: bestScore.get(path) ?? 0 };
  }).sort((a, b) => (a.rank !== b.rank ? (a.rank < b.rank ? 1 : -1) : cmp(a.path, b.path)));
  return { ranked, qpp: channelStats, contribs };
}
