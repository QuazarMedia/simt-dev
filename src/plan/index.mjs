// Plan and tracker index: thin public facade over parser, documents, and writer.

import { CLI } from '../name.mjs';
import { PLAN_SELECTION_STRATEGIES } from './config.mjs';
import { readDocuments } from './documents.mjs';
import {
  buildPlanGraph,
  compareByStrategy,
  selectionInfo,
  validateSelectionStrategy,
} from './graph.mjs';
import {
  compareSlice,
  findColumn,
  hitsFor,
  keyOf,
  keysOf,
  linkSlices,
  matchesDoc,
  parseDocument,
  parseSliceRef,
  sectionFor,
  sliceKey,
  splitRow,
} from './parser.mjs';
import { loadFormat } from './template.mjs';
import { planDone as writePlanDone } from './writer.mjs';

async function readDocs(root, fmt, limits) {
  const result = await readDocuments(root, fmt.directories, limits);
  if (result.error) return result;
  return {
    docs: result.docs.flatMap((doc) => {
      const parsed = parseDocument(fmt, doc.text);
      return parsed.rows.length === 0 ? [] : [{ ...doc, ...parsed }];
    }),
  };
}

function rankCounts(counts, order) {
  return Object.keys(counts).sort((a, b) => {
    const ai = order.indexOf(a);
    const bi = order.indexOf(b);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
    return a < b ? -1 : 1;
  });
}

export async function loadPlanState(root) {
  const loaded = await loadFormat(root);
  if (loaded.error) return { root, error: loaded.error, remedy: loaded.remedy };
  const read = await readDocs(root, loaded.format, loaded.config?.limits ?? null);
  if (read.error) return { root, error: read.error, remedy: read.remedy };
  const { slices, diagnostics } = linkSlices(read.docs, loaded.format);
  return {
    root,
    docs: read.docs,
    slices,
    diagnostics,
    format: loaded.format,
    config: loaded.config,
  };
}

const trimmed = (v) => (v == null ? '' : String(v).trim());

function missing(id, doc = null) {
  return { error: `no tracked slice named ${id}${doc ? ` in ${doc}` : ''}`, remedy: `run: ${CLI} plan status` };
}

function ambiguous(id, hits) {
  const sameDoc = new Set(hits.map((hit) => hit.docPath));
  if (sameDoc.size === 1) {
    const lines = hits.map((hit) => hit.line).join(', ');
    return {
      error: `duplicate slice id ${hits[0].id} in ${hits[0].docName} (lines ${lines})`,
      remedy: `remove or rename the duplicate row in ${hits[0].docName}`,
    };
  }
  const names = hits.map((hit) => hit.docName).join(', ');
  return {
    error: `${id} appears in ${hits.length} documents: ${names}`,
    remedy: `run: ${CLI} plan status`,
    candidates: hits.map((hit) => hit.docName),
  };
}

function matchTableColumns(columns, known) {
  const matched = {};
  const used = new Set();
  for (const [key, headers] of Object.entries(known)) {
    const index = findColumn(columns, headers);
    matched[key] = index >= 0 ? columns[index] : null;
    if (index >= 0) used.add(index);
  }
  return {
    columns,
    matched,
    unmatched: columns.filter((_, index) => !used.has(index)),
  };
}

export async function planLabels(root) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { docs, format } = loaded;
  const known = {
    id: format.idHeaders,
    tier: format.tierHeaders,
    lane: format.laneHeaders,
    reviewer: format.reviewerHeaders,
    files: format.filesHeaders,
    priority: format.priorityHeaders,
    state: format.stateHeaders,
    depends: format.dependsHeaders,
    title: format.titleHeaders,
    evidence: format.evidenceHeaders,
  };
  const documents = docs.map((doc) => {
    const tables = (doc.trackers.length > 0 ? doc.trackers : [[]]).map((cols) => matchTableColumns(cols, known));
    const first = tables[0];
    const unmatched = [...new Set(tables.flatMap((t) => t.unmatched))];
    return {
      name: doc.name,
      path: doc.path,
      archived: Boolean(doc.archived),
      columns: first.columns,
      matched: first.matched,
      unmatched,
      tables,
    };
  });
  return {
    root,
    template: format.name,
    source: format.source,
    configured: format.source.endsWith(' plans'),
    directories: format.directories.map((dir) => dir.path),
    columns: known,
    wave: { label: format.waveLabel, members: format.waveMembers },
    states: format.stateNames,
    documents,
  };
}

