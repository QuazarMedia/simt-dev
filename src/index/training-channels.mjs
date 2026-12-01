import { classifyTask, inferRetrievalIntent, isMetaDocPath, kindPriorFor } from '../brief/kind.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { foldIdentifierText } from '../text/identifiers.mjs';
import { cmp } from '../util/sort.mjs';
import {
  BM25F_B, BM25F_FIELDS, BM25F_WEIGHTS, bestFieldHits, fieldProximity,
  fieldQueryTokenRoles, fieldQueryTerms, queryPairs, scoreFieldRows,
} from './bm25f.mjs';
import { computeTop1Margin, runCcaeExpansionSync } from './ccae.mjs';
import { buildCodeLsa, prepareCodeLsaBase, queryCodeLsa } from './code-lsa.mjs';
import { buildCommitFtsRows, isUntangledCommit, scoreCommitRows } from './commit-ir.mjs';
import { buildCommitCsr, buildCommitGraphRows, runCommitWalk } from './commit-walk.mjs';
import { fuseEntitySignals, queryEntities, resolveAnchors } from './entities.mjs';
import { lexicalNqc, selectiveExpansionWeights } from './explain.mjs';
import { computeHitsScores } from './hits.mjs';
import { buildHyperGraph } from './hyper-csr.mjs';
import { applyHyperMultiFileDamp, runHyperCodeWalk } from './hyper-walk.mjs';
import { collectFileTerms, sparseTfIdfCosine, topFileSignature } from './lexical.mjs';
import { rankByFileGraph } from './map.mjs';
import {
  couplingHits, prepareMapStructure, stemBoosts, structuralHits, subsystemCohesionDirs,
} from './map-v2.mjs';
import { fusePhaseChannels } from './phase-fusion.mjs';
import { feedbackSources, interpolate, scoreTerms } from './prf.mjs';
import { fuseQppChannels } from './qpp.mjs';
import { computeQueryTermWeights } from './query-terms.mjs';
import { rerankWithSdm } from './sdm.mjs';
import {
  TRANSLATION_SELF_P,
  buildTranslationObservations,
  fitTranslationModel, scoreTranslationModel,
} from './translation.mjs';

const STAGE1_CAPS = Object.freeze({
  bm25f: 200,
  ccae: 80,
  commit_ir: 80,
  commit_walk: 80,
  translation: 80,
  code_lsa: 80,
  stem: 80,
  resolver: 80,
  pagerank: 80,
  directional: 80,
  coupling: 80,
});

const round6 = (v) => Math.round(v * 1e6) / 1e6;
const byScore = (a, b) => b.score - a.score || cmp(a.path, b.path);
const entityKey = (v) => foldIdentifierText(v).toLowerCase();

const FIELD_INDEX = new Map(BM25F_FIELDS.map((f, i) => [f, i]));
const ALL_FIELD_INDICES = BM25F_FIELDS.map((_, i) => i);
const V3_FIELD_INDICES = BM25F_FIELDS
  .map((f, i) => (f !== 'history_terms' && f !== 'anchor_terms' ? i : -1))
  .filter((i) => i >= 0);
const V4_META_INDICES = BM25F_FIELDS
  .map((f, i) => (f !== 'body' && f !== 'invocations' && f !== 'string_literals' ? i : -1))
  .filter((i) => i >= 0);
const BODY_INDICES = [FIELD_INDEX.get('body')];

