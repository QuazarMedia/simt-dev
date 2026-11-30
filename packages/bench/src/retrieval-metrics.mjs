import { performance } from 'node:perf_hooks';

import { searchEntityCandidates } from '../../../src/index/entities.mjs';
import { rrfFuse } from '../../../src/index/map.mjs';
import { couplingHits, prepareMapStructure, structuralHits } from '../../../src/index/map-v2.mjs';
import { searchWithFeedback } from '../../../src/index/prf.mjs';
import { searchFtsBm25F } from '../../../src/index/store.mjs';
import { mean } from '../../../src/measure/stats.mjs';
import { cmp } from '../../../src/util/sort.mjs';

export const PACKET_BUDGETS = Object.freeze([1024, 2048, 4096]);

const ratio = (hits, count) => count === 0 ? null : hits / count;
const unique = (items = []) => [...new Set(items)];
const countMatching = (items, expected) => items.filter((item) => expected.has(item)).length;
const average = (values) => {
  const measured = values.filter((value) => value !== null);
  return measured.length ? mean(measured) : null;
};

export function gradeRanking(ranking, relevant) {
  const order = unique(ranking);
  const gold = new Set(relevant);
  const first = order.findIndex((item) => gold.has(item));
  let dcg = 0;
  let ideal = 0;
  for (let rank = 0; rank < 10; rank += 1) {
    const discount = 1 / Math.log2(rank + 2);
    if (gold.has(order[rank])) dcg += discount;
    if (rank < gold.size) ideal += discount;
  }
  return {
    recallAt5: ratio(countMatching(order.slice(0, 5), gold), gold.size),
    recallAt10: ratio(countMatching(order.slice(0, 10), gold), gold.size),
    reciprocalRank: gold.size === 0 ? null : first === -1 ? 0 : 1 / (first + 1),
    ndcgAt10: ratio(dcg, ideal),
  };
}

function expectedFacets({ subtasks = [], excludes = [] }) {
  const expected = new Map();
  for (const subtask of subtasks) {
    for (const [facet, ids] of Object.entries(subtask.facets ?? {})) {
      if (ids.length === 0) continue;
      const matches = expected.get(facet) ?? new Set();
      for (const id of ids) matches.add(id);
      expected.set(facet, matches);
    }
  }
  if (excludes.length > 0) {
    expected.set('CAUTIONS', new Set([...(expected.get('CAUTIONS') ?? []), ...excludes]));
  }
  return expected;
}

/** The grader receives only evidence present in the final rendered packet. */
export function gradePacket(packet, gold, budget) {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new Error('packet budget must be a non-negative integer');
  if (typeof packet?.text !== 'string') throw new Error('packet must contain rendered text');
  const bytes = Buffer.byteLength(packet.text, 'utf8');
  const fits = bytes <= budget;
  // An oversized result is unusable under the requested budget. Counting a
  // prefix here could credit a partial line or evidence the user never received.
  const files = new Set(fits ? packet.files : []);
  const facets = fits ? packet.facets ?? {} : {};
  const subtaskRecall = (gold.subtasks ?? []).map((task) => {
    const targets = unique(task.files);
    return ratio(countMatching(targets, files), targets.length);
  });
  const expected = expectedFacets(gold);
  const coveredFacets = [...expected.keys()].sort(cmp).filter((facet) =>
    unique(facets[facet]).some((id) => expected.get(facet).has(id)));
  const observedSubtasks = subtaskRecall.filter((value) => value !== null);
  return {
    bytes,
    fits,
    subtaskRecall,
    minSubtaskCoverage: observedSubtasks.length ? Math.min(...observedSubtasks) : null,
    meanSubtaskRecall: average(subtaskRecall),
    facetCompleteness: ratio(coveredFacets.length, expected.size),
    coveredFacets,
  };
}

