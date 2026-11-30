// Dependency DAG engine over canonical <doc>:<id> slices (ADR-279).

import { stronglyConnected } from '../coordination/workgraph.mjs';
import { PLAN_SELECTION_STRATEGIES } from './config.mjs';
import { compareSlice, keyOf, sliceKey } from './parser.mjs';

const DEFAULT_TIER_ORDER = ['xs', 's', 'm', 'l', 'xl'];

function dedupe(list) {
  return [...new Set(list)];
}

function traceCycleChain(componentUids, depsOf, byUid) {
  const memberSet = new Set(componentUids);
  const sorted = [...componentUids]
    .map((uid) => byUid.get(uid))
    .filter(Boolean)
    .sort(compareSlice);
  if (sorted.length === 0) return [];
  const start = sliceKey(sorted[0].docPath, sorted[0].id);
  const neighbors = (uid) => (depsOf.get(uid) ?? [])
    .filter((dep) => memberSet.has(dep))
    .sort((a, b) => compareSlice(byUid.get(a), byUid.get(b)));

  // Self-dependency.
  if ((depsOf.get(start) ?? []).includes(start)) return [sorted[0], sorted[0]];

  // BFS inside the SCC for a shortest directed cycle returning to `start`.
  const queue = [[start]];
  const seen = new Set();
  while (queue.length > 0) {
    const path = queue.shift();
    const tail = path[path.length - 1];
    for (const next of neighbors(tail)) {
      if (next === start) return [...path, start].map((uid) => byUid.get(uid));
      if (!seen.has(next)) {
        seen.add(next);
        queue.push([...path, next]);
      }
    }
  }
  return [...sorted, sorted[0]];
}