function computeCentrality(files, edges) {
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

function buildConceptualIndex(ftsRows) {
  const fileTerms = collectFileTerms(ftsRows);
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
  return { signatures, termToPaths, partnerCache: new Map() };
}

function fastConceptualPartners(conceptIdx, sources, allowedSet) {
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

  const normalizedRows = (ftsRows ?? []).filter((r) => (r?.ref ?? r?.path));
  const numRows = normalizedRows.length;
  const N = Math.max(1, numRows);
  const rowPaths = new Array(numRows);
  const rowKinds = new Array(numRows);
  const rowFieldLens = Array.from({ length: numRows }, () => new Float64Array(BM25F_FIELDS.length));
  const fieldTotals = new Float64Array(BM25F_FIELDS.length);
  const fieldIndex = new Map(); // term -> Array(10)<Array<{ r, tf }>>
  const termDf = new Map();
  const termCf = new Map();
  const termRowIds = new Map();
  const docTokensByPath = new Map();
  const ftsRowByPath = new Map();
  const pathStemVocab = new Set();
  const dirCountsByTerm = new Map();

  for (let r = 0; r < numRows; r += 1) {
    const row = normalizedRows[r];
    const path = row.ref ?? row.path;
    paths.add(path);
    rowPaths[r] = path;
    rowKinds[r] = row.kind ?? 'code';
    if (!ftsRowByPath.has(path)) ftsRowByPath.set(path, row);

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

  // Translation LM document bags (precomputed once over ftsRows)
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

  // Entity directory maps (for O(1) filtered lookup per query & allowedSet)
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
  const conceptIdx = buildConceptualIndex(normalizedRows);
  const symbolPathSet = new Map();
  for (const sym of symbols ?? []) {
    if (!sym?.path || !sym?.name) continue;
    let set = symbolPathSet.get(sym.path);
    if (!set) { set = new Set(); symbolPathSet.set(sym.path, set); }
    set.add(entityKey(sym.name));
  }

  function scoreFieldSubset(tokenRoles, activeIndices, { allowedSet = null, termWeights = null, limit = 200 } = {}) {
    if (!tokenRoles.length || !numRows) return [];
    const T = tokenRoles.length;
    const k1 = 1.2;
    const docScores = new Map(); // rowId -> score

    for (let ti = 0; ti < T; ti += 1) {
      const { token, role } = tokenRoles[ti];
      const byField = fieldIndex.get(token);
      if (!byField) continue;
      const mult = termWeights
        ? (termWeights.pruned?.has(token) ? 0 : (termWeights.get(token) ?? 1))
        : 1;
      if (!(mult > 0)) continue;
      const df = termDf.get(token) ?? 0;
      const idf = Math.log(1 + (numRows - df + 0.5) / (df + 0.5));
      if (!(idf > 0)) continue;
      const roleMult = role === 'exact' ? 1.4 : 1.0;

      const rowTfNorm = new Map();
      for (const fi of activeIndices) {
        const postings = byField[fi];
        if (!postings?.length) continue;
        const w = BM25F_WEIGHTS[fi];
        const b = bVals[fi];
        const avg = avgdl[fi];
        for (let pi = 0; pi < postings.length; pi += 1) {
          const { r, tf } = postings[pi];
          if (allowedSet && !allowedSet.has(rowPaths[r])) continue;
          const denom = (1 - b) + b * (rowFieldLens[r][fi] / avg);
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
  function resolveEntities(query, allowedSet) {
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
    const metadata = scoreFieldSubset(tokenRoles, V4_META_INDICES, { allowedSet, limit: 200 });
    const body = scoreFieldSubset(tokenRoles, BODY_INDICES, { allowedSet, limit: 200 });

    let proximityHits = new Map();
    if (pairs.length) {
      const pairRows = new Set();
      for (const [left, right] of pairs) {
        const lRows = termRowIds.get(left);
        const rRows = termRowIds.get(right);
        if (!lRows?.length || !rRows?.length) continue;
        const rSet = new Set(rRows);
        for (const r of lRows) {
          if (rSet.has(r) && allowedSet.has(rowPaths[r])) pairRows.add(r);
        }
      }
      if (pairRows.size) {
        proximityHits = fieldProximity([...pairRows].map((r) => normalizedRows[r]), pairs, { fields: BM25F_FIELDS, cache: proximityCache });
      }
    }
    return {
      anchors,
      candidates: fuseEntitySignals(anchors, metadata, body, proximityHits, pairs),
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
    ALL_FIELD_INDICES,
  };
}

function buildCausalCommitHelper(commitRecords, root) {
  const allCommitRows = buildCommitFtsRows(commitRecords, { root });
  const termsMap = new Map();
  const subjMap = new Map();
  for (let age = 0; age < (commitRecords?.length ?? 0); age += 1) {
    const rec = commitRecords[age];
    const unique = [...new Set(rec?.paths ?? [])].sort(cmp);
    if (!isUntangledCommit(unique, root)) continue;
    const subjToks = fieldQueryTerms(rec?.subject ?? '');
    termsMap.set(age, new Set(subjToks));
    subjMap.set(age, unique);
  }
  return { allCommitRows, termsMap, subjMap };
}

function scoreCommitIrCausal(commitHelper, minAge, query, { allowPath, limit, termWeights }) {
  const olderRows = [];
  for (const r of commitHelper.allCommitRows) {
    if (r.age >= minAge) {
      olderRows.push({ ...r, age: r.age - minAge });
    }
  }
  if (!olderRows.length) return { hits: [], seeds: [] };
  const activeTerms = termWeights?.pruned?.size
    ? fieldQueryTerms(query).filter((t) => !termWeights.pruned.has(t))
    : fieldQueryTerms(query);
  if (!activeTerms.length) return { hits: [], seeds: [] };

  const activeSet = new Set(activeTerms);
  const matched = [];
  const dfMap = new Map();
  let subjSum = 0;
  let bodySum = 0;
  for (const r of olderRows) {
    const sWords = r.subject ? r.subject.split(' ').filter(Boolean) : [];
    const bWords = r.body ? r.body.split(' ').filter(Boolean) : [];
    const rowTerms = new Set();
    for (const w of sWords) if (activeSet.has(w)) rowTerms.add(w);
    for (const w of bWords) if (activeSet.has(w)) rowTerms.add(w);
    if (!rowTerms.size) continue;
    for (const w of rowTerms) dfMap.set(w, (dfMap.get(w) ?? 0) + 1);
    subjSum += sWords.length;
    bodySum += bWords.length;
    matched.push(r);
  }
  if (!matched.length) return { hits: [], seeds: [] };
  const stats = {
    N: olderRows.length,
    avgdl: {
      subject: subjSum / matched.length || 8,
      body: bodySum / matched.length || 24,
    },
    df: activeTerms.map((t) => dfMap.get(t) ?? 0),
  };
  const hits = scoreCommitRows(matched, query, { allowPath, limit, termWeights, stats });
  const scores = scoreFieldRows(matched, activeTerms, {
    columns: ['subject', 'body'],
    weights: [2.0, 1.0],
    bParams: { subject: 0.40, body: 0.65 },
    stats,
    termWeights,
  });
  const seeds = matched
    .map((r, i) => ({
      sha: r.sha,
      score: scores[i] ?? 0,
      files: JSON.parse(r.filesJson),
    }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || cmp(a.sha, b.sha))
    .slice(0, 20);
  return { hits, seeds };
}

function computeCausalHistoryMeta(commitRecords, commitHelper, minAge, query, allowedSet, staticCtx, topCommitPaths = []) {
  const qSet = new Set(fieldQueryTerms(query));
  const fileHistMatched = new Map();
  const fileHistCount = new Map();
  const fileCommitCounts = new Map();
  const fileLatestAge = new Map();
  const seedSet = new Set(topCommitPaths.slice(0, 3));
  const cochangeCounts = new Map();
  for (let age = minAge; age < commitRecords.length; age += 1) {
    const rawUnique = commitHelper.subjMap.get(age);
    if (!rawUnique) continue;
    const unique = [];
    for (let i = 0; i < rawUnique.length; i += 1) {
      if (allowedSet.has(rawUnique[i])) unique.push(rawUnique[i]);
    }
    if (!unique.length) continue;
    const subjToks = commitHelper.termsMap.get(age);
    let subjHits = null;
    if (qSet.size && subjToks?.size) {
      for (const t of qSet) {
        if (subjToks.has(t)) {
          if (!subjHits) subjHits = [];
          subjHits.push(t);
        }
      }
    }
    const relAge = age - minAge;
    let hasSeed = false;
    for (const p of unique) {
      if (seedSet.has(p)) hasSeed = true;
      fileCommitCounts.set(p, (fileCommitCounts.get(p) ?? 0) + 1);
      if (!fileLatestAge.has(p)) fileLatestAge.set(p, relAge);
      const cnt = fileHistCount.get(p) ?? 0;
      if (cnt < 20) {
        fileHistCount.set(p, cnt + 1);
        if (subjHits) {
          let set = fileHistMatched.get(p);
          if (!set) { set = new Set(); fileHistMatched.set(p, set); }
          for (const t of subjHits) set.add(t);
        }
      }
    }
    if (hasSeed && unique.length >= 2) {
      for (let a = 0; a < unique.length; a += 1) {
        const pa = unique[a];
        const aSeed = seedSet.has(pa);
        for (let b = a + 1; b < unique.length; b += 1) {
          const pb = unique[b];
          if (aSeed) cochangeCounts.set(`${pa}\0${pb}`, (cochangeCounts.get(`${pa}\0${pb}`) ?? 0) + 1);
          if (seedSet.has(pb)) cochangeCounts.set(`${pb}\0${pa}`, (cochangeCounts.get(`${pb}\0${pa}`) ?? 0) + 1);
        }
      }
    }
  }
  const historyScores = new Map();
  for (const [p, toks] of fileHistMatched) {
    let score = 0;
    for (const t of toks) {
      const df = staticCtx.termDf.get(t) ?? 0;
      const idf = Math.log(1 + (staticCtx.docCount - df + 0.5) / (df + 0.5));
      if (idf > 0) score += idf;
    }
    if (score > 0) historyScores.set(p, round6(score));
  }
  const grammarConf = new Map();
  for (const seedPath of seedSet) {
    const fSrc = fileCommitCounts.get(seedPath) ?? 0;
    if (fSrc < 3) continue;
    const prefix = `${seedPath}\0`;
    for (const [key, sup] of cochangeCounts) {
      if (!key.startsWith(prefix) || sup < 3) continue;
      const conf = sup / fSrc;
      if (conf >= 0.4) {
        const dst = key.slice(prefix.length);
        grammarConf.set(dst, Math.max(grammarConf.get(dst) ?? 0, round6(conf)));
      }
    }
  }
  return { historyScores, fileCommitCounts, fileLatestAge, grammarConf };
}

/**
 * Create a cached causal evaluator that produces exact `rankMapV2` channel scores,
 * `S_base` (`fuseQppChannels` for `v4`, `PhaseGraph` for `v5`), and candidate metadata
 * strictly from `commitRecords.slice(commit.historyIndex + 1)`.
 */
export function createCausalServeEvaluator(staticCtx, commitRecords, baseEligible, futureAddedByHistoryIdx, {
  mode = 'v5',
} = {}) {
  const needV4 = mode === 'v4' || mode === 'both';
  const needV5 = mode === 'v5' || mode === 'both';
  const commitHelper = buildCausalCommitHelper(commitRecords, staticCtx.root);
  const symbolsByPath = new Map();
  for (const s of staticCtx.symbols) {
    if (!s?.path || !s?.name) continue;
    let arr = symbolsByPath.get(s.path);
    if (!arr) { arr = []; symbolsByPath.set(s.path, arr); }
    arr.push({ name: s.name, line: s.line ?? 0 });
  }
  for (const arr of symbolsByPath.values()) arr.sort((a, b) => a.line - b.line || cmp(a.name, b.name));

  const hyperGraph = needV5
    ? buildHyperGraph({
      filePaths: [...staticCtx.paths],
      commitRecords,
      symbols: staticCtx.symbols,
      edges: staticCtx.edges,
      root: staticCtx.root,
    })
    : null;

  // Precompute prefix counts of multi-file untangled commits from oldest up to age
  const multiFileCountFrom = needV5 ? new Int32Array(commitRecords.length + 1) : null;
  if (needV5) {
    for (let age = commitRecords.length - 1; age >= 0; age -= 1) {
      const rec = commitRecords[age];
      const unique = [...new Set(rec?.paths ?? [])];
      const isMf = isUntangledCommit(unique, staticCtx.root) && unique.length >= 2 && unique.length <= 25 ? 1 : 0;
      multiFileCountFrom[age] = multiFileCountFrom[age + 1] + isMf;
    }
  }

  const precomputedCodeLsaBase = needV5
    ? prepareCodeLsaBase(staticCtx.normalizedRows.map((r) => ({ ...r, path: r.ref ?? r.path })))
    : null;
  const checkpointCache = new Map();
  function getCausalCheckpoint(olderCount, isHeadCommit) {
    const total = commitRecords.length;
    const blockSize = total <= 40 || isHeadCommit ? 1 : 100;
    const cutoffCount = blockSize === 1 ? olderCount : Math.floor(olderCount / blockSize) * blockSize;
    let entry = checkpointCache.get(cutoffCount);
    if (entry) return entry;
    const startIdx = total - cutoffCount;
    const slice = commitRecords.slice(startIdx);
    const observations = buildTranslationObservations(slice, { root: staticCtx.root, symbolsByPath });
    const translationModel = fitTranslationModel(observations);
    const transByProse = new Map();
    const transScoredByProse = new Map();
    for (const row of translationModel) {
      if (!row?.proseTerm || !row?.codeTerm || !(row.p > 0) || row.codeTerm === row.proseTerm) continue;
      let arr = transByProse.get(row.proseTerm);
      if (!arr) { arr = []; transByProse.set(row.proseTerm, arr); }
      arr.push(row.codeTerm);
      let sArr = transScoredByProse.get(row.proseTerm);
      if (!sArr) { sArr = []; transScoredByProse.set(row.proseTerm, sArr); }
      sArr.push({ codeTerm: row.codeTerm, p: (1 - TRANSLATION_SELF_P) * row.p, rawP: row.p });
    }
    const codeLsa = needV5
      ? buildCodeLsa({
        precomputedBase: precomputedCodeLsaBase,
        commitRecords: slice,
        root: staticCtx.root,
      })
      : null;
    const commitCsr = needV4
      ? buildCommitCsr(buildCommitGraphRows(slice, { root: staticCtx.root, eligible: baseEligible }))
      : null;
    entry = { translationModel, transByProse, transScoredByProse, codeLsa, commitCsr };
    checkpointCache.set(cutoffCount, entry);
    return entry;
  }

  const allowedContextCache = new Map();
  function getAllowedContext(historyIndex) {
    const futureAdded = futureAddedByHistoryIdx.get(historyIndex);
    const key = futureAdded?.size ? [...futureAdded].sort(cmp).join('\0') : '';
    let cached = allowedContextCache.get(key);
    if (cached) return cached;
    const allowedSet = futureAdded?.size
      ? new Set([...baseEligible].filter((p) => !futureAdded.has(p)))
      : baseEligible;
    const allowedFiles = futureAdded?.size
      ? staticCtx.fileList.filter((f) => allowedSet.has(f.path))
      : staticCtx.fileList;
    const allowedSymbols = futureAdded?.size
      ? staticCtx.symbols.filter((s) => allowedSet.has(s.path))
      : staticCtx.symbols;
    const allowedEdges = futureAdded?.size
      ? staticCtx.edges.filter((e) => allowedSet.has(e.src) && allowedSet.has(e.dst))
      : staticCtx.edges;
    const allowedCochange = futureAdded?.size
      ? staticCtx.cochangeEdges.filter((e) => allowedSet.has(e.src) && allowedSet.has(e.dst))
      : staticCtx.cochangeEdges;
    const transDocs = futureAdded?.size
      ? staticCtx.transDocs.filter((d) => allowedSet.has(d.path))
      : staticCtx.transDocs;
    cached = { allowedSet, allowedFiles, allowedSymbols, allowedEdges, allowedCochange, transDocs };
    allowedContextCache.set(key, cached);
    return cached;
  }

  return function evaluateExample(commit, query) {
    const minAge = commit.historyIndex + 1;
    const olderCount = Math.max(0, commitRecords.length - minAge);
    const checkpoint = getCausalCheckpoint(olderCount, commit.historyIndex === 0);
    const {
      allowedSet, allowedFiles, allowedSymbols, allowedEdges, allowedCochange, transDocs,
    } = getAllowedContext(commit.historyIndex);

    const tokenRoles = fieldQueryTokenRoles(query);
    const qTerms = tokenRoles.map(({ token }) => token);
    const qStats = {
      N: staticCtx.docCount,
      df: qTerms.map((t) => staticCtx.termDf.get(t) ?? 0),
    };
    const queryWeightInfo = computeQueryTermWeights(query, {
      stats: qStats,
      identVocab: staticCtx.identVocab,
      pathStemVocab: staticCtx.pathStemVocab,
      dirCountsByTerm: staticCtx.dirCountsByTerm,
      translationRows: checkpoint.translationModel,
    });
    const termWeights = queryWeightInfo?.weights?.size ? queryWeightInfo.weights : null;

    const rawBm25Hits = staticCtx.scoreFieldSubset(tokenRoles, staticCtx.ALL_FIELD_INDICES, {
      allowedSet,
      termWeights,
      limit: 200,
    });
    const entities = staticCtx.resolveEntities(query, allowedSet);
    const isTest = (p) => staticCtx.testPaths.has(p);
    const explicitTestAnchor = entities.candidates.some(({ tier, path }) => tier === 1 && isTest(path));
    const intent = inferRetrievalIntent(query, { includeTests: explicitTestAnchor });
    const allowTests = intent === 'tests' || explicitTestAnchor;
    const allowPath = allowTests
      ? (p) => allowedSet.has(p)
      : (p) => allowedSet.has(p) && !isTest(p);
    const pathsProxy = { has: allowPath, size: allowedSet.size };
    const isMeta = (p) => staticCtx.decisions.has(p) || isMetaDocPath(p);

    const stems = stemBoosts(query, allowedSet, allowPath, {
      excludeMetaDocs: intent !== 'docs',
      isMetaDoc: isMeta,
      limit: STAGE1_CAPS.stem,
    });
    const fileGraphAllow = intent === 'docs'
      ? allowPath
      : (p) => allowPath(p) && !isMeta(p);
    const fileGraph = rankByFileGraph({
      files: allowedFiles,
      edges: allowedEdges,
      symbols: allowedSymbols,
      task: query,
      allowPath: fileGraphAllow,
      limit: STAGE1_CAPS.resolver,
    });

    const exact = entities.candidates.filter(({ tier, path }) => tier <= 2 && allowPath(path));
    const matched = new Set(entities.candidates.filter(({ tier, path }) => tier <= 3 && allowPath(path)).map(({ path }) => path));
    const phrases = new Map(entities.candidates.map(({ path, phrase, components }) => [path, { phrase, score: components.proximity }]));
    const primary = rawBm25Hits.filter(({ path }) => allowPath(path));
    const buildEffectiveLexical = (primaryRows, walkIntent, cohesionDirs, tier1Paths) => {
      const weightedRaw = primaryRows.map((row) => {
        const prior = kindPriorFor(row.path, intent, isTest(row.path), staticCtx.decisions.get(row.path));
        return { row, prior, weighted: row.score * prior };
      });
      const globalHigh = Math.max(...weightedRaw.map(({ weighted }) => weighted), 1e-9);
      const baseLexical = weightedRaw.map(({ row, prior, weighted }) => {
        const phraseBonus = Math.min(0.20, (phrases.get(row.path)?.score ?? 0) * (0.20 / 0.75)) * prior;
        return {
          ...row,
          score: ((weighted / globalHigh) * prior) + phraseBonus,
          phrase: phrases.get(row.path)?.phrase ?? [],
        };
      }).sort(byScore).slice(0, STAGE1_CAPS.bm25f);
      const topRows = [];
      for (const row of baseLexical.slice(0, 32)) {
        const ftsRow = staticCtx.ftsRowByPath.get(row.path);
        if (ftsRow) topRows.push(ftsRow);
      }
      const lexical = rerankWithSdm(baseLexical, topRows, query, { topK: 32, ...(termWeights ? { termWeights } : {}) });
      return walkIntent === 'bugfix' && staticCtx.hitsMap?.size
        ? lexical.map((row) => (staticCtx.hitsMap.get(row.path)?.barrel && !tier1Paths.has(row.path)
          ? { ...row, score: row.score * 0.25 }
          : row)).sort(byScore)
        : lexical;
    };

    const tier1 = exact.filter(({ tier }) => tier === 1);
    const tier2 = exact.filter(({ tier }) => tier === 2);
    const tier1Paths = new Set(tier1.map(({ path }) => path));
    const walkIntent = /\b(?:wiring|wire|entrypoint|dispatch(?:er)?|command|registry|route)\b/i.test(query)
      ? 'wiring'
      : classifyTask(query).kind;
    const cohesionDirsBase = subsystemCohesionDirs(allowedFiles, exact.length ? exact : primary);
    const effectiveLexical = buildEffectiveLexical(primary, walkIntent, cohesionDirsBase, tier1Paths);

    const nonMeta = (rows) => {
      const kept = rows.filter(({ path }) => !isMeta(path));
      return kept.length ? kept : rows;
    };
    const exactAnchor = [...entities.anchors.values()].some((hits) =>
      hits.some(({ kind, quoted }) => kind === 'path' || kind === 'suffix' || kind === 'qualified-symbol' || quoted === true));
    const hasScope = /^[a-z]+\([^)]+\):/i.test(String(query ?? '').trim());
    const tierMap = new Map(exact.map(({ path, tier }) => [path, tier]));

    const { hits: commitHits, seeds: commitSeeds } = scoreCommitIrCausal(
      commitHelper,
      minAge,
      query,
      { allowPath, limit: STAGE1_CAPS.commit_ir, termWeights },
    );
    let translationHits = [];
    if (checkpoint.translationModel.length && qTerms.length) {
      const candidateTransDocs = new Set();
      for (const w of qTerms) {
        const direct = staticCtx.transDocsByTerm.get(w);
        if (direct) {
          for (let i = 0; i < direct.length; i += 1) {
            if (allowPath(direct[i].path)) candidateTransDocs.add(direct[i]);
          }
        }
        const translated = checkpoint.transByProse.get(w);
        if (translated) {
          for (let j = 0; j < translated.length; j += 1) {
            const list = staticCtx.transDocsByTerm.get(translated[j]);
            if (list) {
              for (let i = 0; i < list.length; i += 1) {
                if (allowPath(list[i].path)) candidateTransDocs.add(list[i]);
              }
            }
          }
        }
      }
      if (candidateTransDocs.size) {
        translationHits = scoreTranslationModel([...candidateTransDocs], query, checkpoint.translationModel, {
          collectionStats: staticCtx.fullTransStats,
          byProseMap: checkpoint.transScoredByProse,
          includePairs: false,
          limit: STAGE1_CAPS.translation,
          termWeights,
          intent,
          kindPriorFn: kindPriorFor,
          isTestFn: isTest,
          decisions: staticCtx.decisions,
        });
      }
    }

    const histMeta = computeCausalHistoryMeta(
      commitRecords,
      commitHelper,
      minAge,
      query,
      allowedSet,
      staticCtx,
      commitHits.slice(0, 3).map((h) => h.path),
    );

    const buildCouplingAndDirectional = (lexRows) => {
      const cohDirs = subsystemCohesionDirs(allowedFiles, exact.length ? exact : lexRows);
      const dirHits = structuralHits(
        staticCtx.mapStructure,
        pathsProxy,
        exact,
        lexRows,
        { hits: staticCtx.hitsMap, intent: walkIntent, cohesionDirs: cohDirs },
        STAGE1_CAPS.directional,
      );
      const cAnchors = nonMeta(exact.length ? exact : lexRows);
      const cSources = new Set(cAnchors.slice(0, 3).map(({ path }) => path));
      const partners = cSources.size ? fastConceptualPartners(staticCtx.conceptIdx, cSources, allowedSet) : [];
      const cList = couplingHits([], allowedCochange, cAnchors, pathsProxy, partners, STAGE1_CAPS.coupling);
      return { directionalHits: dirHits, couplingList: cList };
    };

    const sharedStructural = buildCouplingAndDirectional(effectiveLexical);

    let v5Result = null;
    if (needV5) {
      const codeLsaHits = queryCodeLsa(checkpoint.codeLsa, query, {
        queryWeights: termWeights,
        allowPath,
        limit: STAGE1_CAPS.code_lsa,
        intent,
        kindPriorFn: kindPriorFor,
        isMeta,
        isTestFn: isTest,
        decisions: staticCtx.decisions,
      });
      const semanticSeeds = [...translationHits, ...codeLsaHits];
      const rawHyperHits = (commitSeeds.length || effectiveLexical.length || semanticSeeds.length)
        ? runHyperCodeWalk(hyperGraph, {
          commitSeeds,
          lexicalSeeds: effectiveLexical,
          semanticSeeds,
        }, {
          allowPath,
          limit: STAGE1_CAPS.commit_walk,
          minCommitIdx: minAge,
          intent,
          isMeta,
        })
        : [];
      const causalMf = multiFileCountFrom[minAge] ?? 0;
      const commitWalkHits = applyHyperMultiFileDamp(rawHyperHits, causalMf);

      const nonMetaLex = intent === 'docs' ? effectiveLexical : effectiveLexical.filter(({ path }) => !isMeta(path));
      const lexCheck = nonMetaLex.length ? nonMetaLex : effectiveLexical;
      const topLexPaths = new Set(lexCheck.slice(0, 5).map(({ path }) => path));
      const directLexMatch = (hasScope && stems.length > 0) || (topLexPaths.size > 0 && (
        stems.slice(0, 5).some(({ path }) => topLexPaths.has(path))
        || fileGraph.resolver.slice(0, 5).some(({ path }) => topLexPaths.has(path))
      ));
      const ccaeResult = !exactAnchor && !hasScope && !directLexMatch
        ? runCcaeExpansionSync(query, {
          bm25fHits: effectiveLexical,
          entityHits: exact,
          commitIrHits: commitHits,
          commitWalkHits,
          translationHits,
          codeLsaHits,
          allFtsRows: staticCtx.normalizedRows,
          rowsByPath: staticCtx.ftsRowByPath,
          precomputedTermDf: staticCtx.termDf,
          stats: staticCtx.stats,
          allowPath,
          translationRows: checkpoint.translationModel,
          exactAnchor,
          hasScope,
          directLexMatch,
          intent,
          isMeta,
          scoreExpandedQuery: (expandedQuery, termWeightMap) => staticCtx.scoreFieldSubset(
            fieldQueryTokenRoles(expandedQuery),
            V3_FIELD_INDICES,
            { allowedSet, termWeights: termWeightMap, limit: 200 },
          ),
        })
        : { hits: [], weight: 0 };

      const commitWalkWeight = (exactAnchor || (directLexMatch && computeTop1Margin(effectiveLexical) >= 0.30)) ? 0.25 : 0.65;
      const lists = [
        ...(tier1.length ? [{ id: 'entity', qppId: 'entity', weight: 3, items: tier1 }] : []),
        ...(tier2.length ? [{ id: 'entity', qppId: tier1.length ? 'entity_tier2' : 'entity', weight: 0.35, items: tier2 }] : []),
        ...(effectiveLexical.length ? [{ id: 'bm25f', weight: 2.35, items: effectiveLexical }] : []),
        ...(ccaeResult.hits.length && (ccaeResult.weight ?? 0) > 0
          ? [{ id: 'ccae', weight: 0.70 * ccaeResult.weight, maxPhi: 1.0, items: ccaeResult.hits }]
          : []),
        ...(stems.length ? [{ id: 'stem', weight: hasScope ? 1.6 : 0.70, items: stems }] : []),
        ...(fileGraph.resolver.length ? [{ id: 'resolver', weight: 0.65, items: fileGraph.resolver }] : []),
        ...(fileGraph.pagerank.length ? [{ id: 'pagerank', weight: 0.30, maxPhi: 1.0, items: fileGraph.pagerank }] : []),
        ...(sharedStructural.directionalHits.length ? [{ id: 'directional', weight: 0.9, maxPhi: 1.0, items: sharedStructural.directionalHits }] : []),
        ...(commitHits.length ? [{ id: 'commit_ir', weight: 0.70, items: commitHits }] : []),
        ...(commitWalkHits.length ? [{ id: 'commit_walk', weight: commitWalkWeight, maxPhi: 1.0, items: commitWalkHits }] : []),
        ...(translationHits.length ? [{ id: 'translation', weight: 0.45, maxPhi: 1.15, items: translationHits }] : []),
        ...(codeLsaHits.length ? [{ id: 'code_lsa', weight: 0.75, maxPhi: 1.25, items: codeLsaHits }] : []),
        ...(sharedStructural.couplingList.length ? [{ id: 'coupling', weight: 0.15, maxPhi: 1.0, items: sharedStructural.couplingList }] : []),
      ];
      if (lists.every((c) => c.items.length === 0)) {
        const cent = computeCentrality(allowTests ? allowedSet : new Set([...allowedSet].filter(allowPath)), allowedEdges);
        if (cent.length) lists.push({ id: 'centrality', weight: 1, items: cent });
      }
      const phaseFused = fusePhaseChannels(lists);
      const stage1Sorted = phaseFused.ranked
        .map((row) => ({ ...row, resolver: Number(matched.has(row.path)) }))
        .sort((a, b) => (tierMap.get(a.path) === 1 ? 1 : 2) - (tierMap.get(b.path) === 1 ? 1 : 2) || b.rank - a.rank || cmp(a.path, b.path));
      const allChannels = {
        entity: [...tier1, ...tier2],
        bm25f: effectiveLexical,
        ccae: ccaeResult.hits,
        stem: stems,
        resolver: fileGraph.resolver,
        pagerank: fileGraph.pagerank,
        directional: sharedStructural.directionalHits,
        commit_ir: commitHits,
        commit_walk: commitWalkHits,
        translation: translationHits,
        code_lsa: codeLsaHits,
        coupling: sharedStructural.couplingList,
      };
      v5Result = {
        mode: 'v5',
        qTerms,
        qTermInfo: queryWeightInfo,
        intent,
        lists,
        allChannels,
        stage1Sorted,
        phaseContribs: phaseFused.phaseContribs ?? new Map(),
        tierMap,
        tier1Paths,
        entities,
        ...histMeta,
      };
    }

    let v4Result = null;
    if (needV4) {
      const v4FeedbackInput = intent === 'docs' ? primary : nonMeta(primary);
      const v4TopPaths = new Set(v4FeedbackInput.slice(0, 5).map(({ path }) => path));
      const v4DirectLexMatch = (hasScope && stems.length > 0) || (v4TopPaths.size > 0 && (
        stems.slice(0, 5).some(({ path }) => v4TopPaths.has(path))
        || fileGraph.resolver.slice(0, 5).some(({ path }) => v4TopPaths.has(path))
      ));
      const expansionSchedule = selectiveExpansionWeights(lexicalNqc(v4FeedbackInput), {
        top1Probability: null,
        top1Margin: computeTop1Margin(v4FeedbackInput),
        hasScope,
        directLexMatch: v4DirectLexMatch,
      });
      let v4Primary = primary;
      let expanded = false;
      if (!exactAnchor && expansionSchedule.prfWeight > 0 && v4FeedbackInput.length >= 2 && v4FeedbackInput[0].score > 0) {
        const bareSymbol = entities.anchors.size > 0 && fieldQueryTerms(query).length <= 1;
        if (!bareSymbol) {
          const sources = feedbackSources(v4FeedbackInput, allowedEdges, allowedSet.size);
          if (sources.length) {
            const sourceRows = sources.map((s) => staticCtx.ftsRowByPath.get(s.path)).filter(Boolean);
            const filesMap = collectFileTerms(sourceRows);
            const termsMap = new Map();
            for (const counts of filesMap.values()) {
              for (const t of counts.keys()) {
                if (!termsMap.has(t)) {
                  termsMap.set(t, { df: staticCtx.termDf.get(t) ?? 0, cf: staticCtx.termCf.get(t) ?? 0 });
                }
              }
            }
            const expansion = scoreTerms(
              query,
              sources,
              { documents: allowedSet.size, files: filesMap, terms: termsMap },
              'bo1',
              expansionSchedule.prfWeight,
            );
            if (expansion.length) {
              const expChannels = expansion.map(({ term }) => staticCtx.scoreFieldSubset(
                fieldQueryTokenRoles(term),
                staticCtx.ALL_FIELD_INDICES,
                { allowedSet, limit: 200 },
              ));
              v4Primary = interpolate(primary, expansion, expChannels).filter(({ path }) => allowPath(path));
              expanded = true;
            }
          }
        }
      }
      const v4EffectiveLexical = expanded
        ? buildEffectiveLexical(v4Primary, walkIntent, cohesionDirsBase, tier1Paths)
        : effectiveLexical;
      const v4Structural = expanded ? buildCouplingAndDirectional(v4EffectiveLexical) : sharedStructural;
      const v4CommitWalkHits = commitSeeds.length
        ? runCommitWalk(checkpoint.commitCsr, commitSeeds, { allowPath, limit: STAGE1_CAPS.commit_walk })
        : [];
      const v4CommitWalkWeight = (exactAnchor || (v4DirectLexMatch && computeTop1Margin(v4EffectiveLexical) >= 0.30)) ? 0.25 : 0.65;
      const v4Lists = [
        ...(tier1.length ? [{ id: 'entity', qppId: 'entity', weight: 3, items: tier1 }] : []),
        ...(tier2.length ? [{ id: 'entity', qppId: tier1.length ? 'entity_tier2' : 'entity', weight: 0.35, items: tier2 }] : []),
        ...(v4EffectiveLexical.length ? [{ id: 'bm25f', weight: 2.35, items: v4EffectiveLexical }] : []),
        ...(stems.length ? [{ id: 'stem', weight: hasScope ? 1.6 : 0.70, items: stems }] : []),
        ...(fileGraph.resolver.length ? [{ id: 'resolver', weight: 0.65, items: fileGraph.resolver }] : []),
        ...(fileGraph.pagerank.length ? [{ id: 'pagerank', weight: 0.30, maxPhi: 1.0, items: fileGraph.pagerank }] : []),
        ...(v4Structural.directionalHits.length ? [{ id: 'directional', weight: 0.9, maxPhi: 1.0, items: v4Structural.directionalHits }] : []),
        ...(commitHits.length ? [{ id: 'commit_ir', weight: 0.70, items: commitHits }] : []),
        ...(v4CommitWalkHits.length ? [{ id: 'commit_walk', weight: v4CommitWalkWeight, maxPhi: 1.0, items: v4CommitWalkHits }] : []),
        ...(translationHits.length ? [{ id: 'translation', weight: 0.45, maxPhi: 1.15, items: translationHits }] : []),
        ...(v4Structural.couplingList.length ? [{ id: 'coupling', weight: 0.15, maxPhi: 1.0, items: v4Structural.couplingList }] : []),
      ];
      if (v4Lists.every((c) => c.items.length === 0)) {
        const cent = computeCentrality(allowTests ? allowedSet : new Set([...allowedSet].filter(allowPath)), allowedEdges);
        if (cent.length) v4Lists.push({ id: 'centrality', weight: 1, items: cent });
      }
      const v4QppFused = fuseQppChannels(v4Lists);
      const v4Stage1Sorted = v4QppFused.ranked
        .map((row) => ({ ...row, resolver: Number(matched.has(row.path)) }))
        .sort((a, b) => (tierMap.get(a.path) === 1 ? 1 : 2) - (tierMap.get(b.path) === 1 ? 1 : 2) || b.rank - a.rank || cmp(a.path, b.path));
      const v4AllChannels = {
        entity: [...tier1, ...tier2],
        bm25f: v4EffectiveLexical,
        stem: stems,
        resolver: fileGraph.resolver,
        pagerank: fileGraph.pagerank,
        directional: v4Structural.directionalHits,
        commit_ir: commitHits,
        commit_walk: v4CommitWalkHits,
        translation: translationHits,
        coupling: v4Structural.couplingList,
      };
      v4Result = {
        mode: 'v4',
        qTerms,
        qTermInfo: queryWeightInfo,
        intent,
        lists: v4Lists,
        allChannels: v4AllChannels,
        stage1Sorted: v4Stage1Sorted,
        phaseContribs: new Map(),
        tierMap,
        tier1Paths,
        entities,
        ...histMeta,
      };
    }

    if (mode === 'both') return { v4: v4Result, v5: v5Result };
    return mode === 'v4' ? v4Result : v5Result;
  };
}
