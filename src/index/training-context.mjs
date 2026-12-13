import { isTestPath } from '../testing/paths.mjs';
import { foldIdentifierText } from '../text/identifiers.mjs';
import { cmp } from '../util/sort.mjs';
import {
  BM25F_B, BM25F_FIELDS, BM25F_WEIGHTS, bestFieldHits, fieldProximity,
  fieldQueryTokenRoles, queryPairs,
} from './bm25f.mjs';
import { fuseEntitySignals, queryEntities, resolveAnchors } from './entities.mjs';
import { computeHitsScores } from './hits.mjs';
import { collectFileTerms, sparseTfIdfCosine, topFileSignature } from './lexical.mjs';
import { prepareMapStructure } from './map-v2.mjs';

const byScore = (a, b) => b.score - a.score || cmp(a.path, b.path);
export const entityKey = (v) => foldIdentifierText(v).toLowerCase();

const FIELD_INDEX = new Map(BM25F_FIELDS.map((f, i) => [f, i]));
export const ALL_FIELD_INDICES = BM25F_FIELDS.map((_, i) => i);
export const V3_FIELD_INDICES = BM25F_FIELDS
  .map((f, i) => (f !== 'history_terms' && f !== 'anchor_terms' ? i : -1))
  .filter((i) => i >= 0);
const V4_META_INDICES = BM25F_FIELDS
  .map((f, i) => (f !== 'body' && f !== 'invocations' && f !== 'string_literals' ? i : -1))
  .filter((i) => i >= 0);
const BODY_INDICES = [FIELD_INDEX.get('body')];
const HISTORY_FIELD = FIELD_INDEX.get('history_terms');

export function computeCentrality(files, edges) {
  const inbound = new Map();
  const outgoing = new Map();
  const add = (m, k, v) => {
    let s = m.get(k);
    if (!s) { s = new Set(); m.set(k, s); }
    s.add(v);
  };
  for (const { src, dst, kind } of edges ?? []) {
    if (kind !== 'import' || src === dst || !files.has(src) || !files.has(dst)) continue;
    add(inbound, dst, src);
    add(outgoing, src, dst);
  }
  return [...files].map((path) => {
    const sources = inbound.get(path) ?? new Set();
    const targets = outgoing.get(path) ?? new Set();
    let score = 0;
    for (const src of [...sources].sort(cmp)) score += 1 / outgoing.get(src).size;
    for (const dst of [...targets].sort(cmp)) score += 0.35 / inbound.get(dst).size;
    return { path, score: score / Math.log2(2 + sources.size + targets.size) };
  }).sort(byScore);
}

function buildConceptualIndex(fileTerms) {
  const frequencies = new Map();
  for (const terms of fileTerms.values()) {
    for (const term of terms.keys()) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  }
  const stats = {
    documents: fileTerms.size,
    terms: new Map([...frequencies].map(([term, df]) => [term, { df }])),
  };
  const signatures = new Map();
  const termToPaths = new Map();
  for (const [path, counts] of fileTerms) {
    const sig = topFileSignature(counts, stats);
    signatures.set(path, sig);
    for (const term of counts.keys()) {
      let arr = termToPaths.get(term);
      if (!arr) { arr = []; termToPaths.set(term, arr); }
      arr.push(path);
    }
  }
  return { signatures, termToPaths, partnerCache: new Map(), fileTerms, df: frequencies };
}

export function fastConceptualPartners(conceptIdx, sources, allowedSet) {
  const partners = [];
  for (const source of [...sources].sort(cmp)) {
    let cached = conceptIdx.partnerCache.get(source);
    if (!cached) {
      const anchor = conceptIdx.signatures.get(source) ?? [];
      if (!anchor.length) {
        cached = [];
      } else {
        const candPaths = new Set();
        for (const { term } of anchor) {
          for (const p of conceptIdx.termToPaths.get(term) ?? []) {
            if (p !== source) candPaths.add(p);
          }
        }
        cached = [];
        for (const path of candPaths) {
          const sig = conceptIdx.signatures.get(path);
          if (!sig?.length) continue;
          const score = sparseTfIdfCosine(anchor, sig);
          if (score > 0) cached.push({ path, source, score });
        }
      }
      conceptIdx.partnerCache.set(source, cached);
    }
    for (let i = 0; i < cached.length; i += 1) {
      const row = cached[i];
      if (!sources.has(row.path) && allowedSet.has(row.path)) partners.push(row);
    }
  }
  return partners;
}

