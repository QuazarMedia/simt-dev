import { isMetaDocPath } from '../brief/kind.mjs';
import { STOPWORDS } from '../text/tokens.mjs';
import { cmp } from '../util/sort.mjs';
import { fieldQueryTerms, scoreFtsBm25F, V3_BM25F_FIELDS } from './bm25f.mjs';
import { readSqliteBatch } from './persist.mjs';

const ANCHOR_TOP_K = 15;
const MAX_ANCHORS = 5;
const MAX_CCAE_TERMS = 6;
const MAX_CCAE_HITS = 80;
const round6 = (v) => Math.round(v * 1e6) / 1e6;

const CODE_NOISE = new Set([
  'async', 'await', 'bool', 'boolean', 'class', 'const', 'default', 'else', 'enum',
  'error', 'export', 'extends', 'false', 'func', 'function', 'impl', 'import', 'interface',
  'null', 'number', 'object', 'private', 'public', 'return', 'static', 'string', 'struct',
  'super', 'switch', 'this', 'throw', 'true', 'type', 'typeof', 'undefined', 'void', 'while',
]);

const COMMIT_NOISE = new Set([
  'add', 'added', 'adds', 'chore', 'clean', 'cleanup', 'commit', 'doc', 'docs',
  'feat', 'fix', 'fixed', 'fixes', 'implement', 'implemented', 'init', 'initial',
  'lint', 'merge', 'minor', 'misc', 'move', 'moved', 'perf', 'refactor', 'remove',
  'removed', 'rename', 'renamed', 'revert', 'style', 'test', 'tests', 'todo',
  'update', 'updated', 'updates', 'use', 'using', 'wip',
]);

export function computeTop1Margin(bm25fHits) {
  if (!Array.isArray(bm25fHits) || bm25fHits.length === 0) return 0;
  const s1 = Number(bm25fHits[0]?.score ?? 0);
  if (!(s1 > 0)) return 0;
  const s2 = Number(bm25fHits[1]?.score ?? 0);
  return Math.max(0, Math.min(1, (s1 - Math.max(0, s2)) / (s1 + 1e-9)));
}

/**
 * Select top-5 cross-channel consensus anchors:
 *  - Case A: files appearing in top-15 of >= 2 orthogonal families ({lex}, {hist}, {sem})
 *  - Case B: when lexical confidence is weak (vocab gap), seed from {hist, sem} top-4.
 */
export function selectConsensusAnchors({
  bm25fHits = [],
  entityHits = [],
  commitIrHits = [],
  commitWalkHits = [],
  translationHits = [],
  codeLsaHits = [],
  top1Margin = null,
  matchedQueryTermCount = null,
  intent = 'default',
  isMeta = null,
} = {}) {
  const families = [
    ['lex', [bm25fHits, entityHits]],
    ['hist', [commitIrHits, commitWalkHits]],
    ['sem', [translationHits, codeLsaHits]],
  ];
  const excludeMeta = intent !== 'docs';
  const metaCheck = isMeta ?? isMetaDocPath;

  const byPath = new Map();
  for (const [fam, lists] of families) {
    for (const list of lists) {
      for (let i = 0; i < Math.min(ANCHOR_TOP_K, list?.length ?? 0); i += 1) {
        const path = list[i]?.path;
        if (!path || (excludeMeta && metaCheck(path))) continue;
        let rec = byPath.get(path);
        if (!rec) {
          rec = { path, fams: new Set(), bestRank: Infinity, rankSum: 0, hits: 0 };
          byPath.set(path, rec);
        }
        rec.fams.add(fam);
        if (i + 1 < rec.bestRank) rec.bestRank = i + 1;
        rec.rankSum += i + 1;
        rec.hits += 1;
      }
    }
  }

  const agreed = [...byPath.values()]
    .filter((r) => r.fams.size >= 2)
    .sort((a, b) => (
      b.fams.size - a.fams.size
      || (a.rankSum / a.hits) - (b.rankSum / b.hits)
      || a.bestRank - b.bestRank
      || cmp(a.path, b.path)
    ))
    .slice(0, MAX_ANCHORS)
    .map((r) => r.path);

  if (agreed.length >= 2) return { anchors: agreed, mode: 'consensus' };

  const margin = top1Margin ?? computeTop1Margin(bm25fHits);
  const weakLex = !bm25fHits.length || margin < 0.15 || (matchedQueryTermCount !== null && matchedQueryTermCount < 2);
  if (!weakLex) return { anchors: agreed, mode: agreed.length ? 'consensus' : 'none' };

  const nonLexCounts = new Map();
  for (const list of [commitWalkHits, commitIrHits, translationHits, codeLsaHits]) {
    for (let i = 0; i < Math.min(8, list?.length ?? 0); i += 1) {
      const path = list[i]?.path;
      if (!path || (excludeMeta && metaCheck(path))) continue;
      const cur = nonLexCounts.get(path) ?? { path, score: 0, bestRank: i + 1 };
      cur.score += 1 / (i + 1);
      if (i + 1 < cur.bestRank) cur.bestRank = i + 1;
      nonLexCounts.set(path, cur);
    }
  }
  const seeded = [...new Set([
    ...agreed,
    ...[...nonLexCounts.values()]
      .sort((a, b) => b.score - a.score || a.bestRank - b.bestRank || cmp(a.path, b.path))
      .map((r) => r.path),
  ])].slice(0, 4);

  return { anchors: seeded, mode: seeded.length ? 'vocab-gap-seed' : 'none' };
}

