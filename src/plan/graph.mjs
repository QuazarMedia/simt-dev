// Dependency DAG engine over canonical <doc>:<id> slices (ADR-279).

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { stronglyConnected } from '../coordination/workgraph.mjs';
import { activeLeases, leaseCovers, readLeases } from '../lease.mjs';
import { CLI } from '../name.mjs';
import { LOCAL_DIR } from '../state.mjs';
import { PLAN_SELECTION_STRATEGIES } from './config.mjs';
import { compareSlice, keyOf, keysOf, matchesDoc, sectionFor, sliceKey } from './parser.mjs';
import { loadPlanState } from './state.mjs';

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
  // What nothing waits on: the complete and the postponed.
  const isReleased = (uid) => format.releases.has(byUid.get(uid)?.state);
  const depthMemo = new Map();
  const layerMemo = new Map();

  function computeCriticalDepth(uid) {
    if (depthMemo.has(uid)) return depthMemo.get(uid);
    if (isReleased(uid) || inCycle.has(uid)) {
      depthMemo.set(uid, 0);
      return 0;
    }
    let best = 0;
    for (const dep of dependentsOf.get(uid) ?? []) {
      if (isReleased(dep) || inCycle.has(dep)) continue;
      const candidate = 1 + computeCriticalDepth(dep);
      if (candidate > best) best = candidate;
    }
    depthMemo.set(uid, best);
    return best;
  }

  function computeLayer(uid) {
    if (layerMemo.has(uid)) return layerMemo.get(uid);
    if (isReleased(uid) || inCycle.has(uid)) {
      layerMemo.set(uid, 0);
      return 0;
    }
    let best = 0;
    for (const dep of depsOf.get(uid) ?? []) {
      if (isReleased(dep) || inCycle.has(dep)) continue;
      const candidate = 1 + computeLayer(dep);
      if (candidate > best) best = candidate;
    }
    layerMemo.set(uid, best);
    return best;
  }

  function countTransitiveUnblocks(rootUid) {
    if (isReleased(rootUid)) return 0;
    const seen = new Set();
    const queue = [rootUid];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const next of dependentsOf.get(cur) ?? []) {
        if (next === rootUid || isReleased(next) || seen.has(next)) continue;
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
    const directDependents = isReleased(uid)
      ? []
      : (dependentsOf.get(uid) ?? []).filter((depUid) => !isReleased(depUid) && depUid !== uid);
    const blockers = [];
    if (!complete) {
      for (const depUid of depsOf.get(uid) ?? []) {
        if (isReleased(depUid)) continue;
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

const KNOWN_EXTENSIONS = new Set([
  'mjs', 'js', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'kt', 'kts',
  'json', 'yml', 'yaml', 'toml', 'md', 'css', 'scss', 'html', 'sql', 'sh', 'txt',
]);
const NON_FILE_PREFIXES = ['text/', 'application/', 'image/', 'audio/', 'video/', 'slice/', 'refs/', 'http://', 'https://', 'simt://'];

function normalizeRepoPath(raw, { requirePathHint = false } = {}) {
  let token = String(raw ?? '').trim().replace(/^[`'"]+|[`'",;:)>\]]+$/g, '').replace(/^\.\//, '');
  if (!token || token === '-' || token === '—' || token.toLowerCase() === 'none') return null;
  if (/[\s*<>|?()]/.test(token)) return null;
  if (token.startsWith('/') || token.startsWith('--') || token.startsWith('$') || token.includes('://')) return null;
  if (token.split('/').includes('..')) return null;
  if (NON_FILE_PREFIXES.some((prefix) => token.startsWith(prefix))) return null;
  const hadTrailingSlash = token.endsWith('/');
  token = token.replace(/\/+$/, '');
  if (!token || token === '.') return null;
  const slash = token.includes('/');
  const dot = token.lastIndexOf('.');
  const ext = dot > token.lastIndexOf('/') ? token.slice(dot + 1).toLowerCase() : '';
  if (requirePathHint) {
    if (slash) {
      if (!hadTrailingSlash && !KNOWN_EXTENSIONS.has(ext) && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+$/.test(token)) {
        return null;
      }
      if (/^(simt\.|v\d+)/i.test(token)) return null;
    } else if (!KNOWN_EXTENSIONS.has(ext)) {
      return null;
    }
  } else if (!slash && !ext) {
    return null;
  }
  return token;
}

export function extractSliceFiles(slice) {
  const found = new Set();
  if (slice.files) {
    for (const part of String(slice.files).split(/[\s,;]+/)) {
      const normalized = normalizeRepoPath(part, { requirePathHint: false });
      if (normalized) found.add(normalized);
    }
  }
  const section = slice.doc ? sectionFor(slice.doc, slice.id) : null;
  if (section) {
    for (const match of section.matchAll(/`([^`\n]+)`/g)) {
      const normalized = normalizeRepoPath(match[1], { requirePathHint: true });
      if (normalized) found.add(normalized);
    }
  }
  return [...found].sort();
}

export function pathsOverlap(a, b) {
  const left = String(a ?? '').replace(/\/+$/, '');
  const right = String(b ?? '').replace(/\/+$/, '');
  if (!left || !right) return false;
  return left === right || right.startsWith(`${left}/`) || left.startsWith(`${right}/`);
}

async function listActiveWorktrees(root, worktreeDir) {
  try {
    const dir = join(root, worktreeDir);
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ id: entry.name, path: `${worktreeDir}/${entry.name}` }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

function matchesSliceLease(lease, slice) {
  if (lease.kind !== 'slice') return false;
  const slug = slice.id.toLowerCase();
  if (typeof lease.key === 'string' && lease.key === slice.key) return true;
  if (typeof lease.slice === 'string' && lease.slice.toLowerCase() === slug) return true;
  return false;
}

export async function planBatch(
  root,
  {
    capacity = 4,
    tier = null,
    wave = null,
    lane = null,
    doc = null,
    strategy = null,
    allowBusyLane = false,
    includeArchived = null,
  } = {},
) {
  const cap = Number(capacity);
  if (!Number.isInteger(cap) || cap < 1) {
    return {
      root,
      error: `invalid capacity ${capacity}: must be a positive integer`,
      remedy: `run: ${CLI} plan batch --capacity 4`,
    };
  }
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { slices, diagnostics, format, config } = loaded;
  const activeStrategy = strategy ?? config?.selection?.strategy ?? 'order';
  if (!validateSelectionStrategy(activeStrategy)) {
    return {
      root,
      error: `unknown selection strategy ${activeStrategy}`,
      remedy: `use one of: ${PLAN_SELECTION_STRATEGIES.join(', ')}`,
    };
  }
  const leaseRead = await readLeases(root);
  if (leaseRead.error !== null) {
    return {
      root,
      error: leaseRead.error,
      remedy: `inspect or repair ${leaseRead.path ?? '.simt/local/leases.json'}`,
    };
  }
  const leases = activeLeases(leaseRead);
  const worktreeDir = config?.slice?.worktreeDir ?? `${LOCAL_DIR}/worktrees`;
  const worktrees = await listActiveWorktrees(root, worktreeDir);
  const worktreeBySlug = new Map(worktrees.map((wt) => [wt.id.toLowerCase(), wt]));

  const allowArchived = includeArchived === null ? Boolean(config?.selection?.includeArchived) : Boolean(includeArchived);
  const tierOrder = config?.selection?.tierOrder ?? [];
  const graph = buildPlanGraph(slices, format);
  const candidatePool = allowArchived ? slices : slices.filter((slice) => !slice.archived);

  const inTier = (s) => !tier || !String(tier).trim() || s.tierKey === keyOf(String(tier).trim());
  const inLane = (s) => !lane || !String(lane).trim() || s.laneKey === keyOf(String(lane).trim());
  const inWave = (s) => !wave || !String(wave).trim() || s.waves.some((k) => keysOf(String(wave).trim()).includes(k));
  const scope = (s) => inTier(s) && inWave(s) && inLane(s) && matchesDoc(s, doc);

  const startedState = format.roleIds.get('started') ?? null;
  const active = [];
  const busyLanes = new Map();
  const activeFileOwners = [];
  const seenWorktrees = new Set();

  for (const slice of candidatePool) {
    const wt = worktreeBySlug.get(slice.id.toLowerCase()) ?? null;
    const sliceLease = leases.find((l) => matchesSliceLease(l, slice)) ?? null;
    const isStarted = startedState !== null && slice.state === startedState;
    if (!wt && !sliceLease && !isStarted) continue;
    if (wt) seenWorktrees.add(wt.id.toLowerCase());
    const files = extractSliceFiles(slice);
    const entry = {
      key: slice.key,
      id: slice.id,
      doc: slice.docName,
      lane: slice.lane || null,
      state: slice.state,
      worktree: wt?.path ?? null,
      leaseSession: sliceLease?.session ?? null,
    };
    active.push(entry);
    if (slice.laneKey && !busyLanes.has(slice.laneKey)) {
      busyLanes.set(slice.laneKey, slice.key);
    }
    if (files.length > 0) activeFileOwners.push({ key: slice.key, files });
  }
  for (const wt of worktrees) {
    if (seenWorktrees.has(wt.id.toLowerCase())) continue;
    const sliceLease = leases.find((l) => l.kind === 'slice' && String(l.slice ?? '').toLowerCase() === wt.id.toLowerCase()) ?? null;
    active.push({
      key: null,
      id: wt.id,
      doc: null,
      lane: null,
      state: 'worktree',
      worktree: wt.path,
      leaseSession: sliceLease?.session ?? null,
    });
  }

  const scopedPool = candidatePool.filter(scope);
  const cycles = graph.cyclesFor(scopedPool);
  const ready = scopedPool
    .filter((slice) => graph.isReady(slice))
    .sort((a, b) => compareByStrategy(a, b, graph, activeStrategy, tierOrder));

  const activeIdCounts = new Map();
  for (const s of candidatePool) activeIdCounts.set(s.id, (activeIdCounts.get(s.id) ?? 0) + 1);

  const batch = [];
  const deferred = [];
  const selectedLanes = new Map();
  const selectedFiles = [];

  for (const slice of ready) {
    const slug = slice.id.toLowerCase();
    const wt = worktreeBySlug.get(slug) ?? null;
    if (wt) {
      deferred.push({ key: slice.key, id: slice.id, doc: slice.docName, lane: slice.lane || null, reason: 'already-started', conflictsWith: wt.path });
      continue;
    }
    const files = extractSliceFiles(slice);
    const sliceLease = leases.find((l) => matchesSliceLease(l, slice)) ?? null;
    if (sliceLease) {
      deferred.push({ key: slice.key, id: slice.id, doc: slice.docName, lane: slice.lane || null, reason: 'leased', conflictsWith: sliceLease.session });
      continue;
    }
    const fileLease = leases.find((l) => l.kind !== 'slice' && files.some((f) => leaseCovers(l, f) || pathsOverlap(l.path, f))) ?? null;
    if (fileLease) {
      deferred.push({ key: slice.key, id: slice.id, doc: slice.docName, lane: slice.lane || null, reason: 'leased', conflictsWith: `${fileLease.path} (${fileLease.session})` });
      continue;
    }
    if (!allowBusyLane && slice.laneKey) {
      if (busyLanes.has(slice.laneKey)) {
        deferred.push({ key: slice.key, id: slice.id, doc: slice.docName, lane: slice.lane || null, reason: 'busy-lane', conflictsWith: busyLanes.get(slice.laneKey) });
        continue;
      }
      if (selectedLanes.has(slice.laneKey)) {
        deferred.push({ key: slice.key, id: slice.id, doc: slice.docName, lane: slice.lane || null, reason: 'same-lane', conflictsWith: selectedLanes.get(slice.laneKey) });
        continue;
      }
    }
    const overlapWith = [...selectedFiles, ...activeFileOwners].find((owner) =>
      owner.files.some((of) => files.some((sf) => pathsOverlap(of, sf))),
    );
    if (overlapWith) {
      const overlappingFiles = files.filter((sf) => overlapWith.files.some((of) => pathsOverlap(of, sf)));
      deferred.push({
        key: slice.key,
        id: slice.id,
        doc: slice.docName,
        lane: slice.lane || null,
        reason: 'file-overlap',
        conflictsWith: overlapWith.key,
        overlappingFiles,
      });
      continue;
    }
    if (batch.length >= cap) {
      deferred.push({ key: slice.key, id: slice.id, doc: slice.docName, lane: slice.lane || null, reason: 'capacity', conflictsWith: null });
      continue;
    }

    const m = graph.metricFor(slice) ?? { transitiveUnblocks: 0, criticalDepth: 0 };
    const disambiguate = (activeIdCounts.get(slice.id) ?? 0) > 1 ? ` --doc ${slice.docName}` : '';
    batch.push({
      key: slice.key,
      id: slice.id,
      doc: slice.docName,
      title: slice.title,
      lane: slice.lane || null,
      tier: slice.tier || null,
      unblocks: m.transitiveUnblocks,
      criticalDepth: m.criticalDepth,
      files,
      startCommand: `${CLI} slice start ${slice.id}${disambiguate} --yes`,
    });
    if (slice.laneKey) selectedLanes.set(slice.laneKey, slice.key);
    if (files.length > 0) selectedFiles.push({ key: slice.key, files });
  }

  return {
    root,
    strategy: activeStrategy,
    capacity: cap,
    allowBusyLane: Boolean(allowBusyLane),
    batch,
    deferred,
    active,
    cycles,
    diagnostics,
  };
}

export async function planGraph(root, { doc = null, includeArchived = false } = {}) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { docs, slices, format } = loaded;
  const scopedDocs = docs.filter((d) => (includeArchived || !d.archived) && matchesDoc(d, doc));
  const scopedDocPaths = new Set(scopedDocs.map((d) => d.path));
  const scopedSlices = slices.filter((s) => scopedDocPaths.has(s.docPath)).sort(compareSlice);
  const scopedUids = new Set(scopedSlices.map((s) => sliceKey(s.docPath, s.id)));
  const graph = buildPlanGraph(slices, format);

  const nodes = scopedSlices.map((slice) => {
    const m = graph.metricFor(slice);
    return {
      key: slice.key,
      id: slice.id,
      doc: slice.docName,
      title: slice.title,
      state: slice.state,
      tier: slice.tier || null,
      lane: slice.lane || null,
      waves: slice.waves,
      ready: Boolean(m?.ready),
      inCycle: Boolean(m?.inCycle),
      layer: m?.layer ?? 0,
      criticalDepth: m?.criticalDepth ?? 0,
      directUnblocks: m?.directUnblocks ?? 0,
      transitiveUnblocks: m?.transitiveUnblocks ?? 0,
      unknownDependencies: slice.unknownDeps,
    };
  });

  const edges = [];
  for (const slice of scopedSlices) {
    for (const dep of slice.resolvedDeps ?? []) {
      const depUid = sliceKey(dep.path, dep.id);
      if (!scopedUids.has(depUid)) continue;
      edges.push({ from: dep.key, to: slice.key, fromId: dep.id, toId: slice.id });
    }
  }

  // Reconstruct longest critical path among incomplete non-cyclic nodes in scope.
  const incompleteNodes = nodes.filter((n) => !format.releases.has(format.readState(n.state)) && !n.inCycle);
  let criticalPath = [];
  if (incompleteNodes.length > 0) {
    const startNode = [...incompleteNodes].sort(
      (a, b) => b.criticalDepth - a.criticalDepth || b.transitiveUnblocks - a.transitiveUnblocks || a.key.localeCompare(b.key),
    )[0];
    const chain = [startNode.key];
    let cur = graph.byUid.get(sliceKey(scopedSlices.find((s) => s.key === startNode.key).docPath, startNode.id));
    const visited = new Set([startNode.key]);
    while (cur) {
      const curUid = sliceKey(cur.docPath, cur.id);
      const nextUids = (graph.dependentsOf.get(curUid) ?? [])
        .filter((uid) => scopedUids.has(uid) && !graph.inCycle.has(uid) && !format.releases.has(graph.byUid.get(uid)?.state))
        .filter((uid) => !visited.has(graph.byUid.get(uid)?.key));
      if (nextUids.length === 0) break;
      nextUids.sort((a, b) => {
        const ma = graph.metrics.get(a);
        const mb = graph.metrics.get(b);
        return (mb?.criticalDepth ?? 0) - (ma?.criticalDepth ?? 0) || (mb?.transitiveUnblocks ?? 0) - (ma?.transitiveUnblocks ?? 0) || a.localeCompare(b);
      });
      const nextSlice = graph.byUid.get(nextUids[0]);
      if (!nextSlice) break;
      visited.add(nextSlice.key);
      chain.push(nextSlice.key);
      cur = nextSlice;
    }
    criticalPath = chain;
  }

  const waves = [];
  const waveBuckets = new Map();
  for (const node of nodes) {
    const label = node.waves[0] ?? null;
    if (!label) continue;
    if (!waveBuckets.has(label)) waveBuckets.set(label, []);
    waveBuckets.get(label).push(node.key);
  }
  for (const [wave, keys] of [...waveBuckets.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) {
    waves.push({ wave, slices: keys });
  }

  return {
    root,
    doc: doc ?? null,
    includeArchived: Boolean(includeArchived),
    nodes,
    edges,
    criticalPath,
    waves,
    cycles: graph.cyclesFor(scopedSlices),
  };
}

function mermaidId(key, index) {
  return `n_${index}_${key.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

export function renderMermaidGraph(graphData) {
  const lines = ['flowchart TD'];
  const idMap = new Map();
  graphData.nodes.forEach((node, index) => {
    idMap.set(node.key, mermaidId(node.key, index));
  });
  const criticalSet = new Set(graphData.criticalPath ?? []);
  const sanitizeLabel = (text) => String(text ?? '').replace(/"/g, "'").slice(0, 60);

  if (graphData.waves.length > 0) {
    const inWave = new Set();
    for (const w of graphData.waves) {
      lines.push(`  subgraph wave_${w.wave.replace(/[^A-Za-z0-9_]/g, '_')}["Wave ${w.wave}"]`);
      for (const key of w.slices) {
        const node = graphData.nodes.find((n) => n.key === key);
        if (!node) continue;
        inWave.add(key);
        lines.push(`    ${idMap.get(key)}["${node.id}: ${sanitizeLabel(node.title || node.id)} (${node.state})"]`);
      }
      lines.push('  end');
    }
    for (const node of graphData.nodes) {
      if (inWave.has(node.key)) continue;
      lines.push(`  ${idMap.get(node.key)}["${node.id}: ${sanitizeLabel(node.title || node.id)} (${node.state})"]`);
    }
  } else {
    for (const node of graphData.nodes) {
      lines.push(`  ${idMap.get(node.key)}["${node.id}: ${sanitizeLabel(node.title || node.id)} (${node.state})"]`);
    }
  }

  for (const edge of graphData.edges) {
    const fromId = idMap.get(edge.from);
    const toId = idMap.get(edge.to);
    if (!fromId || !toId) continue;
    const arrow = criticalSet.has(edge.from) && criticalSet.has(edge.to) ? '==>' : '-->';
    lines.push(`  ${fromId} ${arrow} ${toId}`);
  }
  for (const cycle of graphData.cycles ?? []) {
    lines.push(`  %% ${cycle.reason}`);
  }
  return lines.join('\n');
}
