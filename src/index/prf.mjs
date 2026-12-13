import { isDocPath } from '../brief/kind.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { cmp } from '../util/sort.mjs';
import {
  BM25F_FIELDS, BM25F_WEIGHTS, FIELD_RESULT_LIMIT, LEGACY_BM25F_FIELDS, LEGACY_BM25F_WEIGHTS,
  V3_BM25F_FIELDS, V3_BM25F_WEIGHTS, fieldCandidateStatement, fieldQueryTerms, ftsQuote, scoreFtsBm25F,
} from './bm25f.mjs';
import { resolveEntityAnchors } from './entities.mjs';
import { searchBmwBm25F } from './bmw-index.mjs';
import { readConceptExpansions } from './graph-read.mjs';
import { collectFileTerms } from './lexical.mjs';
import { readSqliteBatch } from './persist.mjs';
import { readGraph, searchFtsBm25F } from './store.mjs';

const LIMITS = Object.freeze({ sources: 3, terms: 6, margin: 0.35, original: 0.7 });
export const EXPANSION_WEIGHT = 0.3;
export const FEEDBACK_MARGIN = LIMITS.margin;
const byScore = (a, b) => b.score - a.score || cmp(a.path, b.path);
const round = (value) => Math.round(value * 1e6) / 1e6;

export function feedbackSources(ranking, edges, documents, precomputedIncoming = null) {
  const paths = new Set(ranking.map(({ path }) => path));
  const incoming = precomputedIncoming ?? (() => {
    const map = new Map();
    for (const { src, dst } of edges) {
      if (src === dst || !paths.has(dst)) continue;
      const callers = map.get(dst) ?? new Set();
      callers.add(src);
      map.set(dst, callers);
    }
    return map;
  })();
  const hub = Math.max(8, Math.ceil(Math.sqrt(documents)));
  const eligible = ranking.filter(({ path, score }) =>
    score > 0 && !isTestPath(path) && (incoming.get(path)?.size ?? 0) < hub);
  const nonDoc = eligible.filter(({ path }) => !isDocPath(path));
  return (nonDoc.length ? nonDoc : eligible).slice(0, LIMITS.sources);
}

function bo1(tf, collectionFrequency, documents) {
  const lambda = collectionFrequency / documents;
  return tf * Math.log2(1 + 1 / lambda) + Math.log2(1 + lambda);
}

export function scoreTerms(task, sources, evidence, method, expansionWeight = EXPANSION_WEIGHT) {
  const original = new Set(fieldQueryTerms(task));
  const candidates = new Map();
  for (const { path, score } of sources) {
    const terms = evidence.files.get(path) ?? new Map();
    const length = [...terms.values()].reduce((sum, tf) => sum + tf, 0);
    for (const [term, tf] of [...terms].sort(([a], [b]) => cmp(a, b))) {
      const statistics = evidence.terms.get(term);
      if (original.has(term) || [...term].length < 3 || tf <= 0
        || !statistics || statistics.cf <= 0 || statistics.df < 2 || statistics.df / evidence.documents > 0.2) continue;
      const entry = candidates.get(term) ?? { term, sources: [], tf: 0, score: 0 };
      entry.sources.push(path);
      entry.tf += tf;
      if (method === 'rm3-lite') entry.score += score * tf / length;
      candidates.set(term, entry);
    }
  }
  if (method === 'bo1') {
    for (const entry of candidates.values()) entry.score = bo1(entry.tf, evidence.terms.get(entry.term).cf, evidence.documents);
  }
  const top = [...candidates.values()].sort((a, b) => b.score - a.score || cmp(a.term, b.term)).slice(0, LIMITS.terms);
  const total = top.reduce((sum, { score }) => sum + score, 0);
  return top.map(({ term, score, sources }) => ({
    term, score, weight: expansionWeight * score / total, sources: sources.sort(cmp),
  }));
}

export function interpolate(original, expansion, channels) {
  const rows = new Map();
  function add(ranking, weight, signal) {
    const best = ranking.reduce((score, row) => Math.max(score, row.score), 0);
    if (best <= 0) return;
    for (const row of ranking) {
      const entry = rows.get(row.path) ?? { path: row.path, kind: row.kind, original: 0, feedback: 0 };
      entry[signal] += weight * row.score / best;
      rows.set(row.path, entry);
    }
  }
  add(original, LIMITS.original, 'original');
  for (const [index, { weight }] of expansion.entries()) add(channels[index], weight, 'feedback');
  return [...rows.values()].map(({ path, kind, original, feedback }) => {
    const primary = round(original);
    const added = round(feedback);
    return { path, kind, score: primary + added, original: primary, feedback: added };
  })
    .sort(byScore).slice(0, FIELD_RESULT_LIMIT);
}

