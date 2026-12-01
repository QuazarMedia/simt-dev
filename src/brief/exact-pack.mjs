import { SECTIONS } from './packet.mjs';

export const MAX_EXACT_ITEMS = 64;
export const MAX_EXACT_BUDGET = 8192;
export const MAX_SUBTASKS = 12;

const REPR_WEIGHT = 0.20;
const FACET_DIV_WEIGHT = 0.15;

const POPCOUNT12 = new Uint8Array(1 << MAX_SUBTASKS);
for (let i = 1; i < POPCOUNT12.length; i += 1) {
  POPCOUNT12[i] = POPCOUNT12[i >> 1] + (i & 1);
}

/**
 * Compare two item-selection BigInt masks by earliest differing item in canonical order.
 * Returns < 0 if `a` prefers an earlier item (better tie-break).
 */
function compareChoiceOrder(a, b) {
  if (a === b) return 0;
  const diff = a ^ b;
  const lsb = diff & -diff;
  return (a & lsb) !== 0n ? -1 : 1;
}

function buildEvaluator(model, hard, soft, { eps = 0.05, lambda = 0.35 } = {}) {
  const subtaskIds = [...new Set(
    [...hard, ...soft].flatMap((row) => row.subtasks.map(({ subtask }) => subtask)),
  )].filter((id) => Number.isFinite(id) && id > 0).sort((a, b) => a - b);

  if (subtaskIds.length === 0 || subtaskIds.length > MAX_SUBTASKS) return null;

  const subtaskIdx = new Map(subtaskIds.map((id, i) => [id, i]));
  const facetNames = [...new Set([...SECTIONS, ...[...hard, ...soft].flatMap((r) => r.effects.map((e) => e.facet))])];
  const facetIdx = new Map(facetNames.map((f, i) => [f, i]));

  const K = subtaskIds.length;
  const F = facetNames.length;

  // Determine per-subtask max FILES relevance score so primary anchors are prioritized
  // over cheap non-FILES lines (e.g., TESTS/CAUTIONS) under tight budgets.
  const maxFileScore = new Float64Array(K);
  for (const row of [...hard, ...soft]) {
    if (row.section !== 'FILES') continue;
    const uw = row.utilityWeight ?? 1;
    for (const entry of row.subtasks) {
      const bit = subtaskIdx.get(entry.subtask);
      if (bit === undefined) continue;
      const s = entry.score * uw;
      if (s > maxFileScore[bit]) maxFileScore[bit] = s;
    }
  }

  const taskGroupIds = new Map();
  const facetGroupIds = new Map();
  const groupCounts = new Map();
  for (const row of [...hard, ...soft]) {
    const seenRowKeys = new Set();
    for (const eff of row.effects) {
      if (eff.isFloor) continue;
      if (Number.isFinite(eff.subtask) && eff.subtask > 0) {
        const key = `t:${eff.subtask}:${eff.group}`;
        if (!seenRowKeys.has(key)) {
          seenRowKeys.add(key);
          groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
        }
        if (!taskGroupIds.has(key)) taskGroupIds.set(key, taskGroupIds.size);
      }
      const fKey = `f:${eff.facet}:${eff.group}`;
      if (!seenRowKeys.has(fKey)) {
        seenRowKeys.add(fKey);
        groupCounts.set(fKey, (groupCounts.get(fKey) ?? 0) + 1);
      }
      if (!facetGroupIds.has(fKey)) facetGroupIds.set(fKey, facetGroupIds.size);
    }
  }
  const hasFloorEffects = [...hard, ...soft].some((r) => r.effects.some((e) => e.isFloor));
  const hasSharedGroups = [...groupCounts.values()].some((c) => c > 1);

  const encodeRow = (row, origIndex) => {
    let subtaskMask = 0;
    let primaryMask = 0;
    const uw = row.utilityWeight ?? 1;
    for (const entry of row.subtasks) {
      const bit = subtaskIdx.get(entry.subtask);
      if (bit === undefined) continue;
      subtaskMask |= (1 << bit);
      if (row.section === 'FILES' && maxFileScore[bit] > 0 && entry.score * uw >= 0.75 * maxFileScore[bit] - 1e-12) {
        primaryMask |= (1 << bit);
      }
    }
    const taskEffects = [];
    const facetEffects = [];
    const floorEffects = [];
    let facetMask = 0;
    for (const eff of row.effects) {
      if (eff.isFloor) {
        floorEffects.push({ fIdx: facetIdx.get(eff.facet), weight: eff.facetWeight * uw });
        continue;
      }
      if (Number.isFinite(eff.subtask) && eff.subtask > 0) {
        taskEffects.push({
          kIdx: subtaskIdx.get(eff.subtask),
          gIdx: taskGroupIds.get(`t:${eff.subtask}:${eff.group}`),
          score: eff.score,
          weightedScore: eff.score * eff.facetWeight * uw,
          taskWeight: eff.taskWeight,
          facetWeight: eff.facetWeight * uw,
        });
      }
      const fBit = facetIdx.get(eff.facet);
      if (fBit !== undefined && fBit < 31) facetMask |= (1 << fBit);
      facetEffects.push({
        fIdx: fBit,
        gIdx: facetGroupIds.get(`f:${eff.facet}:${eff.group}`),
        score: eff.score,
        weight: lambda * eff.facetWeight * uw,
      });
    }
    return {
      row,
      origIndex,
      cost: row.bytes,
      primaryMask,
      subtaskMask,
      facetMask,
      taskEffects,
      facetEffects,
      floorEffects,
    };
  };

  // Compute exact 4-term submodular gain with zero heap allocations for upper-bound/pruning checks.
  const evalDelta = (state, enc) => {
    let delta = 0;
    if (hasFloorEffects) {
      for (let i = 0; i < enc.floorEffects.length; i += 1) {
        const eff = enc.floorEffects[i];
        if (!state.floorHit[eff.fIdx]) delta += eff.weight;
      }
    }
    for (let i = 0; i < enc.taskEffects.length; i += 1) {
      const eff = enc.taskEffects[i];
      const prevBest = hasSharedGroups ? state.taskGroupBest[eff.gIdx] : 0;
      const inc = eff.score - prevBest;
      if (inc > 0) {
        const cur = state.taskCov[eff.kIdx];
        const wInc = inc * eff.facetWeight;
        const nashGain = eff.taskWeight * Math.log((eps + cur + wInc) / (eps + cur));
        const reprGain = REPR_WEIGHT * eff.taskWeight * Math.log((1 + cur + wInc) / (1 + cur));
        delta += nashGain + reprGain;
      }
    }
    for (let i = 0; i < enc.facetEffects.length; i += 1) {
      const eff = enc.facetEffects[i];
      const prevBest = hasSharedGroups ? state.facetGroupBest[eff.gIdx] : 0;
      const inc = eff.score - prevBest;
      if (inc > 0) {
        const cur = state.facetCov[eff.fIdx];
        delta += eff.weight * (Math.sqrt(cur + inc) - Math.sqrt(cur));
      }
    }
    const newFacets = enc.facetMask & ~state.facetHitMask;
    if (newFacets !== 0) {
      let bits = newFacets;
      let count = 0;
      while (bits) {
        bits &= bits - 1;
        count += 1;
      }
      delta += FACET_DIV_WEIGHT * count;
    }
    return delta;
  };

  const applyEncoded = (state, enc, precomputedDelta = null) => {
    const taskCov = new Float64Array(state.taskCov);
    const facetCov = new Float64Array(state.facetCov);
    const floorHit = hasFloorEffects ? new Uint8Array(state.floorHit) : null;
    const taskGroupBest = hasSharedGroups ? new Float64Array(state.taskGroupBest) : null;
    const facetGroupBest = hasSharedGroups ? new Float64Array(state.facetGroupBest) : null;

    let delta = precomputedDelta ?? 0;
    const needDelta = precomputedDelta === null;
    if (hasFloorEffects) {
      for (let i = 0; i < enc.floorEffects.length; i += 1) {
        const eff = enc.floorEffects[i];
        if (!floorHit[eff.fIdx]) {
          floorHit[eff.fIdx] = 1;
          if (needDelta) delta += eff.weight;
        }
      }
    }
    for (let i = 0; i < enc.taskEffects.length; i += 1) {
      const eff = enc.taskEffects[i];
      const prevBest = taskGroupBest ? taskGroupBest[eff.gIdx] : 0;
      const inc = eff.score - prevBest;
      if (inc > 0) {
        const cur = taskCov[eff.kIdx];
        const wInc = inc * eff.facetWeight;
        if (needDelta) {
          delta += eff.taskWeight * Math.log((eps + cur + wInc) / (eps + cur));
          delta += REPR_WEIGHT * eff.taskWeight * Math.log((1 + cur + wInc) / (1 + cur));
        }
        taskCov[eff.kIdx] = cur + wInc;
        if (taskGroupBest) taskGroupBest[eff.gIdx] = eff.score;
      }
    }
    for (let i = 0; i < enc.facetEffects.length; i += 1) {
      const eff = enc.facetEffects[i];
      const prevBest = facetGroupBest ? facetGroupBest[eff.gIdx] : 0;
      const inc = eff.score - prevBest;
      if (inc > 0) {
        const cur = facetCov[eff.fIdx];
        if (needDelta) delta += eff.weight * (Math.sqrt(cur + inc) - Math.sqrt(cur));
        facetCov[eff.fIdx] = cur + inc;
        if (facetGroupBest) facetGroupBest[eff.gIdx] = eff.score;
      }
    }
    const nextFacetHitMask = state.facetHitMask | enc.facetMask;
    if (needDelta) {
      let newFacets = enc.facetMask & ~state.facetHitMask;
      while (newFacets) {
        newFacets &= newFacets - 1;
        delta += FACET_DIV_WEIGHT;
      }
    }
    return {
      bytes: state.bytes + enc.cost,
      primaryMask: state.primaryMask | enc.primaryMask,
      mask: state.mask | enc.subtaskMask,
      facetHitMask: nextFacetHitMask,
      nash: state.nash + delta,
      choice: enc.origIndex >= 0 ? (state.choice | (1n << BigInt(enc.origIndex))) : state.choice,
      taskCov,
      facetCov,
      floorHit,
      taskGroupBest,
      facetGroupBest,
    };
  };

  let initState = {
    bytes: 0,
    primaryMask: 0,
    mask: 0,
    facetHitMask: 0,
    nash: 0,
    choice: 0n,
    taskCov: new Float64Array(K),
    facetCov: new Float64Array(F),
    floorHit: hasFloorEffects ? new Uint8Array(F) : null,
    taskGroupBest: hasSharedGroups ? new Float64Array(taskGroupIds.size) : null,
    facetGroupBest: hasSharedGroups ? new Float64Array(facetGroupIds.size) : null,
  };
  for (const row of hard) {
    initState = applyEncoded(initState, encodeRow(row, -1));
  }

  return { K, initState, encodeRow, evalDelta, applyEncoded };
}