function progressOf(counts, format) {
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const from = format.order.findIndex((id) => format.satisfies.has(id));
  let done = 0;
  for (const [state, count] of Object.entries(counts)) {
    if (from >= 0 && format.order.indexOf(state) >= from) done += count;
  }
  return {
    total,
    done,
    remaining: total - done,
    percent: total === 0 ? null : Math.round((done / total) * 100),
  };
}

function summarizeDocs(documents, format) {
  const totals = {};
  const tierTotals = {};
  const waveTotals = {};
  const laneTotals = {};
  for (const doc of documents) {
    for (const [state, count] of Object.entries(doc.counts)) totals[state] = (totals[state] ?? 0) + count;
    for (const [tier, count] of Object.entries(doc.tiers)) tierTotals[tier] = (tierTotals[tier] ?? 0) + count;
    for (const [wave, count] of Object.entries(doc.waves)) waveTotals[wave] = (waveTotals[wave] ?? 0) + count;
    for (const [lane, count] of Object.entries(doc.lanes)) laneTotals[lane] = (laneTotals[lane] ?? 0) + count;
  }
  return {
    totals,
    progress: progressOf(totals, format),
    tiers: tierTotals,
    untagged: documents.reduce((sum, doc) => sum + doc.untagged, 0),
    waves: waveTotals,
    lanes: laneTotals,
    unlaned: documents.reduce((sum, doc) => sum + doc.unlaned, 0),
  };
}

export async function planStatus(root, { active = false, archived = false, doc = null } = {}) {
  if (active && archived) {
    return {
      root,
      error: 'plan status takes --active or --archived, not both',
      remedy: `run: ${CLI} plan status --active  |  ${CLI} plan status --archived`,
    };
  }
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { slices, docs, diagnostics, format } = loaded;
  const allDocuments = docs.map((d) => {
    const own = slices.filter((slice) => slice.docPath === d.path);
    const counts = {};
    for (const slice of own) counts[slice.state] = (counts[slice.state] ?? 0) + 1;
    const tiers = {};
    const labels = new Map();
    let untagged = 0;
    for (const slice of own) {
      if (slice.tierKey === '') {
        untagged += 1;
        continue;
      }
      if (!labels.has(slice.tierKey)) {
        labels.set(slice.tierKey, slice.tier.trim().split(/\s+/)[0] || slice.tierKey);
      }
      const label = labels.get(slice.tierKey);
      tiers[label] = (tiers[label] ?? 0) + 1;
    }
    const tracked = new Set(own.map((slice) => slice.id));
    const waves = {};
    for (const wave of d.waves) {
      const key = wave.keys[0];
      if (key === undefined) continue;
      const hits = wave.ids.filter((id) => tracked.has(id)).length;
      if (hits > 0) waves[key] = (waves[key] ?? 0) + hits;
    }
    const lanes = {};
    const laneLabels = new Map();
    let unlaned = 0;
    for (const slice of own) {
      if (slice.laneKey === '') {
        unlaned += 1;
        continue;
      }
      if (!laneLabels.has(slice.laneKey)) {
        laneLabels.set(slice.laneKey, slice.lane.trim().split(/\s+/)[0] || slice.laneKey);
      }
      const label = laneLabels.get(slice.laneKey);
      lanes[label] = (lanes[label] ?? 0) + 1;
    }
    return {
      name: d.name,
      path: d.path,
      kind: d.kind,
      number: d.number,
      archived: Boolean(d.archived),
      slices: own.length,
      counts,
      progress: progressOf(counts, format),
      tiers,
      untagged,
      waves,
      lanes,
      unlaned,
      diagnostics: d.diagnostics ?? [],
    };
  });

  const documents = allDocuments.filter((d) => {
    if (active && d.archived) return false;
    if (archived && !d.archived) return false;
    if (doc && !matchesDoc(d, doc)) return false;
    return true;
  });
  const docPaths = new Set(documents.map((d) => d.path));
  const scopedSlices = slices.filter((slice) => docPaths.has(slice.docPath));
  const summary = summarizeDocs(documents, format);
  const activeDocs = allDocuments.filter((d) => !d.archived && (!doc || matchesDoc(d, doc)));
  const archivedDocs = allDocuments.filter((d) => d.archived && (!doc || matchesDoc(d, doc)));
  const activeSummary = summarizeDocs(activeDocs, format);
  const archivedSummary = summarizeDocs(archivedDocs, format);
  const ready = archived
    ? scopedSlices.filter((slice) => slice.ready).length
    : scopedSlices.filter((slice) => slice.ready && !slice.archived).length;

  return {
    root,
    template: format.name,
    directories: format.directories.map((dir) => dir.path),
    stateOrder: format.order,
    scope: active ? 'active' : archived ? 'archived' : 'all',
    documents,
    ...summary,
    active: {
      documents: activeDocs.length,
      totals: activeSummary.totals,
      progress: activeSummary.progress,
      ready: slices.filter((slice) => slice.ready && !slice.archived && (!doc || matchesDoc(slice, doc))).length,
    },
    archived: {
      documents: archivedDocs.length,
      totals: archivedSummary.totals,
      progress: archivedSummary.progress,
    },
    ready,
    diagnostics,
  };
}