async function readFeedback(root, paths) {
  const { results, error } = await readSqliteBatch(root, [
    ['select count(*) as documents from lexical_files'],
    [`select s.path, ft.term, ft.tf, ts.df, ts.cf
      from sources s join file_terms ft on ft.source_id = s.id join term_stats ts on ts.term = ft.term
      where s.kind = 'blob' and s.path in (select value from json_each(?))
      order by s.path, ft.term`, [JSON.stringify(paths)]],
  ]);
  const files = new Map();
  const terms = new Map();
  for (const { path, term, tf, df, cf } of results?.[1] ?? []) {
    const counts = files.get(path) ?? new Map();
    counts.set(term, tf);
    files.set(path, counts);
    terms.set(term, { df, cf });
  }
  return { documents: results?.[0]?.[0]?.documents ?? 0, files, terms, error };
}

function overlayFeedback(fts, paths) {
  const all = collectFileTerms(fts);
  const files = new Map(paths.filter((path) => all.has(path)).map((path) => [path, all.get(path)]));
  const terms = new Map([...new Set([...files.values()].flatMap((counts) => [...counts.keys()]))]
    .map((term) => [term, { df: 0, cf: 0 }]));
  for (const counts of all.values()) {
    for (const [term, tf] of counts) {
      const stats = terms.get(term);
      if (!stats) continue;
      stats.df += 1;
      stats.cf += tf;
    }
  }
  return { documents: all.size, files, terms, error: fts.error ?? null };
}

function hasTier1Anchor(anchors) {
  for (const hits of anchors.values()) {
    if (hits.some(({ kind, quoted }) => kind === 'path' || kind === 'suffix' || kind === 'qualified-symbol' || quoted === true)) {
      return true;
    }
  }
  return false;
}

async function expandTermBatch(root, terms, fields = V3_BM25F_FIELDS) {
  const run = async (columns, weights) => {
    const active = fields.filter((name) => columns.includes(name));
    const prefix = active.length === columns.length ? '' : `{${active.join(' ')}} : `;
    return readSqliteBatch(root, [
      ["select value from meta where key = 'fts_field_stats'"],
      ...terms.map(({ term }) => fieldCandidateStatement([term], active, FIELD_RESULT_LIMIT, { columns, weights })),
      ...terms.map(({ term }) => ['select count(*) as df from fts where fts match ?', [`${prefix}${ftsQuote(term)}`]]),
    ], { legacySql: null });
  };
  let batch = await run(BM25F_FIELDS, BM25F_WEIGHTS);
  let active = fields;
  if (batch.error && String(batch.error.message ?? batch.error).includes('no such column')) {
    active = fields.filter((name) => V3_BM25F_FIELDS.includes(name));
    batch = await run(V3_BM25F_FIELDS, V3_BM25F_WEIGHTS);
  }
  if (batch.error && String(batch.error.message ?? batch.error).includes('no such column')) {
    active = fields.filter((name) => LEGACY_BM25F_FIELDS.includes(name));
    batch = await run(LEGACY_BM25F_FIELDS, LEGACY_BM25F_WEIGHTS);
  }
  return { batch, active };
}

/**
 * Score every expansion term, from the BMW sidecar when `scorer` is 'bmw' and from FTS5 otherwise.
 * The sidecar scores each term exactly over all postings; the FTS5 path rescores only the 200 rows
 * FTS5 pre-cut by `bm25`, so the two agree on a term's top hits but not always beyond them. v3 stays
 * on FTS5 because its rankings are byte-frozen (dev:ADR-291). A missing or stale sidecar falls back
 * to FTS5 for the whole batch rather than mixing the two scorers inside one query.
 */
async function scoreExpansionTerms(root, terms, { fields, scorer, expectedBuild, expectedTree }) {
  if (scorer === 'bmw') {
    const lists = [];
    for (const { term } of terms) {
      const found = await searchBmwBm25F(root, term, {
        fields, limit: FIELD_RESULT_LIMIT, expectedBuild, expectedTree, hydrateRows: false,
      });
      if (!found) break;
      lists.push(found.hits);
    }
    if (lists.length === terms.length) return { results: lists, error: null };
  }
  const { batch, active } = await expandTermBatch(root, terms, fields);
  if (batch.error || !batch.results) return { results: null, error: batch.error };
  const rawStats = batch.results[0]?.[0]?.value;
  const parsedStats = rawStats ? JSON.parse(rawStats) : null;
  const results = terms.map(({ term }, index) => {
    const rows = batch.results[1 + index] ?? [];
    const df = batch.results[1 + terms.length + index]?.[0]?.df ?? 0;
    const stats = parsedStats ? { N: parsedStats.N, avgdl: parsedStats.avgdl, df: [df] } : null;
    return scoreFtsBm25F(rows, term, { fields: active, stats });
  });
  return { results, error: null };
}