function extractCandidateTermsFromRows(anchorRows, querySet, { termDf = null, N = 0 } = {}) {
  const support = new Map();
  const maxDf = N >= 16 ? Math.floor(0.15 * N) : Infinity;

  for (const row of anchorRows ?? []) {
    const text = [row.symbol_names ?? '', row.path_tokens ?? '', row.headings ?? ''].join(' ');
    const seenInFile = new Set();
    for (const tok of fieldQueryTerms(text)) {
      if (tok.length < 3 || STOPWORDS.has(tok) || CODE_NOISE.has(tok) || COMMIT_NOISE.has(tok) || /^\d+$/.test(tok)) continue;
      if (querySet.has(tok) || seenInFile.has(tok)) continue;
      seenInFile.add(tok);
      const df = termDf?.get(tok) ?? 1;
      if (df > maxDf) continue;
      support.set(tok, (support.get(tok) ?? 0) + 1);
    }
  }
  return support;
}

function prepareCcaeQuery(task, {
  bm25fHits = [],
  entityHits = [],
  commitIrHits = [],
  commitWalkHits = [],
  translationHits = [],
  codeLsaHits = [],
  allFtsRows = null,
  top1Row = null,
  exactAnchor = false,
  hasScope = false,
  directLexMatch = false,
  intent = 'default',
  isMeta = null,
} = {}) {
  const queryTerms = fieldQueryTerms(task);
  const querySet = new Set(queryTerms);
  if (!queryTerms.length || exactAnchor || hasScope || directLexMatch) {
    return { empty: true, result: { hits: [], ccaeAnchors: [], ccaeTerms: [], cLex: 1, weight: 0, mode: 'none' } };
  }

  const top1Margin = computeTop1Margin(bm25fHits);
  const cLex = Math.min(1, Math.max(0, top1Margin * 2.0));
  const wCcae = top1Margin >= 0.25 ? 0 : round6(1 - cLex);

  let matchedQueryTermCount = null;
  const resolvedTopRow = top1Row ?? (Array.isArray(allFtsRows) && bm25fHits[0]?.path
    ? allFtsRows.find((r) => (r.ref ?? r.path) === bm25fHits[0].path)
    : null);
  if (resolvedTopRow) {
    const hay = new Set(
      V3_BM25F_FIELDS.flatMap((f) => String(resolvedTopRow[f] ?? '').split(/\s+/)).filter(Boolean),
    );
    matchedQueryTermCount = queryTerms.filter((t) => hay.has(t)).length;
  }

  const { anchors, mode } = selectConsensusAnchors({
    bm25fHits,
    entityHits,
    commitIrHits,
    commitWalkHits,
    translationHits,
    codeLsaHits,
    top1Margin,
    matchedQueryTermCount,
    intent,
    isMeta,
  });
  if (!anchors.length || wCcae <= 0) {
    return {
      empty: true,
      result: { hits: [], ccaeAnchors: anchors, ccaeTerms: [], cLex: round6(cLex), weight: wCcae, mode },
    };
  }
  return { empty: false, queryTerms, querySet, anchors, mode, cLex, wCcae };
}