export function gradeImpact(ranking, { dependents = [], cochange = [], hubOnly = [] } = {}) {
  const order = unique(ranking);
  const gold = new Set([...dependents, ...cochange]);
  const hub = new Set(hubOnly.filter((item) => !gold.has(item)));
  const top = order.slice(0, 10);
  return {
    precisionAt10: ratio(countMatching(top, gold), top.length),
    recallFull: ratio(countMatching(order, gold), gold.size),
    hubNoiseRatio: ratio(countMatching(order, hub), order.length),
  };
}

export function gradeGovernance(result, relevant) {
  const order = unique(result);
  const gold = new Set(relevant);
  const hits = countMatching(order, gold);
  return { precision: ratio(hits, order.length), recall: ratio(hits, gold.size) };
}

export function summarizeLatency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  if (sorted.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error('latency samples must be finite and non-negative');
  }
  if (!sorted.length) return { samples: 0, p50Ms: null, p95Ms: null };
  const midpoint = (sorted.length - 1) / 2;
  return {
    samples: sorted.length,
    p50Ms: (sorted[Math.floor(midpoint)] + sorted[Math.ceil(midpoint)]) / 2,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

/** Prepare a cold fixture per sample. Warm samples reuse one primed fixture. */
export async function measureRetrievalLatency({
  prepare, run, dispose = async () => {}, samples = 20, now = () => performance.now(),
}) {
  if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('latency sample count must be a positive integer');
  const cold = [];
  const warm = [];
  async function measure(repo, output) {
    const started = now();
    await run(repo);
    output.push(now() - started);
  }
  for (let index = 0; index < samples; index += 1) {
    const repo = await prepare();
    try {
      await measure(repo, cold);
    } finally {
      await dispose(repo);
    }
  }
  const repo = await prepare();
  try {
    await run(repo);
    for (let index = 0; index < samples; index += 1) await measure(repo, warm);
  } finally {
    await dispose(repo);
  }
  return { cold: summarizeLatency(cold), warm: summarizeLatency(warm) };
}

/**
 * Attribute one `rankMapV2` call to its five phases (plan 0006 V02) so a scale
 * run's latency lands on the channel that caused it. Phases run the engine's
 * own primitives with `rankMapV2`'s exact arguments, sequentially, because a
 * timed parallel block would split wall time between channels the run did not
 * isolate. `ftsMs` includes the guarded PRF expansion: it is the lexical
 * channel, and the 17-query defect lives in that channel, not in the fielded
 * search alone. `packMs` is the residual fusion and ranking assembly.
 */
export async function measureMapPhases({ root, graph, task, now = () => performance.now() }) {
  // `root` may be null: every engine call below takes its data from the
  // supplied `graph`/fielded rows and only falls back to SQLite when those
  // are absent, so the profiler stays usable offline.
  if (!graph || typeof task !== 'string') throw new Error('map phases require a graph and task');
  const time = async (fn) => {
    const started = now();
    const value = await fn();
    return [value, now() - started];
  };
  const cleanCsr = graph.csrView && !graph._dirtyFiles ? graph.csrView : null;
  const paths = cleanCsr
    ? { has: (p) => cleanCsr.hasPath(p), get size() { return cleanCsr.fileCount; }, [Symbol.iterator]: () => cleanCsr.paths[Symbol.iterator]() }
    : new Set(graph.files.map(({ path }) => path));
  const fts = graph.nativeLexical ? undefined : graph.fieldedRows;
  const expectedBuild = graph.basis?.index?.build ?? cleanCsr?.meta?.build ?? null;
  const expectedTree = graph.basis?.index?.tree ?? cleanCsr?.meta?.tree ?? null;
  const [entityResult, entityMs] = await time(() => searchEntityCandidates(root, task, {
    files: cleanCsr ? undefined : graph.files,
    symbols: cleanCsr ? undefined : graph.symbols,
    csrView: graph.csrView ?? null,
    fts,
    _sqliteSynced: graph._sqliteSynced,
    _dirtyPathSet: graph._dirtyPathSet,
    _overlayFiles: graph._overlayFiles,
    _overlaySymbols: graph._overlaySymbols,
    expectedBuild,
    expectedTree,
  }));
  const [lexicalResult, lexicalMs] = await time(async () => {
    const rows = await searchFtsBm25F(root, task, { fts, expectedBuild, expectedTree, hydrateRows: false });
    const feedback = await searchWithFeedback(root, task, { ranking: rows, graph, anchors: entityResult.anchors, fts });
    return feedback.ranking.filter(({ path }) => paths.has(path));
  });
  const exact = entityResult.candidates.filter(({ tier, path }) => tier <= 2 && paths.has(path));
  const phrases = new Map(entityResult.candidates.map(({ path, phrase, components }) => [path, { phrase, score: components.proximity }]));
  const lexical = [...lexicalResult].map((row) => ({
    ...row, score: row.score + (phrases.get(row.path)?.score ?? 0), phrase: phrases.get(row.path)?.phrase ?? [],
  })).sort((a, b) => b.score - a.score || cmp(a.path, b.path));
  const edgeCochange = graph.csrView && !graph._dirtyEdges && !graph.csrView.hasEdgeKind('cochange')
    ? []
    : graph.edges.filter(({ kind }) => kind === 'cochange');
  const changes = [...(graph.cochange ?? []), ...edgeCochange]
    .sort((a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst));
  const [directional, graphMs] = await time(() => {
    const seedPaths = new Set([
      ...exact.slice(0, 12).map(({ path }) => path),
      ...lexical.slice(0, 12).map(({ path }) => path),
    ]);
    const prepared = graph.csrView && !graph._dirtyBinding
      ? graph.csrView.seededSymbolStructure(seedPaths)
      : prepareMapStructure(graph);
    return structuralHits(prepared, paths, exact, lexical);
  });
  const [couplingResult, couplingMs] = await time(() => {
    const anchors = exact.length ? exact : lexical;
    const precomputed = cleanCsr?.hasConceptualNeighbors
      ? cleanCsr.conceptualPartners(new Set(anchors.slice(0, 3).map(({ path }) => path)), { limit: 60 })
      : null;
    return couplingHits(fts ?? [], changes, anchors, paths, precomputed);
  });
  const [ranked, packMs] = await time(() => rrfFuse([
    { id: 'entity', weight: 3, items: exact },
    { id: 'bm25f', weight: 2, items: lexical },
    { id: 'directional', weight: 1, items: directional },
    { id: 'coupling', weight: 0.6, items: couplingResult },
  ]));
  return { ftsMs: lexicalMs, entityMs, graphMs, couplingMs, packMs, ranked: ranked.length };
}

/** Reports preserve task weighting and make unknown denominators explicit. */
export function summarizeRetrieval(rows) {
  const strata = new Map();
  for (const row of [...rows].sort((a, b) => cmp(a.id, b.id))) {
    const cohort = strata.get(row.stratum) ?? [];
    cohort.push(row.metrics);
    strata.set(row.stratum, cohort);
  }
  return [...strata].sort(([left], [right]) => cmp(left, right)).map(([stratum, cohort]) => {
    const keys = unique(cohort.flatMap(Object.keys)).sort(cmp);
    const metrics = Object.fromEntries(keys.map((key) => {
      const values = cohort.map((row) => row[key]).filter(Number.isFinite);
      return [key, { value: average(values), measured: values.length }];
    }));
    return { stratum, tasks: cohort.length, metrics };
  });
}

export function renderRetrievalSummary(summary) {
  const lines = ['| Stratum | Tasks | Metric | Mean | Measured |', '| --- | ---: | --- | ---: | ---: |'];
  for (const { stratum, tasks, metrics } of summary) {
    for (const [name, { value, measured }] of Object.entries(metrics)) {
      lines.push(`| ${stratum} | ${tasks} | ${name} | ${value === null ? '—' : value.toFixed(6)} | ${measured} |`);
    }
  }
  return lines.join('\n');
}