/** Execute only after the caller has built or supplied a fielded index. */
export async function searchWithFeedback(root, task, {
  ranking, graph, anchors, fts, method = 'bo1', expansionWeight = null, fields = V3_BM25F_FIELDS,
  scorer = 'fts', expectedBuild = null, expectedTree = null,
} = {}) {
  if (method !== 'bo1' && method !== 'rm3-lite') throw new Error(`unknown feedback method: ${method}`);
  const original = ranking ?? await searchFtsBm25F(root, task, { fts, fields });
  const unchanged = (reason, error = null) => ({ ranking: original, expansion: [], reason, error });
  if (original.error) return unchanged('index-unavailable', original.error);
  if (original.length < 2 || original[0].score <= 0) return unchanged('insufficient-results');
  if (expansionWeight !== null) {
    if (!(expansionWeight > 0)) return unchanged('confident-top1');
  } else {
    const margin = (original[0].score - original[1].score) / original[0].score;
    if (margin >= LIMITS.margin) return unchanged('confident-top1');
  }

  const index = graph ?? await readGraph(root);
  const cleanCsr = index.csrView && (index.csrView.overlayAware || (!index._dirtyFiles && !index._dirtyEdges)) ? index.csrView : null;
  if (!cleanCsr) {
    const graphError = index.files.error ?? index.symbols.error ?? index.edges.error;
    if (graphError) return unchanged('index-unavailable', graphError);
  }
  const resolvedAnchors = anchors ?? resolveEntityAnchors(task, cleanCsr ? { files: [], csrView: cleanCsr } : index);
  const bareSymbolQuery = resolvedAnchors.size > 0 && String(task ?? '').trim().split(/\s+/).length === 1;
  if (hasTier1Anchor(resolvedAnchors) || bareSymbolQuery) return unchanged('exact-anchor');
  const useFastIncoming = Boolean(cleanCsr && !cleanCsr.hasEdgeKind('cochange') && cleanCsr.edgeKindsOnlyImportCall !== false);
  const precomputedIncoming = useFastIncoming
    ? cleanCsr.incomingCountsForTargets(original.map(({ path }) => path))
    : null;
  const sources = feedbackSources(
    original,
    precomputedIncoming ? [] : index.edges,
    cleanCsr ? cleanCsr.fileCount : index.files.length,
    precomputedIncoming,
  );
  if (!sources.length) return unchanged('no-feedback-sources');
  const paths = sources.map(({ path }) => path);
  const evidence = fts === undefined ? await readFeedback(root, paths) : overlayFeedback(fts, paths);
  if (evidence.error) return unchanged('index-unavailable', evidence.error);
  const expansion = scoreTerms(
    task,
    sources,
    evidence,
    method,
    expansionWeight === null ? EXPANSION_WEIGHT : expansionWeight,
  );
  if (!expansion.length) return unchanged('no-feedback-terms');

  let results;
  let error = null;
  if (fts === undefined) {
    ({ results, error } = await scoreExpansionTerms(root, expansion, { fields, scorer, expectedBuild, expectedTree }));
  } else {
    results = expansion.map(({ term }) => scoreFtsBm25F(fts, term, { fields }));
  }
  if (!results || error) return unchanged('index-unavailable', error);
  return { ranking: interpolate(original, expansion, results), expansion, reason: null, error: null };
}

export function capConceptTerms(terms, cap) {
  const totalWeight = terms.reduce((sum, { weight }) => sum + weight, 0);
  return totalWeight > cap
    ? terms.map((row) => ({ ...row, weight: round((row.weight * cap) / totalWeight) }))
    : terms;
}

export async function searchWithConceptMap(root, task, {
  ranking = [], fts, conceptRows = null, expansionWeight = null, fields = V3_BM25F_FIELDS,
  scorer = 'fts', expectedBuild = null, expectedTree = null,
} = {}) {
  const cap = expansionWeight === null ? 0.35 : expansionWeight;
  if (!(cap > 0)) return { ranking, conceptExpansions: [], reason: 'confident-top1' };
  const queryTerms = fieldQueryTerms(task);
  if (!queryTerms.length) return { ranking, conceptExpansions: [], reason: 'empty-query' };
  const { expansions, terms } = await readConceptExpansions(root, queryTerms, { rows: conceptRows });
  if (!terms.length) return { ranking, conceptExpansions: [], reason: 'no-concept-terms' };

  let results;
  let error = null;
  if (fts === undefined) {
    ({ results, error } = await scoreExpansionTerms(root, terms, { fields, scorer, expectedBuild, expectedTree }));
  } else {
    results = terms.map(({ term }) => scoreFtsBm25F(fts, term, { fields }));
  }
  if (!results || error) return { ranking, conceptExpansions: [], reason: 'index-unavailable', error };
  return {
    ranking: interpolate(ranking, capConceptTerms(terms, cap), results),
    conceptExpansions: expansions,
    reason: null,
    error: null,
  };
}