function finalizeCcaeExpansion({
  querySet, anchors, mode, cLex, wCcae, anchorRows, termDf, N, ibmRows,
  candidateRows, stats, allowPath, scoreExpandedQuery = null,
}) {
  const supportMap = extractCandidateTermsFromRows(anchorRows, querySet, { termDf, N });
  if (!supportMap.size) {
    return { hits: [], ccaeAnchors: anchors, ccaeTerms: [], cLex: round6(cLex), weight: wCcae, mode };
  }

  const maxIbmByCode = new Map();
  for (const row of ibmRows ?? []) {
    if (!row?.codeTerm || !(row.p > 0)) continue;
    const prev = maxIbmByCode.get(row.codeTerm) ?? 0;
    if (row.p > prev) maxIbmByCode.set(row.codeTerm, row.p);
  }

  const docN = Math.max(N, 2);
  const minSupport = anchors.length >= 2 ? 2 : 1;
  const scoredTerms = [];
  for (const [term, sup] of supportMap) {
    if (sup < minSupport) continue;
    const df = termDf?.get(term) ?? 1;
    if (N >= 16 && df > Math.floor(0.15 * N)) continue;
    const idf = Math.log(1 + (docN - df + 0.5) / (df + 0.5));
    const ibmBoost = 1 + (maxIbmByCode.get(term) ?? 0);
    scoredTerms.push({ term, score: round6(sup * idf * ibmBoost), support: sup });
  }
  scoredTerms.sort((a, b) => b.score - a.score || cmp(a.term, b.term));
  const topTerms = scoredTerms.slice(0, MAX_CCAE_TERMS);
  if (!topTerms.length) {
    return { hits: [], ccaeAnchors: anchors, ccaeTerms: [], cLex: round6(cLex), weight: wCcae, mode };
  }

  const expandedQuery = topTerms.map((t) => t.term).join(' ');
  const termWeightMap = new Map(topTerms.map((t) => [t.term, Math.min(1, t.score / (topTerms[0].score + 1e-9))]));
  const expandedStats = stats ? { N: stats.N, avgdl: stats.avgdl } : null;
  const scoredHits = typeof scoreExpandedQuery === 'function'
    ? scoreExpandedQuery(expandedQuery, termWeightMap)
    : scoreFtsBm25F(candidateRows ?? [], expandedQuery, {
      fields: V3_BM25F_FIELDS,
      stats: expandedStats,
      termWeights: termWeightMap,
    });

  const hits = [];
  for (const h of scoredHits) {
    if (allowPath && !allowPath(h.path)) continue;
    const raw = round6(h.score);
    if (raw > 0) hits.push({ path: h.path, score: raw });
    if (hits.length >= MAX_CCAE_HITS) break;
  }

  return {
    hits,
    ccaeAnchors: anchors,
    ccaeTerms: topTerms.map((t) => t.term),
    cLex: round6(cLex),
    weight: wCcae,
    mode,
  };
}