function publicSlice(slice) {
  const section = sectionFor(slice.doc, slice.id);
  return {
    key: slice.key,
    id: slice.id,
    doc: slice.docName,
    path: slice.docPath,
    archived: slice.archived,
    title: slice.title,
    state: slice.state,
    tier: slice.tier === '' ? null : slice.tier,
    lane: slice.lane === '' ? null : slice.lane,
    reviewer: slice.reviewer === '' ? null : slice.reviewer,
    files: slice.files === '' ? null : slice.files,
    priority: slice.priority === '' ? null : slice.priority,
    waves: slice.waves,
    dependsOn: slice.dependsOn,
    unknownDependencies: slice.unknownDeps,
    section,
    sectionBytes: Buffer.byteLength(section ?? '', 'utf8'),
  };
}

/** Every tracker row in board shape, without scanning or copying section bodies. */
export async function planBoardSlices(root) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  return loaded.slices.map((slice) => ({
    key: slice.key,
    id: slice.id,
    doc: slice.docName,
    path: slice.docPath,
    archived: slice.archived,
    title: slice.title,
    state: slice.state,
    tier: slice.tier === '' ? null : slice.tier,
    lane: slice.lane === '' ? null : slice.lane,
    reviewer: slice.reviewer === '' ? null : slice.reviewer,
    files: slice.files === '' ? null : slice.files,
    priority: slice.priority === '' ? null : slice.priority,
    waves: slice.waves,
    dependsOn: slice.dependsOn,
    resolvedDeps: slice.resolvedDeps,
    unknownDependencies: slice.unknownDeps,
    duplicate: slice.duplicate,
  }));
}

function inTier(slice, tier) {
  const raw = trimmed(tier);
  if (!raw) return true;
  const want = keyOf(raw);
  return want !== '' && slice.tierKey === want;
}

function inLane(slice, lane) {
  const raw = trimmed(lane);
  if (!raw) return true;
  const want = keyOf(raw);
  return want !== '' && slice.laneKey === want;
}