function isBetterState(a, b) {
  const pa = POPCOUNT12[a.primaryMask];
  const pb = POPCOUNT12[b.primaryMask];
  if (pa !== pb) return pa > pb;
  const fa = POPCOUNT12[a.mask];
  const fb = POPCOUNT12[b.mask];
  if (fa !== fb) return fa > fb;
  const diff = a.nash - b.nash;
  if (Math.abs(diff) > 1e-11) return diff > 0;
  if (a.bytes !== b.bytes) return a.bytes < b.bytes;
  return compareChoiceOrder(a.choice, b.choice) < 0;
}

function prepruneSoftCandidates(hard, soft, maxSoft, budget, hardBytes) {
  if (maxSoft <= 0) return null;
  const subtaskIds = [...new Set(
    [...hard, ...soft].flatMap((row) => row.subtasks.map(({ subtask }) => subtask)),
  )].filter((id) => Number.isFinite(id) && id > 0).sort((a, b) => a - b);
  if (subtaskIds.length === 0 || subtaskIds.length > MAX_SUBTASKS) return null;

  const K = subtaskIds.length;
  const subtaskIdx = new Map(subtaskIds.map((id, i) => [id, i]));
  const maxFileScore = new Float64Array(K);
  for (const row of [...hard, ...soft]) {
    if (row.section !== 'FILES') continue;
    const uw = row.utilityWeight ?? 1;
    for (const entry of row.subtasks) {
      const bit = subtaskIdx.get(entry.subtask);
      if (bit === undefined) continue;
      const s = entry.score * uw;
      if (s > maxFileScore[bit]) maxFileScore[bit] = s;
    }
  }

  const meta = soft.map((row, idx) => {
    const uw = row.utilityWeight ?? 1;
    const scores = new Map();
    const primaryBits = [];
    let maxScore = 0;
    for (const entry of row.subtasks) {
      const bit = subtaskIdx.get(entry.subtask);
      if (bit === undefined) continue;
      const s = entry.score * uw;
      scores.set(bit, Math.max(scores.get(bit) ?? 0, s));
      if (s > maxScore) maxScore = s;
      if (row.section === 'FILES' && maxFileScore[bit] > 0 && s >= 0.75 * maxFileScore[bit] - 1e-12) {
        primaryBits.push(bit);
      }
    }
    const cost = Math.max(1, row.bytes);
    const fits = hardBytes + row.bytes <= budget;
    return {
      idx,
      row,
      fits,
      scores,
      primaryBits,
      maxScore,
      density: (maxScore > 0 ? maxScore : uw) / (cost ** 0.75),
    };
  });

  const picked = new Set();
  const pick = (idx) => {
    if (picked.size >= maxSoft || picked.has(idx)) return false;
    picked.add(idx);
    return true;
  };

  // 1. Retain primary FILES anchors for all K subtasks first
  for (let k = 0; k < K && picked.size < maxSoft; k += 1) {
    const cands = meta
      .filter((m) => m.fits && m.primaryBits.includes(k))
      .sort((a, b) => (b.scores.get(k) ?? 0) - (a.scores.get(k) ?? 0) || a.row.bytes - b.row.bytes || a.idx - b.idx);
    if (cands.length) pick(cands[0].idx);
  }
  const extraPrimary = meta
    .filter((m) => !picked.has(m.idx) && m.fits && m.primaryBits.length > 0)
    .sort((a, b) => b.primaryBits.length - a.primaryBits.length || b.maxScore - a.maxScore || a.row.bytes - b.row.bytes || a.idx - b.idx);
  for (const m of extraPrimary) {
    if (picked.size >= maxSoft) break;
    pick(m.idx);
  }

  // 2. Top-utility per-subtask TESTS then secondary FILES
  for (const sec of ['TESTS', 'FILES']) {
    for (let k = 0; k < K && picked.size < maxSoft; k += 1) {
      const cands = meta
        .filter((m) => !picked.has(m.idx) && m.fits && m.row.section === sec && m.scores.has(k))
        .sort((a, b) => (b.scores.get(k) ?? 0) - (a.scores.get(k) ?? 0) || a.row.bytes - b.row.bytes || a.idx - b.idx);
      if (cands.length) pick(cands[0].idx);
    }
  }

  // 3. Remaining highest marginal-density soft candidates
  const rest = meta
    .filter((m) => !picked.has(m.idx))
    .sort((a, b) => Number(b.fits) - Number(a.fits) || b.density - a.density || a.row.bytes - b.row.bytes || a.idx - b.idx);
  for (const m of rest) {
    if (picked.size >= maxSoft) break;
    pick(m.idx);
  }

  return soft.filter((_, idx) => picked.has(idx));
}