/** Synchronous pure CCAE expansion over preloaded/in-memory FTS rows. */
export function runCcaeExpansionSync(task, {
  bm25fHits = [],
  entityHits = [],
  commitIrHits = [],
  commitWalkHits = [],
  translationHits = [],
  codeLsaHits = [],
  allFtsRows = [],
  rowsByPath = null,
  precomputedTermDf = null,
  stats = null,
  allowPath = null,
  translationRows = null,
  scoreExpandedQuery = null,
  exactAnchor = false,
  hasScope = false,
  directLexMatch = false,
  intent = 'default',
  isMeta = null,
} = {}) {
  const prep = prepareCcaeQuery(task, {
    bm25fHits,
    entityHits,
    commitIrHits,
    commitWalkHits,
    translationHits,
    codeLsaHits,
    allFtsRows,
    exactAnchor,
    hasScope,
    directLexMatch,
    intent,
    isMeta,
  });
  if (prep.empty) return prep.result;
  const { querySet, anchors, mode, cLex, wCcae } = prep;
  const anchorRows = [];
  if (rowsByPath) {
    for (const a of anchors) {
      const r = rowsByPath.get(a);
      if (r) anchorRows.push(r);
    }
  } else {
    const anchorSet = new Set(anchors);
    const seen = new Set();
    for (const r of allFtsRows ?? []) {
      const p = r.ref ?? r.path;
      if (anchorSet.has(p) && !seen.has(p)) {
        seen.add(p);
        anchorRows.push(r);
      }
    }
  }
  let termDf = precomputedTermDf;
  let N = Math.max(stats?.N ?? 0, allFtsRows?.length ?? 0);
  if (!termDf) {
    termDf = new Map();
    for (const r of allFtsRows ?? []) {
      const seen = new Set(String(`${r.path_tokens ?? ''} ${r.symbol_names ?? ''} ${r.headings ?? ''}`).split(/\s+/));
      for (const tok of seen) {
        if (tok) termDf.set(tok, (termDf.get(tok) ?? 0) + 1);
      }
    }
  }
  return finalizeCcaeExpansion({
    querySet,
    anchors,
    mode,
    cLex,
    wCcae,
    anchorRows,
    termDf,
    N,
    ibmRows: translationRows ?? [],
    candidateRows: allFtsRows,
    stats,
    allowPath,
    scoreExpandedQuery,
  });
}

/**
 * Cross-Channel Consensus-Anchored Expansion (CCAE):
 * extracts terms from consensus/non-lexical anchors and emits a gated residual
 * channel that repairs vocabulary gaps without drifting confident rank-1 hits.
 */