export function buildPlanGraph(slices, format) {
  const byUid = new Map();
  const depsOf = new Map();
  const dependentsOf = new Map();

  for (const slice of slices) {
    const uid = sliceKey(slice.docPath, slice.id);
    if (byUid.has(uid)) continue;
    byUid.set(uid, slice);
    depsOf.set(uid, []);
    dependentsOf.set(uid, []);
  }

  for (const [uid, slice] of byUid) {
    const deps = dedupe(
      (slice.resolvedDeps ?? [])
        .map((dep) => sliceKey(dep.path, dep.id))
        .filter((depUid) => byUid.has(depUid)),
    );
    depsOf.set(uid, deps);
    for (const depUid of deps) {
      dependentsOf.get(depUid).push(uid);
    }
  }

  const tasks = [...byUid.keys()].map((uid) => ({ id: uid, dependsOn: depsOf.get(uid) }));
  const rawCycles = stronglyConnected(tasks);
  const inCycle = new Set(rawCycles.flat());

  const cycles = rawCycles
    .map((component) => {
      const chainSlices = traceCycleChain(component, depsOf, byUid);
      const members = component
        .map((uid) => byUid.get(uid))
        .filter(Boolean)
        .sort(compareSlice);
      const chain = chainSlices.map((s) => s.key);
      return {
        uids: component,
        ids: members.map((s) => s.id),
        keys: members.map((s) => s.key),
        docs: dedupe(members.map((s) => s.docName)),
        chain,
        reason: `cycle: ${chain.join(' -> ')}`,
      };
    })
    .sort((a, b) => (a.keys[0] ?? '').localeCompare(b.keys[0] ?? ''));

  const isComplete = (uid) => format.satisfies.has(byUid.get(uid)?.state);
  const depthMemo = new Map();
  const layerMemo = new Map();

  function computeCriticalDepth(uid) {
    if (depthMemo.has(uid)) return depthMemo.get(uid);
    if (isComplete(uid) || inCycle.has(uid)) {
      depthMemo.set(uid, 0);
      return 0;
    }
    let best = 0;
    for (const dep of dependentsOf.get(uid) ?? []) {
      if (isComplete(dep) || inCycle.has(dep)) continue;
      const candidate = 1 + computeCriticalDepth(dep);
      if (candidate > best) best = candidate;
    }
    depthMemo.set(uid, best);
    return best;
  }

  function computeLayer(uid) {
    if (layerMemo.has(uid)) return layerMemo.get(uid);
    if (isComplete(uid) || inCycle.has(uid)) {
      layerMemo.set(uid, 0);
      return 0;
    }
    let best = 0;
    for (const dep of depsOf.get(uid) ?? []) {
      if (isComplete(dep) || inCycle.has(dep)) continue;
      const candidate = 1 + computeLayer(dep);
      if (candidate > best) best = candidate;
    }
    layerMemo.set(uid, best);
    return best;
  }

  function countTransitiveUnblocks(rootUid) {
    if (isComplete(rootUid)) return 0;
    const seen = new Set();
    const queue = [rootUid];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const next of dependentsOf.get(cur) ?? []) {
        if (next === rootUid || isComplete(next) || seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    return seen.size;
  }

  const metrics = new Map();
  for (const [uid, slice] of byUid) {
    const complete = isComplete(uid);
    const cyclic = inCycle.has(uid);
    const directDependents = complete
      ? []
      : (dependentsOf.get(uid) ?? []).filter((depUid) => !isComplete(depUid) && depUid !== uid);
    const blockers = [];
    if (!complete) {
      for (const depUid of depsOf.get(uid) ?? []) {
        if (isComplete(depUid)) continue;
        const depSlice = byUid.get(depUid);
        blockers.push({
          key: depSlice.key,
          id: depSlice.id,
          doc: depSlice.docName,
          state: depSlice.state,
          reason: inCycle.has(depUid) ? 'cycle' : `state:${depSlice.state}`,
        });
      }
      for (const unknown of slice.unknownDeps ?? []) {
        blockers.push({
          key: null,
          id: unknown,
          doc: slice.docName,
          state: null,
          reason: 'unknown-dependency',
        });
      }
    }
    metrics.set(uid, {
      uid,
      key: slice.key,
      id: slice.id,
      doc: slice.docName,
      isComplete: complete,
      inCycle: cyclic,
      directUnblocks: directDependents.length,
      transitiveUnblocks: countTransitiveUnblocks(uid),
      criticalDepth: computeCriticalDepth(uid),
      layer: computeLayer(uid),
      blockers,
      ready: !slice.duplicate && slice.state === format.ready && slice.depsComplete && !cyclic,
    });
  }

  function metricFor(slice) {
    return metrics.get(sliceKey(slice.docPath, slice.id)) ?? null;
  }

  function isReady(slice) {
    return !slice.duplicate && Boolean(metricFor(slice)?.ready);
  }

  function cyclesFor(subset) {
    const uidSet = new Set(subset.map((slice) => sliceKey(slice.docPath, slice.id)));
    return cycles
      .filter((cycle) => cycle.uids.some((uid) => uidSet.has(uid)))
      .map(({ keys, ids, docs, chain, reason }) => ({ keys, ids, docs, chain, reason }));
  }

  return { byUid, depsOf, dependentsOf, metrics, cycles, inCycle, metricFor, isReady, cyclesFor };
}

function normalizedTierOrder(tierOrder = []) {
  const list = (Array.isArray(tierOrder) && tierOrder.length > 0 ? tierOrder : DEFAULT_TIER_ORDER)
    .map((entry) => keyOf(entry))
    .filter(Boolean);
  return list.length > 0 ? list : DEFAULT_TIER_ORDER;
}

function tierRankOf(slice, order) {
  if (!slice.tierKey) return order.length;
  const idx = order.indexOf(slice.tierKey);
  return idx >= 0 ? idx : order.length;
}

export function validateSelectionStrategy(strategy) {
  return PLAN_SELECTION_STRATEGIES.includes(strategy);
}

export function compareByStrategy(a, b, graph, strategy = 'order', tierOrder = []) {
  if (strategy === 'order') return compareSlice(a, b);
  const ma = graph.metricFor(a) ?? { criticalDepth: 0, transitiveUnblocks: 0, directUnblocks: 0 };
  const mb = graph.metricFor(b) ?? { criticalDepth: 0, transitiveUnblocks: 0, directUnblocks: 0 };
  if (strategy === 'critical-path') {
    return (
      mb.criticalDepth - ma.criticalDepth ||
      mb.transitiveUnblocks - ma.transitiveUnblocks ||
      mb.directUnblocks - ma.directUnblocks ||
      compareSlice(a, b)
    );
  }
  if (strategy === 'unblock') {
    return (
      mb.transitiveUnblocks - ma.transitiveUnblocks ||
      mb.directUnblocks - ma.directUnblocks ||
      mb.criticalDepth - ma.criticalDepth ||
      compareSlice(a, b)
    );
  }
  if (strategy === 'tier-first') {
    const order = normalizedTierOrder(tierOrder);
    return (
      tierRankOf(a, order) - tierRankOf(b, order) ||
      mb.criticalDepth - ma.criticalDepth ||
      mb.transitiveUnblocks - ma.transitiveUnblocks ||
      mb.directUnblocks - ma.directUnblocks ||
      compareSlice(a, b)
    );
  }
  return compareSlice(a, b);
}

export function selectionInfo(slice, graph, strategy = 'order', tierOrder = []) {
  const m = graph.metricFor(slice) ?? {
    transitiveUnblocks: 0,
    directUnblocks: 0,
    criticalDepth: 0,
    layer: 0,
  };
  let score = 0;
  let tieBreaker = 'doc-order';
  if (strategy === 'critical-path') {
    score = m.criticalDepth;
    tieBreaker = 'transitive-unblocks -> direct-unblocks -> doc-order';
  } else if (strategy === 'unblock') {
    score = m.transitiveUnblocks;
    tieBreaker = 'direct-unblocks -> critical-depth -> doc-order';
  } else if (strategy === 'tier-first') {
    const order = normalizedTierOrder(tierOrder);
    const rank = tierRankOf(slice, order);
    score = rank < order.length ? order.length - rank : 0;
    tieBreaker = 'critical-depth -> transitive-unblocks -> doc-order';
  }
  return {
    strategy,
    score,
    unblocks: m.transitiveUnblocks,
    directUnblocks: m.directUnblocks,
    criticalDepth: m.criticalDepth,
    layer: m.layer,
    tieBreaker,
  };
}