/** Build a fast, zero-leakage serve-parity static index for `buildTrainingSet`. */
export function buildStaticTrainingContext({
  root = null,
  ftsRows = [],
  files = [],
  symbols = [],
  edges = [],
  symbolEdges = null,
  hitsMap = null,
} = {}) {
  const paths = new Set();
  const fileMeta = new Map();
  const decisions = new Map();
  const fileList = [];
  for (const f of files ?? []) {
    if (!f?.path) continue;
    paths.add(f.path);
    fileList.push(f);
    fileMeta.set(f.path, {
      depth: f.path.split('/').length,
      bytes: Number(f.bytes ?? 0),
      lines: Number(f.lines ?? 0),
    });
    if (f.decision) {
      try {
        const d = typeof f.decision === 'string' ? JSON.parse(f.decision) : f.decision;
        if (d?.key) decisions.set(f.path, d);
      } catch { /* ignore malformed cached decision */ }
    }
  }

  // Strip non-causal HEAD `history_terms` so historical training/holdout commits
  // never see their own (or future) commit message tokens leaked into BM25F/entities.
  const normalizedRows = (ftsRows ?? [])
    .filter((r) => (r?.ref ?? r?.path))
    .map((r) => (r.history_terms ? { ...r, history_terms: '' } : r));
  const numRows = normalizedRows.length;
  const N = Math.max(1, numRows);
  const rowPaths = new Array(numRows);
  const rowKinds = new Array(numRows);
  const rowFieldLens = Array.from({ length: numRows }, () => new Float64Array(BM25F_FIELDS.length));
  const fieldTotals = new Float64Array(BM25F_FIELDS.length);
  const fieldIndex = new Map();
  const termDf = new Map();
  const termCf = new Map();
  const termRowIds = new Map();
  const docTokensByPath = new Map();
  const ftsRowByPath = new Map();
  const firstRowByPath = new Map();
  const pathStemVocab = new Set();
  const dirCountsByTerm = new Map();

  for (let r = 0; r < numRows; r += 1) {
    const row = normalizedRows[r];
    const path = row.ref ?? row.path;
    paths.add(path);
    rowPaths[r] = path;
    rowKinds[r] = row.kind ?? 'code';
    if (!ftsRowByPath.has(path)) {
      ftsRowByPath.set(path, row);
      firstRowByPath.set(path, r);
    }

    let tokSet = docTokensByPath.get(path);
    if (!tokSet) { tokSet = new Set(); docTokensByPath.set(path, tokSet); }
    const rowTerms = new Set();

    for (let fi = 0; fi < BM25F_FIELDS.length; fi += 1) {
      const raw = row[BM25F_FIELDS[fi]];
      if (!raw) continue;
      let len = 0;
      const counts = new Map();
      for (const w of String(raw).split(' ')) {
        if (!w) continue;
        len += 1;
        counts.set(w, (counts.get(w) ?? 0) + 1);
        tokSet.add(w);
        rowTerms.add(w);
        termCf.set(w, (termCf.get(w) ?? 0) + 1);
      }
      rowFieldLens[r][fi] = len;
      fieldTotals[fi] += len;
      for (const [term, tf] of counts) {
        let byField = fieldIndex.get(term);
        if (!byField) {
          byField = Array.from({ length: BM25F_FIELDS.length }, () => []);
          fieldIndex.set(term, byField);
        }
        byField[fi].push({ r, tf });
      }
    }
    for (const term of rowTerms) {
      termDf.set(term, (termDf.get(term) ?? 0) + 1);
      let rArr = termRowIds.get(term);
      if (!rArr) { rArr = []; termRowIds.set(term, rArr); }
      rArr.push(r);
    }
    for (const pt of String(row.path_tokens ?? '').split(/\s+/)) {
      if (pt) pathStemVocab.add(pt);
    }
    const slash = path.indexOf('/');
    const topDir = slash > 0 ? path.slice(0, slash) : '.';
    const seenInDir = new Set();
    for (const tok of `${row.path_tokens ?? ''} ${row.symbol_names ?? ''} ${row.body ?? ''}`.split(/\s+/)) {
      if (!tok || seenInDir.has(tok)) continue;
      seenInDir.add(tok);
      let counts = dirCountsByTerm.get(tok);
      if (!counts) { counts = new Map(); dirCountsByTerm.set(tok, counts); }
      counts.set(topDir, (counts.get(topDir) ?? 0) + 1);
    }
  }

  const avgdl = BM25F_FIELDS.map((_, fi) => (fieldTotals[fi] / numRows) || 1);
  const avgdlObj = Object.fromEntries(BM25F_FIELDS.map((f, fi) => [f, avgdl[fi]]));
  const bVals = BM25F_FIELDS.map((f) => BM25F_B[f] ?? 0.75);
  const stats = { N: numRows, avgdl: avgdlObj };

  const transDocsByPath = new Map();
  let totalTransTokens = 0;
  const transCf = new Map();
  for (const row of normalizedRows) {
    const path = row.ref ?? row.path;
    let entry = transDocsByPath.get(path);
    if (!entry) {
      entry = { path, tf: new Map(), dl: 0 };
      transDocsByPath.set(path, entry);
    }
    for (let fi = 0; fi < 8; fi += 1) {
      const text = row[BM25F_FIELDS[fi]];
      if (!text) continue;
      for (const tok of String(text).split(' ')) {
        if (!tok) continue;
        entry.tf.set(tok, (entry.tf.get(tok) ?? 0) + 1);
        entry.dl += 1;
        totalTransTokens += 1;
        transCf.set(tok, (transCf.get(tok) ?? 0) + 1);
      }
    }
  }
  const transDocs = [...transDocsByPath.values()];
  const transDocsByTerm = new Map();
  let maxTransDl = 1;
  for (let i = 0; i < transDocs.length; i += 1) {
    const doc = transDocs[i];
    if (doc.dl > maxTransDl) maxTransDl = doc.dl;
    for (const tok of doc.tf.keys()) {
      let arr = transDocsByTerm.get(tok);
      if (!arr) { arr = []; transDocsByTerm.set(tok, arr); }
      arr.push(doc);
    }
  }
  const fullTransStats = {
    totalTokens: Math.max(1, totalTransTokens),
    vocabSize: Math.max(1, transCf.size),
    cf: transCf,
    maxDl: maxTransDl,
  };

  const pathSuffixMap = new Map();
  const baseKeyMap = new Map();
  for (const path of paths) {
    const slash = path.lastIndexOf('/');
    const base = slash < 0 ? path : path.slice(slash + 1);
    const bKey = entityKey(base);
    let bList = baseKeyMap.get(bKey);
    if (!bList) { bList = []; baseKeyMap.set(bKey, bList); }
    bList.push(path);
    const parts = entityKey(path).split('/');
    for (let i = 0; i < parts.length; i += 1) {
      const suf = parts.slice(i).join('/');
      let sList = pathSuffixMap.get(suf);
      if (!sList) { sList = []; pathSuffixMap.set(suf, sList); }
      sList.push(path);
    }
  }
  const symbolDirMap = new Map();
  const identVocab = new Set();
  for (const sym of symbols ?? []) {
    if (!sym?.name || !sym?.path) continue;
    const exported = sym.exported === 1 || sym.exported === true;
    const k = entityKey(sym.name);
    identVocab.add(k);
    let list = symbolDirMap.get(k);
    if (!list) { list = []; symbolDirMap.set(k, list); }
    list.push({ path: sym.path, name: sym.name, qualified: false, exported });
    const qual = sym.qualname ?? sym.qualifiedName;
    if (qual && qual !== sym.name) {
      const qk = entityKey(qual).replaceAll('::', '.');
      let qList = symbolDirMap.get(qk);
      if (!qList) { qList = []; symbolDirMap.set(qk, qList); }
      qList.push({ path: sym.path, name: qual, qualified: true, exported });
    }
  }

  const effectiveFiles = fileList.length ? fileList : [...paths].map((path) => ({ path }));
  const effectiveHitsMap = hitsMap && hitsMap.size
    ? hitsMap
    : (effectiveFiles.length ? computeHitsScores(effectiveFiles, edges ?? [], { root }) : new Map());
  const effectiveSymbolEdges = Array.isArray(symbolEdges) && symbolEdges.length ? symbolEdges : (edges ?? []);
  const mapStructure = prepareMapStructure({
    files: effectiveFiles,
    symbols: symbols ?? [],
    edges: edges ?? [],
    symbolGraph: { edges: effectiveSymbolEdges },
  });
  const cochangeEdges = (edges ?? []).filter((e) => e?.kind === 'cochange');
  const conceptIdx = buildConceptualIndex(collectFileTerms(normalizedRows));
  const symbolPathSet = new Map();
  for (const sym of symbols ?? []) {
    if (!sym?.path || !sym?.name) continue;
    let set = symbolPathSet.get(sym.path);
    if (!set) { set = new Set(); symbolPathSet.set(sym.path, set); }
    set.add(entityKey(sym.name));
  }

  const termRowsOf = (term, overlay) => {
    const base = termRowIds.get(term);
    const extra = overlay?.rowIdsDelta.get(term);
    if (!extra) return base;
    return base ? [...base, ...extra] : extra;
  };

  // `overlay` is one checkpoint's `history_terms`, which the rows were stripped of: the field's
  // postings, lengths and average length, and the document and collection frequencies it adds.
  function scoreFieldSubset(tokenRoles, activeIndices, {
    allowedSet = null, termWeights = null, limit = 200, overlay = null,
  } = {}) {
    if (!tokenRoles.length || !numRows) return [];
    const T = tokenRoles.length;
    const k1 = 1.2;
    const docScores = new Map();

    for (let ti = 0; ti < T; ti += 1) {
      const { token, role } = tokenRoles[ti];
      const byField = fieldIndex.get(token);
      const histPostings = overlay?.postings.get(token);
      if (!byField && !histPostings) continue;
      const mult = termWeights
        ? (termWeights.pruned?.has(token) ? 0 : (termWeights.get(token) ?? 1))
        : 1;
      if (!(mult > 0)) continue;
      const df = (termDf.get(token) ?? 0) + (overlay?.dfDelta.get(token) ?? 0);
      const idf = Math.log(1 + (numRows - df + 0.5) / (df + 0.5));
      if (!(idf > 0)) continue;
      const roleMult = role === 'exact' ? 1.4 : 1.0;

      const rowTfNorm = new Map();
      for (const fi of activeIndices) {
        const onHistory = overlay !== null && fi === HISTORY_FIELD;
        const postings = onHistory ? histPostings : byField?.[fi];
        if (!postings?.length) continue;
        const w = BM25F_WEIGHTS[fi];
        const b = bVals[fi];
        const avg = onHistory ? overlay.avgdl : avgdl[fi];
        for (let pi = 0; pi < postings.length; pi += 1) {
          const { r, tf } = postings[pi];
          if (allowedSet && !allowedSet.has(rowPaths[r])) continue;
          const len = onHistory ? overlay.rowLens.get(r) : rowFieldLens[r][fi];
          const denom = (1 - b) + b * (len / avg);
          rowTfNorm.set(r, (rowTfNorm.get(r) ?? 0) + w * roleMult * (tf / denom));
        }
      }
      for (const [r, tfNorm] of rowTfNorm) {
        const ts = mult * idf * ((tfNorm * (k1 + 1)) / (tfNorm + k1));
        docScores.set(r, (docScores.get(r) ?? 0) + ts);
      }
    }

    const hits = [];
    for (const [r, score] of docScores) {
      if (score > 0) hits.push({ kind: rowKinds[r], path: rowPaths[r], score });
    }
    return bestFieldHits(hits, limit);
  }

  const proximityCache = new Map();
  function resolveEntities(query, allowedSet, overlay = null) {
    const pairs = queryPairs(query);
    const terms = queryEntities(query);
    const tokenRoles = fieldQueryTokenRoles(query);
    const dirPaths = new Map();
    const dirNames = new Map();
    for (const { raw } of terms) {
      const k = entityKey(raw);
      const pList = pathSuffixMap.get(k);
      if (pList) {
        const kept = pList.filter((p) => allowedSet.has(p));
        if (kept.length) dirPaths.set(k, kept);
      }
      const sk = k.replaceAll('::', '.');
      const sList = symbolDirMap.get(sk);
      if (sList) {
        const kept = sList.filter((s) => allowedSet.has(s.path));
        if (kept.length) dirNames.set(sk, kept);
      }
    }
    const anchors = resolveAnchors(query, { paths: dirPaths, names: dirNames }, '', terms);
    const metadata = scoreFieldSubset(tokenRoles, V4_META_INDICES, { allowedSet, limit: 200, overlay });
    const body = scoreFieldSubset(tokenRoles, BODY_INDICES, { allowedSet, limit: 200, overlay });

    let proximityHits = new Map();
    if (pairs.length) {
      const pairRows = new Set();
      for (const [left, right] of pairs) {
        const lRows = termRowsOf(left, overlay);
        const rRows = termRowsOf(right, overlay);
        if (!lRows?.length || !rRows?.length) continue;
        const rSet = new Set(rRows);
        for (const r of lRows) {
          if (rSet.has(r) && allowedSet.has(rowPaths[r])) pairRows.add(r);
        }
      }
      if (pairRows.size) {
        proximityHits = fieldProximity(
          [...pairRows].map((r) => (overlay ? overlay.rowWithHistory(r) : normalizedRows[r])),
          pairs,
          { fields: BM25F_FIELDS, cache: overlay ? overlay.proximityCache : proximityCache },
        );
      }
    }
    return {
      anchors,
      candidates: fuseEntitySignals(anchors, metadata, body, proximityHits, pairs),
    };
  }

  const baseRowTokens = new Map();
  const rowTokensOf = (r) => {
    let set = baseRowTokens.get(r);
    if (!set) {
      set = new Set();
      for (const field of BM25F_FIELDS) {
        if (field === 'history_terms') continue;
        for (const w of String(normalizedRows[r][field] ?? '').split(' ')) if (w) set.add(w);
      }
      baseRowTokens.set(r, set);
    }
    return set;
  };

  /**
   * The statistics a `history_terms` column adds to the rows built without it, so a view ranks
   * as an index built at that checkpoint would. Serving writes the column on a file's first row.
   */
  function historyOverlay(historyByPath) {
    const postings = new Map();
    const rowLens = new Map();
    const textByRow = new Map();
    const dfDelta = new Map();
    const cfDelta = new Map();
    const rowIdsDelta = new Map();
    const tokensByPath = new Map();
    const rowObjects = new Map();
    let total = 0;
    for (const [path, text] of historyByPath ?? []) {
      const r = firstRowByPath.get(path);
      if (r === undefined || !text) continue;
      const counts = new Map();
      for (const w of text.split(' ')) if (w) counts.set(w, (counts.get(w) ?? 0) + 1);
      if (!counts.size) continue;
      const base = rowTokensOf(r);
      let len = 0;
      for (const [term, tf] of counts) {
        len += tf;
        let list = postings.get(term);
        if (!list) { list = []; postings.set(term, list); }
        list.push({ r, tf });
        cfDelta.set(term, (cfDelta.get(term) ?? 0) + tf);
        if (!base.has(term)) {
          dfDelta.set(term, (dfDelta.get(term) ?? 0) + 1);
          let rows = rowIdsDelta.get(term);
          if (!rows) { rows = []; rowIdsDelta.set(term, rows); }
          rows.push(r);
        }
      }
      rowLens.set(r, len);
      textByRow.set(r, text);
      tokensByPath.set(path, new Set(counts.keys()));
      total += len;
    }
    return {
      postings, rowLens, dfDelta, cfDelta, rowIdsDelta, tokensByPath,
      avgdl: (total / numRows) || 1,
      proximityCache: new Map(),
      rowWithHistory(r) {
        const text = textByRow.get(r);
        if (text === undefined) return normalizedRows[r];
        let row = rowObjects.get(r);
        if (!row) { row = { ...normalizedRows[r], history_terms: text }; rowObjects.set(r, row); }
        return row;
      },
    };
  }

  const testPaths = new Set();
  for (const p of paths) {
    if (isTestPath(p, root)) testPaths.add(p);
  }

  return {
    root,
    paths,
    testPaths,
    fileList: effectiveFiles,
    symbols: symbols ?? [],
    edges: edges ?? [],
    cochangeEdges,
    fileMeta,
    decisions,
    normalizedRows,
    ftsRowByPath,
    termDf,
    termCf,
    pathStemVocab,
    dirCountsByTerm,
    docCount: N,
    stats,
    avgdlObj,
    docTokensByPath,
    identVocab,
    symbolPathSet,
    hitsMap: effectiveHitsMap,
    mapStructure,
    conceptIdx,
    transDocs,
    transDocsByTerm,
    fullTransStats,
    scoreFieldSubset,
    resolveEntities,
    historyOverlay,
    ALL_FIELD_INDICES,
  };
}