export async function runCcaeExpansion(root, task, {
  bm25fHits = [],
  entityHits = [],
  commitIrHits = [],
  commitWalkHits = [],
  translationHits = [],
  codeLsaHits = [],
  allFtsRows = null,
  stats = null,
  allowPath = null,
  native = true,
  translationRows = null,
  exactAnchor = false,
  hasScope = false,
  directLexMatch = false,
  intent = 'default',
  isMeta = null,
} = {}) {
  let top1Row = null;
  if (native && root && !Array.isArray(allFtsRows) && bm25fHits[0]?.path && !exactAnchor && !hasScope && !directLexMatch) {
    const { results, error } = await readSqliteBatch(root, [[
      `select f.path_tokens, f.symbol_names, f.qual_names, f.signatures, f.headings, f.body, f.invocations, f.string_literals
       from fts f join nodes n on n.id = f.node_id join sources s on s.id = n.source_id
       where s.kind = 'blob' and s.path = ? limit 1`,
      [bm25fHits[0].path],
    ]], { legacySql: null });
    if (!error && Array.isArray(results?.[0]) && results[0][0]) {
      top1Row = results[0][0];
    }
  }
  const prep = prepareCcaeQuery(task, {
    bm25fHits,
    entityHits,
    commitIrHits,
    commitWalkHits,
    translationHits,
    codeLsaHits,
    allFtsRows,
    top1Row,
    exactAnchor,
    hasScope,
    directLexMatch,
    intent,
    isMeta,
  });
  if (prep.empty) return prep.result;
  const { queryTerms, querySet, anchors, mode, cLex, wCcae } = prep;

  let anchorRows = [];
  let termDf = null;
  let N = stats?.N ?? 0;
  let ibmRows = translationRows;

  if (native && root && !Array.isArray(allFtsRows)) {
    const queries = [
      [
        `select s.path as path, f.path_tokens, f.symbol_names, f.headings
         from fts f join nodes n on n.id = f.node_id join sources s on s.id = n.source_id
         where s.kind = 'blob' and s.path in (select value from json_each(?))`,
        [JSON.stringify(anchors)],
      ],
      ['select count(*) as n from lexical_files'],
    ];
    if (!ibmRows) {
      queries.push([
        `select prose_term as proseTerm, code_term as codeTerm, p
         from translation_model where prose_term in (select value from json_each(?))`,
        [JSON.stringify(queryTerms)],
      ]);
    }
    const { results, error } = await readSqliteBatch(root, queries, { legacySql: null });
    if (!error && Array.isArray(results)) {
      anchorRows = results[0] ?? [];
      N = Math.max(N, results[1]?.[0]?.n ?? 0);
      if (!ibmRows && results[2]) ibmRows = results[2];
    }
  } else if (Array.isArray(allFtsRows)) {
    const anchorSet = new Set(anchors);
    const byPath = new Map();
    termDf = new Map();
    N = Math.max(N, allFtsRows.length);
    for (const r of allFtsRows) {
      const p = r.ref ?? r.path;
      if (anchorSet.has(p) && !byPath.has(p)) byPath.set(p, r);
      const seen = new Set(String(`${r.path_tokens ?? ''} ${r.symbol_names ?? ''} ${r.headings ?? ''}`).split(/\s+/));
      for (const tok of seen) {
        if (tok) termDf.set(tok, (termDf.get(tok) ?? 0) + 1);
      }
    }
    anchorRows = [...byPath.values()];
  }

  const supportMap = extractCandidateTermsFromRows(anchorRows, querySet, { termDf, N });
  if (!supportMap.size) {
    return { hits: [], ccaeAnchors: anchors, ccaeTerms: [], cLex: round6(cLex), weight: wCcae, mode };
  }

  if (native && root && !termDf) {
    const candTerms = [...supportMap.keys()].sort(cmp).slice(0, 64);
    const { results, error } = await readSqliteBatch(root, [
      ['select term, df from term_stats where term in (select value from json_each(?))', [JSON.stringify(candTerms)]],
    ], { legacySql: null });
    if (!error && Array.isArray(results?.[0])) {
      termDf = new Map(results[0].map((r) => [r.term, r.df]));
    }
  }

  let candidateRows = allFtsRows;
  if (!Array.isArray(candidateRows) && native && root) {
    const prePrep = extractCandidateTermsFromRows(anchorRows, querySet, { termDf, N });
    if (!prePrep.size) {
      return { hits: [], ccaeAnchors: anchors, ccaeTerms: [], cLex: round6(cLex), weight: wCcae, mode };
    }
    const maxIbmByCode = new Map();
    for (const row of ibmRows ?? []) {
      if (row?.codeTerm && row.p > 0 && row.p > (maxIbmByCode.get(row.codeTerm) ?? 0)) {
        maxIbmByCode.set(row.codeTerm, row.p);
      }
    }
    const docN = Math.max(N, 2);
    const minSupport = anchors.length >= 2 ? 2 : 1;
    const topTerms = [...prePrep.entries()]
      .filter(([term, sup]) => sup >= minSupport && !(N >= 16 && (termDf?.get(term) ?? 1) > Math.floor(0.15 * N)))
      .map(([term, sup]) => {
        const df = termDf?.get(term) ?? 1;
        const idf = Math.log(1 + (docN - df + 0.5) / (df + 0.5));
        return { term, score: round6(sup * idf * (1 + (maxIbmByCode.get(term) ?? 0))) };
      })
      .sort((a, b) => b.score - a.score || cmp(a.term, b.term))
      .slice(0, MAX_CCAE_TERMS);
    if (!topTerms.length) {
      return { hits: [], ccaeAnchors: anchors, ccaeTerms: [], cLex: round6(cLex), weight: wCcae, mode };
    }
    const ftsMatch = topTerms.map((t) => `"${t.term.replaceAll('"', '""')}"`).join(' OR ');
    const { results, error } = await readSqliteBatch(root, [[
      `select s.path as ref, f.path_tokens, f.symbol_names, f.qual_names, f.signatures, f.headings, f.body, f.invocations, f.string_literals
       from fts f join nodes n on n.id = f.node_id join sources s on s.id = n.source_id
       where fts match ? and s.kind = 'blob' limit 120`,
      [ftsMatch],
    ]], { legacySql: null });
    candidateRows = (!error && Array.isArray(results?.[0])) ? results[0] : [];
  }

  return finalizeCcaeExpansion({
    querySet,
    anchors,
    mode,
    cLex,
    wCcae,
    anchorRows,
    termDf,
    N,
    ibmRows,
    candidateRows: candidateRows ?? [],
    stats,
    allowPath,
  });
}