function inWave(slice, wave) {
  const raw = trimmed(wave);
  return !raw || slice.waves.some((key) => keysOf(raw).includes(key));
}

function scopeNote(opts) {
  const parts = ['tier', 'wave', 'lane', 'doc'].filter((k) => trimmed(opts[k])).map((k) => `${k} ${opts[k]}`);
  return parts.length === 0 ? '' : ` in ${parts.join(' and ')}`;
}

export async function planNext(
  root,
  id = null,
  { tier = null, wave = null, lane = null, doc = null, strategy = null, includeArchived = null } = {},
) {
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
  const tierOrder = config?.selection?.tierOrder ?? [];
  const allowArchived = includeArchived === null ? Boolean(config?.selection?.includeArchived) : Boolean(includeArchived);
  const graph = buildPlanGraph(slices, format);
  if (id) {
    const ref = parseSliceRef(id, doc);
    const hits = hitsFor(slices, id, doc, { includeArchived: allowArchived });
    if (hits.length === 0) return { root, ...missing(ref.id, ref.doc) };
    if (hits.length > 1) return { root, ...ambiguous(ref.id, hits) };
    return {
      root,
      next: publicSlice(hits[0]),
      selection: null,
      cycles: graph.cyclesFor(hits),
      reason: null,
      diagnostics,
    };
  }
  const candidatePool = allowArchived ? slices : slices.filter((slice) => !slice.archived);
  const scope = (slice) => inTier(slice, tier) && inWave(slice, wave) && inLane(slice, lane) && matchesDoc(slice, doc);
  const scopedPool = candidatePool.filter(scope);
  const cycles = graph.cyclesFor(scopedPool);
  const reviewState = format.roleIds.get('review') ?? null;
  const awaiting = reviewState === null ? [] : scopedPool.filter((slice) => slice.state === reviewState);
  const awaitingReview = () => awaiting.map((s) => ({ id: s.id, doc: s.docName, reviewer: s.reviewer === '' ? null : s.reviewer }));
  const ready = scopedPool
    .filter((slice) => graph.isReady(slice))
    .sort((a, b) => compareByStrategy(a, b, graph, activeStrategy, tierOrder));
  if (ready.length > 0) {
    const chosen = ready[0];
    return {
      root,
      next: publicSlice(chosen),
      selection: selectionInfo(chosen, graph, activeStrategy, tierOrder),
      cycles,
      reason: null,
      awaitingReview: awaitingReview(),
      diagnostics,
    };
  }
  const waiting = scopedPool
    .filter((slice) => slice.state === format.ready && !graph.inCycle.has(sliceKey(slice.docPath, slice.id)))
    .sort(compareSlice);
  const label = (format.stateNames[format.order.indexOf(format.ready)] ?? format.ready).toLowerCase();
  const where = scopeNote({ tier, wave, lane, doc });
  const reason = waiting.length === 0
    ? (cycles.length > 0 ? `dependency cycle blocks ${label} slices${where}` : `no ${label} slices${where}`)
    : `no ${label} slice has its dependencies complete${where}`;
  return {
    root,
    next: null,
    selection: null,
    reason,
    tier: tier ?? null,
    wave: wave ?? null,
    lane: lane ?? null,
    awaitingReview: awaitingReview(),
    blocked: waiting.map((s) => ({
      key: s.key,
      id: s.id,
      doc: s.docName,
      dependsOn: s.dependsOn,
      unknownDependencies: s.unknownDeps,
      blockers: graph.metricFor(s)?.blockers ?? [],
    })),
    cycles,
    diagnostics,
  };
}

export async function planDone(root, id, opts = {}) {
  return writePlanDone(root, id, opts, loadPlanState);
}

export { splitRow, findColumn, sectionFor, parseSliceRef, matchesDoc, hitsFor, compareSlice };

export function formatCounts(counts, order = []) {
  const keys = rankCounts(counts, order);
  return keys.map((key) => `${key}=${counts[key]}`).join(' ');
}