/**
 * Anchor-first two-tier exact lexicographic DP packer:
 *   1. Maximises subtasks covered by a primary FILES anchor (primaryMask)
 *   2. Maximises total subtasks covered across all facets (subtaskMask)
 *   3. Maximises 4-term submodular utility (Nash + repr + facet diversity)
 *   4. Exact byte cost, deterministic item-order tie-break
 */
export function packExactLeximin(model, hard, soft, budget, { eps = 0.05, lambda = 0.35 } = {}) {
  if (budget <= 0 || budget > MAX_EXACT_BUDGET) return null;
  if (hard.some((r) => r.covers !== null) || soft.some((r) => r.covers !== null)) return null;

  const hardBytes = hard.reduce((sum, r) => sum + r.bytes, 0);
  if (hardBytes > budget) return null;

  let activeSoft = soft;
  if (hard.length + soft.length > MAX_EXACT_ITEMS) {
    activeSoft = prepruneSoftCandidates(hard, soft, MAX_EXACT_ITEMS - hard.length, budget, hardBytes);
    if (!activeSoft) return null;
  }

  const ctx = buildEvaluator(model, hard, activeSoft, { eps, lambda });
  if (!ctx) return null;

  const { K, initState, encodeRow, evalDelta, applyEncoded } = ctx;
  const emptyRefState = {
    ...initState,
    facetHitMask: 0,
    taskCov: new Float64Array(initState.taskCov.length),
    facetCov: new Float64Array(initState.facetCov.length),
    floorHit: initState.floorHit ? new Uint8Array(initState.floorHit.length) : null,
    taskGroupBest: initState.taskGroupBest ? new Float64Array(initState.taskGroupBest.length) : null,
    facetGroupBest: initState.facetGroupBest ? new Float64Array(initState.facetGroupBest.length) : null,
  };

  const items = [];
  let maxBitsPerItem = 0;
  let maxPrimaryBitsPerItem = 0;
  const minTaskScore = new Float64Array(K).fill(Infinity);
  for (let i = 0; i < activeSoft.length; i += 1) {
    const row = activeSoft[i];
    if (initState.bytes + row.bytes > budget) continue;
    const enc = encodeRow(row, i);
    enc.maxGain = evalDelta(emptyRefState, enc);
    if (enc.maxGain <= 0 && enc.subtaskMask === 0) continue;
    for (let j = 0; j < enc.taskEffects.length; j += 1) {
      const eff = enc.taskEffects[j];
      if (eff.weightedScore > 0 && eff.weightedScore < minTaskScore[eff.kIdx]) {
        minTaskScore[eff.kIdx] = eff.weightedScore;
      }
    }
    const bits = POPCOUNT12[enc.subtaskMask];
    if (bits > maxBitsPerItem) maxBitsPerItem = bits;
    const pBits = POPCOUNT12[enc.primaryMask];
    if (pBits > maxPrimaryBitsPerItem) maxPrimaryBitsPerItem = pBits;
    enc.firstBit = enc.subtaskMask === 0 ? K : Math.clz32(enc.subtaskMask & -enc.subtaskMask) ^ 31;
    items.push(enc);
  }
  const warmRefState = {
    ...emptyRefState,
    taskCov: Float64Array.from(minTaskScore, (v) => (Number.isFinite(v) ? v : 0)),
  };
  for (let i = 0; i < items.length; i += 1) {
    items[i].warmMaxGain = evalDelta(warmRefState, items[i]);
  }

  items.sort((a, b) => a.firstBit - b.firstBit || ((a.primaryMask === 0) - (b.primaryMask === 0)) || a.cost - b.cost || a.origIndex - b.origIndex);

  const N = items.length;
  const suffixPrimaryMask = new Int32Array(N + 1);
  const suffixMask = new Int32Array(N + 1);
  const minPrimaryFrom = Array.from({ length: N + 1 }, () => new Int32Array(K).fill(budget + 1));
  const minCostFrom = Array.from({ length: N + 1 }, () => new Int32Array(K).fill(budget + 1));
  const minPrimaryCostOrder = Array.from({ length: N + 1 });
  const minCostOrder = Array.from({ length: N + 1 });
  for (let i = N - 1; i >= 0; i -= 1) {
    suffixPrimaryMask[i] = suffixPrimaryMask[i + 1] | items[i].primaryMask;
    suffixMask[i] = suffixMask[i + 1] | items[i].subtaskMask;
    const curP = minPrimaryFrom[i];
    curP.set(minPrimaryFrom[i + 1]);
    const cur = minCostFrom[i];
    cur.set(minCostFrom[i + 1]);
    const pm = items[i].primaryMask;
    const m = items[i].subtaskMask;
    const c = items[i].cost;
    for (let k = 0; k < K; k += 1) {
      if ((pm & (1 << k)) !== 0 && c < curP[k]) curP[k] = c;
      if ((m & (1 << k)) !== 0 && c < cur[k]) cur[k] = c;
    }
  }
  for (let i = 0; i <= N; i += 1) {
    const pOrder = [];
    const curP = minPrimaryFrom[i];
    for (let k = 0; k < K; k += 1) {
      if (curP[k] <= budget) pOrder.push({ bit: 1 << k, cost: curP[k] });
    }
    pOrder.sort((a, b) => a.cost - b.cost);
    minPrimaryCostOrder[i] = pOrder;

    const order = [];
    const cur = minCostFrom[i];
    for (let k = 0; k < K; k += 1) {
      if (cur[k] <= budget) order.push({ bit: 1 << k, cost: cur[k] });
    }
    order.sort((a, b) => a.cost - b.cost);
    minCostOrder[i] = order;
  }

  // Fast two-tier greedy lower bound: primary FILES anchors first, then remaining subtasks, then density fill.
  let bestState = initState;
  {
    let gState = initState;
    const picked = new Set();
    for (let k = 0; k < K; k += 1) {
      if ((gState.primaryMask & (1 << k)) !== 0) continue;
      let bestIdx = -1;
      for (let i = 0; i < N; i += 1) {
        if (picked.has(i) || (items[i].primaryMask & (1 << k)) === 0) continue;
        if (gState.bytes + items[i].cost > budget) continue;
        if (bestIdx === -1 || items[i].cost < items[bestIdx].cost) bestIdx = i;
      }
      if (bestIdx >= 0) {
        picked.add(bestIdx);
        gState = applyEncoded(gState, items[bestIdx]);
      }
    }
    for (let k = 0; k < K; k += 1) {
      if ((gState.mask & (1 << k)) !== 0) continue;
      let bestIdx = -1;
      for (let i = 0; i < N; i += 1) {
        if (picked.has(i) || (items[i].subtaskMask & (1 << k)) === 0) continue;
        if (gState.bytes + items[i].cost > budget) continue;
        if (bestIdx === -1 || items[i].cost < items[bestIdx].cost) bestIdx = i;
      }
      if (bestIdx >= 0) {
        picked.add(bestIdx);
        gState = applyEncoded(gState, items[bestIdx]);
      }
    }
    for (;;) {
      let bestIdx = -1;
      let bestDensity = 0;
      for (let i = 0; i < N; i += 1) {
        if (picked.has(i) || gState.bytes + items[i].cost > budget) continue;
        const dg = evalDelta(gState, items[i]);
        if (dg <= 0) continue;
        const dens = items[i].cost === 0 ? Infinity : dg / items[i].cost;
        if (dens > bestDensity) {
          bestDensity = dens;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      picked.add(bestIdx);
      gState = applyEncoded(gState, items[bestIdx]);
    }
    if (isBetterState(gState, bestState)) bestState = gState;
  }

  let bestPrimary = POPCOUNT12[bestState.primaryMask];
  let bestFloor = POPCOUNT12[bestState.mask];

  const UB_SHIFT = 6;
  const UB_BUCKETS = (budget >> UB_SHIFT) + 2;
  const byRatio = items.map((enc, idx) => ({ idx, cost: enc.cost, gain: enc.warmMaxGain }))
    .sort((a, b) => {
      const ra = a.cost === 0 ? Infinity : a.gain / a.cost;
      const rb = b.cost === 0 ? Infinity : b.gain / b.cost;
      return rb - ra;
    });
  const ubCache = Array.from({ length: N + 1 }, () => new Float64Array(UB_BUCKETS).fill(-1));
  const getUBWarm = (step, remBytes) => {
    const b = remBytes >> UB_SHIFT;
    const row = ubCache[step];
    const cached = row[b];
    if (cached >= 0) return cached;
    let cap = Math.min(budget, ((b + 1) << UB_SHIFT) - 1);
    let ub = 0;
    for (let j = 0; j < byRatio.length && cap > 0; j += 1) {
      const entry = byRatio[j];
      if (entry.idx < step) continue;
      if (entry.cost <= cap) {
        ub += entry.gain;
        cap -= entry.cost;
      } else {
        ub += entry.gain * (cap / entry.cost);
        break;
      }
    }
    row[b] = ub;
    return ub;
  };
  const bitColdBonusFrom = Array.from({ length: N + 1 }, () => new Float64Array(K));
  for (let step = N - 1; step >= 0; step -= 1) {
    const cur = bitColdBonusFrom[step];
    cur.set(bitColdBonusFrom[step + 1]);
    const enc = items[step];
    const extra = Math.max(0, enc.maxGain - enc.warmMaxGain);
    for (let k = 0; k < K; k += 1) {
      if ((enc.subtaskMask & (1 << k)) !== 0 && extra > cur[k]) cur[k] = extra;
    }
  }
  const fullMask = (1 << K) - 1;
  const coldBonusForMask = (mask, step) => {
    if (mask === fullMask) return 0;
    const bonusRow = bitColdBonusFrom[step];
    let bonus = 0;
    for (let k = 0; k < K; k += 1) {
      if ((mask & (1 << k)) === 0) bonus += bonusRow[k];
    }
    return bonus;
  };

  const reachableMax = (mask, suffix, order, maxPerItem, minBound, step, remB) => {
    if (mask === fullMask) return K;
    const union = mask | suffix[step];
    if (POPCOUNT12[union] < minBound) return 0;
    if (maxPerItem <= 1) {
      let cap = remB;
      let count = POPCOUNT12[mask];
      for (let i = 0; i < order.length; i += 1) {
        const entry = order[i];
        if ((mask & entry.bit) !== 0) continue;
        if (entry.cost > cap) break;
        cap -= entry.cost;
        count += 1;
      }
      return count;
    }
    let r = mask;
    for (let i = 0; i < order.length; i += 1) {
      const entry = order[i];
      if (entry.cost > remB) break;
      r |= entry.bit;
    }
    return POPCOUNT12[r];
  };

  const initKey = (initState.primaryMask << MAX_SUBTASKS) | initState.mask;
  let frontier = new Map([[initKey, [initState]]]);

  const mergeLists = (a, b) => {
    if (!a || !a.length) return b;
    if (!b || !b.length) return a;
    const merged = [];
    let ia = 0;
    let ib = 0;
    let bestNash = -Infinity;
    let bestChoice = 0n;
    let bestBytes = -1;

    const pushCandidate = (s) => {
      if (s.bytes === bestBytes) {
        if (s.nash > bestNash + 1e-11 || (Math.abs(s.nash - bestNash) <= 1e-11 && compareChoiceOrder(s.choice, bestChoice) < 0)) {
          merged[merged.length - 1] = s;
          bestNash = s.nash;
          bestChoice = s.choice;
        }
        return;
      }
      if (s.nash > bestNash + 1e-11) {
        merged.push(s);
        bestBytes = s.bytes;
        bestNash = s.nash;
        bestChoice = s.choice;
      }
    };

    while (ia < a.length && ib < b.length) {
      if (a[ia].bytes <= b[ib].bytes) {
        pushCandidate(a[ia]);
        ia += 1;
      } else {
        pushCandidate(b[ib]);
        ib += 1;
      }
    }
    while (ia < a.length) { pushCandidate(a[ia]); ia += 1; }
    while (ib < b.length) { pushCandidate(b[ib]); ib += 1; }
    return merged;
  };

  const maskOf = (key) => key & fullMask;
  const primaryOf = (key) => key >> MAX_SUBTASKS;

  for (let i = 0; i < N; i += 1) {
    const enc = items[i];
    const nextFrontier = new Map();
    const nextStep = i + 1;
    const pOrder = minPrimaryCostOrder[nextStep];
    const fOrder = minCostOrder[nextStep];
    const itemBit = enc.origIndex >= 0 ? (1n << BigInt(enc.origIndex)) : 0n;

    const addBucket = (key, list) => {
      if (!list.length) return;
      const existing = nextFrontier.get(key);
      nextFrontier.set(key, existing ? mergeLists(existing, list) : list);
    };

    for (const [key, list] of frontier) {
      const pMask = primaryOf(key);
      const mask = maskOf(key);
      const skipList = [];
      const takeList = [];
      let lastTakeNash = -Infinity;
      const nextPMask = pMask | enc.primaryMask;
      const nextMask = mask | enc.subtaskMask;
      const nextKey = (nextPMask << MAX_SUBTASKS) | nextMask;
      const skipPossibleP = pMask === fullMask ? K : POPCOUNT12[pMask | suffixPrimaryMask[nextStep]];
      const takePossibleP = nextPMask === fullMask ? K : POPCOUNT12[nextPMask | suffixPrimaryMask[nextStep]];
      if (skipPossibleP < bestPrimary && takePossibleP < bestPrimary) continue;

      const skipBonus = mask === fullMask ? 0 : coldBonusForMask(mask, nextStep);
      const takeBonus = nextMask === fullMask ? 0 : (nextMask === mask ? skipBonus : coldBonusForMask(nextMask, nextStep));
      const maxCostBytes = budget - enc.cost;

      for (let p = 0; p < list.length; p += 1) {
        const s = list[p];
        const remSkip = budget - s.bytes;
        if (skipPossibleP >= bestPrimary) {
          const maxSkipP = pMask === fullMask
            ? K
            : (skipPossibleP === bestPrimary
              ? reachableMax(pMask, suffixPrimaryMask, pOrder, maxPrimaryBitsPerItem, bestPrimary, nextStep, remSkip)
              : skipPossibleP);
          if (maxSkipP > bestPrimary) {
            skipList.push(s);
          } else if (maxSkipP === bestPrimary) {
            const maxSkipF = mask === fullMask
              ? K
              : reachableMax(mask, suffixMask, fOrder, maxBitsPerItem, bestFloor, nextStep, remSkip);
            if (maxSkipF > bestFloor || (maxSkipF === bestFloor && s.nash + getUBWarm(nextStep, remSkip) + skipBonus >= bestState.nash - 1e-11)) {
              skipList.push(s);
            }
          }
        }

        if (takePossibleP >= bestPrimary && s.bytes <= maxCostBytes) {
          const nextBytes = s.bytes + enc.cost;
          const remTake = budget - nextBytes;
          const maxTakeP = nextPMask === fullMask
            ? K
            : reachableMax(nextPMask, suffixPrimaryMask, pOrder, maxPrimaryBitsPerItem, bestPrimary, nextStep, remTake);
          if (maxTakeP >= bestPrimary) {
            const maxTakeF = nextMask === fullMask
              ? K
              : reachableMax(nextMask, suffixMask, fOrder, maxBitsPerItem, 0, nextStep, remTake);
            if (maxTakeP > bestPrimary || maxTakeF >= bestFloor) {
              const ubTakeBound = maxTakeP === bestPrimary && maxTakeF === bestFloor
                ? s.nash + enc.maxGain + getUBWarm(nextStep, remTake) + takeBonus
                : Infinity;
              if (ubTakeBound < bestState.nash - 1e-11) continue;
              const delta = evalDelta(s, enc);
              const nextNash = s.nash + delta;
              const nextChoice = s.choice | itemBit;
              const takenP = POPCOUNT12[nextPMask];
              const takenF = POPCOUNT12[nextMask];
              const beatsBest = takenP > bestPrimary
                || (takenP === bestPrimary && (takenF > bestFloor
                  || (takenF === bestFloor && (nextNash - bestState.nash > 1e-11
                    || (Math.abs(nextNash - bestState.nash) <= 1e-11 && (nextBytes < bestState.bytes
                      || (nextBytes === bestState.bytes && compareChoiceOrder(nextChoice, bestState.choice) < 0)))))));
              const keepInFrontier = (maxTakeP > bestPrimary
                || maxTakeF > bestFloor
                || nextNash + getUBWarm(nextStep, remTake) + takeBonus >= bestState.nash - 1e-11)
                && nextNash > lastTakeNash + 1e-11;

              if (beatsBest || keepInFrontier) {
                const taken = applyEncoded(s, enc, delta);
                if (beatsBest) {
                  bestState = taken;
                  bestPrimary = takenP;
                  bestFloor = takenF;
                }
                if (keepInFrontier) {
                  takeList.push(taken);
                  lastTakeNash = nextNash;
                }
              }
            }
          }
        }
      }

      addBucket(key, skipList);
      addBucket(nextKey, takeList);
    }
    frontier = nextFrontier;
  }

  for (const list of frontier.values()) {
    for (const s of list) {
      if (isBetterState(s, bestState)) bestState = s;
    }
  }

  const selectedSoft = [];
  for (let i = 0; i < activeSoft.length; i += 1) {
    if ((bestState.choice & (1n << BigInt(i))) !== 0n) selectedSoft.push(activeSoft[i]);
  }
  const trace = [];
  let running = emptyRefState;
  for (const row of hard) {
    const next = applyEncoded(running, encodeRow(row, -1));
    const gain = next.nash - running.nash;
    running = next;
    trace.push({
      id: row.id,
      bytes: row.bytes,
      gain,
      gainPerByte: row.bytes === 0 ? (gain > 0 ? Infinity : 0) : gain / (row.bytes ** 0.75),
      priority: 'hard',
    });
  }
  for (const row of selectedSoft) {
    const next = applyEncoded(running, encodeRow(row, -1));
    const gain = next.nash - running.nash;
    running = next;
    trace.push({
      id: row.id,
      bytes: row.bytes,
      gain,
      gainPerByte: row.bytes === 0 ? (gain > 0 ? Infinity : 0) : gain / (row.bytes ** 0.75),
      priority: 'soft',
    });
  }

  const finalPrimary = POPCOUNT12[bestState.primaryMask];
  const finalFloor = POPCOUNT12[bestState.mask];
  const utility = finalPrimary * 100000 + finalFloor * 1000 + bestState.nash;
  return {
    trace,
    bytes: bestState.bytes,
    utility,
    leximinPrimary: finalPrimary,
    leximinFloor: finalFloor,
    nashWelfare: bestState.nash,
    method: 'exact',
  };
}
