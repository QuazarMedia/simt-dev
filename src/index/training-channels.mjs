import { classifyTask, inferRetrievalIntent, isMetaDocPath, kindPriorFor } from '../brief/kind.mjs';
import { cmp, tierFirst } from '../util/sort.mjs';
import {
  fieldQueryTokenRoles, fieldQueryTerms,
} from './bm25f.mjs';
import { computeTop1Margin } from './ccae.mjs';
import {
  DENSE_BASE_WEIGHT, DENSE_FUSED_LIMIT, DENSE_LEXICAL_BACKOFF, denseConfidence, guardDenseTop1, guardHistoricalHits,
} from './channels.mjs';
import { buildCodeLsa, prepareCodeLsaBase, queryCodeLsa } from './code-lsa.mjs';
import { buildCommitFtsRows, COMMIT_FTS_LIMIT, isUntangledCommit, scoreCommitMatches } from './commit-ir.mjs';
import { buildCommitCsr, buildCommitGraphRows, runCommitWalk } from './commit-walk.mjs';
import { CHANNEL_FAMILIES } from './cord-calibrate.mjs';
import { lexicalNqc, selectiveExpansionWeights } from './explain.mjs';
import { buildHyperGraph } from './hyper-csr.mjs';
import { applyHyperMultiFileDamp, runHyperCodeWalk } from './hyper-walk.mjs';
import { collectFileTerms } from './lexical.mjs';
import { rankByFileGraph } from './map.mjs';
import {
  couplingHits, poolsHistoryFamilies, reweightsQueryTerms, stemBoosts, structuralHits, subsystemCohesionDirs,
} from './map-v2.mjs';
import { fusePhaseChannels } from './phase-fusion.mjs';
import {
  EXPANSION_WEIGHT, FEEDBACK_MARGIN, capConceptTerms, feedbackSources, interpolate, scoreTerms,
} from './prf.mjs';
import { fuseQppChannels } from './qpp.mjs';
import { computeQueryTermWeights } from './query-terms.mjs';
import { rerankWithSdm } from './sdm.mjs';
import { conceptTermsFor, createCausalConceptMaps } from './training-concepts.mjs';
import {
  ALL_FIELD_INDICES, V3_FIELD_INDICES, buildStaticTrainingContext,
  computeCentrality, fastConceptualPartners,
} from './training-context.mjs';
import { createCausalHistoryTerms } from './training-history.mjs';
import { rankByCosine } from './vectors.mjs';
import {
  TRANSLATION_SELF_P,
  buildTranslationObservations,
  fitTranslationModel, scoreTranslationModel,
} from './translation.mjs';

export { buildStaticTrainingContext };

const STAGE1_CAPS = Object.freeze({
  bm25f: 200,
  commit_ir: 80,
  commit_walk: 80,
  translation: 80,
  code_lsa: 80,
  stem: 80,
  resolver: 80,
  pagerank: 80,
  directional: 80,
  coupling: 80,
  embedding: 80,
});

const round6 = (v) => Math.round(v * 1e6) / 1e6;
const byScore = (a, b) => b.score - a.score || cmp(a.path, b.path);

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
  const tokens = new Map(allCommitRows.map((r) => [r, {
    subject: r.subject ? r.subject.split(' ').filter(Boolean) : [],
    body: r.body ? r.body.split(' ').filter(Boolean) : [],
  }]));
  return { allCommitRows, termsMap, subjMap, tokens };
}

// Mirrors the serving query `-bm25(commit_fts, 0, 0, 0, 0, 2.0, 1.0)`: FTS5 sums column-weighted
// term frequency, normalises by whole-row length over the whole table, and caps nothing but
// the row count at COMMIT_FTS_LIMIT. Query-term weights never reach it in serving, so they must not here.
function scoreCommitIrCausal(commitHelper, minAge, query, { allowPath, limit }) {
  const terms = fieldQueryTerms(query);
  if (!terms.length) return { hits: [], seeds: [] };
  const K1 = 1.2;
  const B = 0.75;
  const termIndex = new Map(terms.map((term, i) => [term, i]));
  const df = new Array(terms.length).fill(0);
  const docs = [];
  let rowCount = 0;
  let tokenSum = 0;
  for (const r of commitHelper.allCommitRows) {
    if (r.age < minAge) continue;
    const { subject, body } = commitHelper.tokens.get(r);
    rowCount += 1;
    tokenSum += subject.length + body.length;
    let freq = null;
    for (const [words, weight] of [[subject, 2.0], [body, 1.0]]) {
      for (const word of words) {
        const i = termIndex.get(word);
        if (i === undefined) continue;
        freq ??= new Array(terms.length).fill(0);
        freq[i] += weight;
      }
    }
    if (!freq) continue;
    freq.forEach((f, i) => { if (f) df[i] += 1; });
    docs.push({ r, length: subject.length + body.length, freq });
  }
  if (!docs.length) return { hits: [], seeds: [] };
  const avgdl = tokenSum / rowCount || 1;
  const idf = df.map((n) => Math.max(Math.log((rowCount - n + 0.5) / (n + 0.5)), 1e-6));
  const matched = docs
    .map(({ r, length, freq }) => {
      let score = 0;
      freq.forEach((f, i) => {
        if (f) score += idf[i] * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * length) / avgdl)));
      });
      return { sha: r.sha, age: r.age - minAge, file_count: r.fileCount, files_json: r.filesJson, score };
    })
    .sort((a, b) => b.score - a.score || a.age - b.age || cmp(a.sha, b.sha))
    .slice(0, COMMIT_FTS_LIMIT);
  return {
    hits: scoreCommitMatches(matched, { allowPath, limit }),
    seeds: matched.slice(0, 20).map(({ sha, score, files_json }) => ({ sha, score, files: JSON.parse(files_json) })),
  };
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
  mode = 'v5', conceptInputs = null, embedding = null,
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
  const historyTermsFor = createCausalHistoryTerms(staticCtx);
  const conceptMapFor = conceptInputs ? createCausalConceptMaps({ ...conceptInputs, root: staticCtx.root }) : null;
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
    // A checkpoint is the index built when `slice` was the whole history. `history_terms`, the
    // concept map and the files that existed all follow it, not the head the rows were read at.
    const overlay = staticCtx.historyOverlay(historyTermsFor(slice));
    const view = {
      termDf: { get: (term) => (staticCtx.termDf.get(term) ?? 0) + (overlay.dfDelta.get(term) ?? 0) },
      scoreFieldSubset: (tokenRoles, indices, options) => staticCtx.scoreFieldSubset(tokenRoles, indices, { ...options, overlay }),
      resolveEntities: (query, allowedSet) => staticCtx.resolveEntities(query, allowedSet, overlay),
      historyTokens: overlay.tokensByPath,
    };
    const conceptByProse = conceptMapFor ? conceptMapFor(slice, futureAddedByHistoryIdx.get(startIdx - 1)) : null;
    entry = { translationModel, transByProse, transScoredByProse, codeLsa, commitCsr, view, conceptByProse };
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
      df: qTerms.map((t) => checkpoint.view.termDf.get(t)),
    };
    const queryWeightInfo = computeQueryTermWeights(query, {
      stats: qStats,
      identVocab: staticCtx.identVocab,
      pathStemVocab: staticCtx.pathStemVocab,
      dirCountsByTerm: staticCtx.dirCountsByTerm,
      translationRows: checkpoint.translationModel,
    });
    let termWeights = queryWeightInfo?.weights?.size ? queryWeightInfo.weights : null;
    const view = checkpoint.view;
    const entities = view.resolveEntities(query, allowedSet);
    const isTest = (p) => staticCtx.testPaths.has(p);
    const explicitTestAnchor = entities.candidates.some(({ tier, path }) => tier === 1 && isTest(path));
    const intent = inferRetrievalIntent(query, { includeTests: explicitTestAnchor });
    const allowTests = intent === 'tests' || explicitTestAnchor;
    const allowPath = allowTests
      ? (p) => allowedSet.has(p)
      : (p) => allowedSet.has(p) && !isTest(p);
    const unweightedHits = view.scoreFieldSubset(tokenRoles, staticCtx.ALL_FIELD_INDICES, {
      allowedSet,
      limit: 200,
    });
    const nonMetaOf = (rows) => {
      const kept = rows.filter(({ path }) => !staticCtx.decisions.has(path) && !isMetaDocPath(path));
      return kept.length ? kept : rows;
    };
    const leadOf = (hits) => {
      const ranked = hits.filter(({ path }) => allowPath(path));
      return intent === 'docs' ? ranked : nonMetaOf(ranked);
    };
    // Serving decides on the unweighted ranking whether to reweight; the same decision function
    // keeps the two from drifting.
    const unweightedMargin = computeTop1Margin(leadOf(unweightedHits));
    if (!reweightsQueryTerms(query, unweightedMargin)) termWeights = null;
    // Serving hands the ranker no weights when reweighting is gated off, so coverage is unweighted.
    const coverageWeights = termWeights ? queryWeightInfo : { weights: new Map() };
    const rawBm25Hits = termWeights
      ? view.scoreFieldSubset(tokenRoles, staticCtx.ALL_FIELD_INDICES, { allowedSet, termWeights, limit: 200 })
      : unweightedHits;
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

    // Serving derives the flag from the raw BM25 ranking, before expansion and kind priors.
    const feedbackInput = intent === 'docs' ? primary : nonMeta(primary);
    const leadMargin = termWeights ? computeTop1Margin(feedbackInput) : unweightedMargin;
    const topLexPaths = new Set(feedbackInput.slice(0, 5).map(({ path }) => path));
    const directLexMatch = (hasScope && stems.length > 0) || (topLexPaths.size > 0 && (
      stems.slice(0, 5).some(({ path }) => topLexPaths.has(path))
      || fileGraph.resolver.slice(0, 5).some(({ path }) => topLexPaths.has(path))
    ));
    const bareSymbol = entities.anchors.size > 0 && fieldQueryTerms(query).length <= 1;
    // Serving chains the two expansions on the unfiltered ranking and drops disallowed paths once,
    // after both, so a path only the first one added still sets the second one's normaliser.
    const expandRaw = (prfWeight, fieldIndices) => {
      if (exactAnchor || !(prfWeight > 0) || feedbackInput.length < 2 || !(feedbackInput[0].score > 0) || bareSymbol) return null;
      const sources = feedbackSources(feedbackInput, allowedEdges, allowedSet.size);
      if (!sources.length) return null;
      const filesMap = collectFileTerms(sources.map((src) => staticCtx.ftsRowByPath.get(src.path)).filter(Boolean));
      const termsMap = new Map();
      for (const counts of filesMap.values()) {
        for (const t of counts.keys()) {
          if (!termsMap.has(t)) termsMap.set(t, { df: staticCtx.termDf.get(t) ?? 0, cf: staticCtx.termCf.get(t) ?? 0 });
        }
      }
      const expansion = scoreTerms(query, sources, { documents: allowedSet.size, files: filesMap, terms: termsMap }, 'bo1', prfWeight);
      if (!expansion.length) return null;
      const expChannels = expansion.map(({ term }) => view.scoreFieldSubset(
        fieldQueryTokenRoles(term), fieldIndices, { allowedSet, limit: 200 },
      ));
      return interpolate(primary, expansion, expChannels);
    };
    const expandConcepts = (ranking, cap) => {
      if (!checkpoint.conceptByProse || exactAnchor || bareSymbol) return null;
      const { terms } = conceptTermsFor(checkpoint.conceptByProse, query);
      if (!terms.length) return null;
      const channels = terms.map(({ term }) => view.scoreFieldSubset(
        fieldQueryTokenRoles(term), ALL_FIELD_INDICES, { allowedSet, limit: 200 },
      ));
      return interpolate(ranking, capConceptTerms(terms, cap), channels);
    };
    const keepAllowed = (rows) => (rows ? rows.filter(({ path }) => allowPath(path)) : null);

    const queryVector = embedding?.vectors.get(query) ?? null;
    const embeddingHits = queryVector && embedding.rows.length
      ? rankByCosine(embedding.rows, queryVector, { limit: STAGE1_CAPS.embedding, accept: allowPath })
      : [];
    const embeddingConfidence = denseConfidence(embeddingHits);
    const denseWeight = embeddingConfidence * DENSE_BASE_WEIGHT
      * (exactAnchor || leadMargin >= 0.30 ? DENSE_LEXICAL_BACKOFF : 1);
    // The registry's embedding channel: weighed by the gap in its own cosines, and only its head fused.
    const embeddingLists = embeddingHits.length && denseWeight > 0
      ? [{ id: 'embedding', weight: denseWeight, maxPhi: 1.0, minPhi: 0, items: embeddingHits.slice(0, DENSE_FUSED_LIMIT) }]
      : [];
    const guardDense = (ranked, lists, fuse) => {
      if (!embeddingLists.length) return ranked;
      const withoutDense = lists.filter(({ id }) => id !== 'embedding');
      return withoutDense.length ? guardDenseTop1(ranked, fuse(withoutDense).ranked, embeddingConfidence) : ranked;
    };

    const { hits: commitHits, seeds: commitSeeds } = scoreCommitIrCausal(
      commitHelper,
      minAge,
      query,
      { allowPath, limit: STAGE1_CAPS.commit_ir },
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
      // Serving fetches only the bm25f paths and the 200 documents holding most target-term
      // tokens (ties by path), chosen over the whole corpus before the allow filter.
      const targetTerms = new Set();
      for (const w of qTerms) {
        for (const t of checkpoint.transByProse.get(w) ?? []) targetTerms.add(t);
      }
      const targetTf = new Map();
      for (const t of targetTerms) {
        for (const doc of staticCtx.transDocsByTerm.get(t) ?? []) {
          targetTf.set(doc, (targetTf.get(doc) ?? 0) + doc.tf.get(t));
        }
      }
      // Serving hands translation the bm25f list before the bugfix barrel reweighting reorders it.
      const servedPaths = new Set(primary.slice(0, 200).map(({ path }) => path));
      [...targetTf].sort((a, b) => b[1] - a[1] || (a[0].path < b[0].path ? -1 : a[0].path > b[0].path ? 1 : 0))
        .slice(0, 200).forEach(([doc]) => servedPaths.add(doc.path));
      for (const doc of candidateTransDocs) {
        if (!servedPaths.has(doc.path)) candidateTransDocs.delete(doc);
      }
      if (candidateTransDocs.size) {
        translationHits = scoreTranslationModel([...candidateTransDocs], query, checkpoint.translationModel, {
          // maxDl is left to the scorer: serving takes it over the candidate documents it
          // fetched, so a corpus-wide maximum shifts every score by a per-query constant.
          collectionStats: { ...staticCtx.fullTransStats, maxDl: 0 },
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
      { termDf: view.termDf, docCount: staticCtx.docCount },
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
      // Serving runs the v3 feedback path for v5: the fixed weight, the margin gate and the v3 fields.
      const v5Margin = feedbackInput.length >= 2 && feedbackInput[0].score > 0
        ? (feedbackInput[0].score - feedbackInput[1].score) / feedbackInput[0].score
        : 1;
      const v5Prf = !directLexMatch && v5Margin < FEEDBACK_MARGIN
        ? expandRaw(EXPANSION_WEIGHT, V3_FIELD_INDICES)
        : null;
      // Without the selective schedule the concept map runs only on a query lexical search leaves open.
      const v5Concepts = !hasScope && !directLexMatch && (!feedbackInput.length || lexicalNqc(feedbackInput) < 0.75)
        ? expandConcepts(v5Prf ?? primary, 0.35)
        : null;
      const v5Expanded = keepAllowed(v5Concepts ?? v5Prf);
      const v5Lexical = v5Expanded ? buildEffectiveLexical(v5Expanded, walkIntent, cohesionDirsBase, tier1Paths) : effectiveLexical;
      const v5Structural = v5Expanded ? buildCouplingAndDirectional(v5Lexical) : sharedStructural;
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
      const rawHyperHits = (commitSeeds.length || v5Lexical.length || semanticSeeds.length)
        ? runHyperCodeWalk(hyperGraph, {
          commitSeeds,
          lexicalSeeds: v5Lexical,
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

      const v5History = guardHistoricalHits({
        exactAnchor, top1Margin: leadMargin, tier1,
        lexical: v5Lexical, commitHits, translationHits, intent,
      });
      const servedWalkHits = commitWalkHits.filter(({ path }) => !v5History.guardedDocPaths.has(path));
      const v5Confident = exactAnchor || (leadMargin >= 0.30);
      const commitWalkWeight = v5Confident ? 0.25 : 0.65;
      const transWeight = exactAnchor ? 0.0 : (leadMargin >= 0.30 ? 0.15 : 0.40);
      const codeLsaWeight = v5Confident ? 0.35 : 0.75;
      const lists = [
        ...(tier1.length ? [{ id: 'entity', qppId: 'entity', weight: 3, items: tier1 }] : []),
        ...(tier2.length ? [{ id: 'entity', qppId: tier1.length ? 'entity_tier2' : 'entity', weight: 0.35, items: tier2 }] : []),
        ...(v5Lexical.length ? [{ id: 'bm25f', weight: 2.35, items: v5Lexical }] : []),
        ...(stems.length ? [{ id: 'stem', weight: hasScope ? 1.6 : 0.70, maxPhi: 0.85, items: stems }] : []),
        ...(fileGraph.resolver.length ? [{ id: 'resolver', weight: 0.65, items: fileGraph.resolver }] : []),
        ...(fileGraph.pagerank.length ? [{ id: 'pagerank', weight: 0.30, maxPhi: 1.0, items: fileGraph.pagerank }] : []),
        ...(v5Structural.directionalHits.length ? [{ id: 'directional', weight: 0.9, maxPhi: 1.0, items: v5Structural.directionalHits }] : []),
        ...(v5History.commitHits.length ? [{ id: 'commit_ir', weight: 0.70, items: v5History.commitHits }] : []),
        ...(servedWalkHits.length ? [{ id: 'commit_walk', weight: commitWalkWeight, maxPhi: 1.25, items: servedWalkHits }] : []),
        ...(v5History.translationHits.length && transWeight > 0 ? [{ id: 'translation', weight: transWeight, maxPhi: 0.90, items: v5History.translationHits }] : []),
        ...(codeLsaHits.length ? [{ id: 'code_lsa', weight: codeLsaWeight, maxPhi: 1.25, items: codeLsaHits }] : []),
        ...(v5Structural.couplingList.length ? [{ id: 'coupling', weight: 0.15, maxPhi: 1.0, items: v5Structural.couplingList }] : []),
        ...embeddingLists,
      ];
      if (lists.every((c) => c.items.length === 0)) {
        const cent = computeCentrality(allowTests ? allowedSet : new Set([...allowedSet].filter(allowPath)), allowedEdges);
        if (cent.length) lists.push({ id: 'centrality', weight: 1, items: cent });
      }
      const phaseFused = fusePhaseChannels(lists);
      const stage1Sorted = guardDense(phaseFused.ranked, lists, fusePhaseChannels)
        .map((row) => ({ ...row, resolver: Number(matched.has(row.path)) }))
        .sort(tierFirst((row) => tierMap.get(row.path) === 1));
      v5Result = {
        mode: 'v5',
        directLexMatch,
        qTerms,
        qTermInfo: coverageWeights,
        intent,
        lists,
        stage1Sorted,
        phaseContribs: phaseFused.phaseContribs ?? new Map(),
        historyTokens: view.historyTokens,
        tierMap,
        tier1Paths,
        entities,
        ...histMeta,
      };
    }

    let v4Result = null;
    if (needV4) {
      const expansionSchedule = selectiveExpansionWeights(lexicalNqc(feedbackInput), {
        top1Probability: null,
        top1Margin: leadMargin,
        hasScope,
        directLexMatch,
      });
      const v4Prf = expandRaw(expansionSchedule.prfWeight, ALL_FIELD_INDICES);
      const v4Concepts = expansionSchedule.conceptWeight > 0
        ? expandConcepts(v4Prf ?? primary, expansionSchedule.conceptWeight)
        : null;
      const v4Expanded = keepAllowed(v4Concepts ?? v4Prf);
      const v4EffectiveLexical = v4Expanded
        ? buildEffectiveLexical(v4Expanded, walkIntent, cohesionDirsBase, tier1Paths)
        : effectiveLexical;
      const v4Structural = v4Expanded ? buildCouplingAndDirectional(v4EffectiveLexical) : sharedStructural;
      const v4CommitWalkHits = commitSeeds.length
        ? runCommitWalk(checkpoint.commitCsr, commitSeeds, { allowPath, limit: STAGE1_CAPS.commit_walk })
        : [];
      const v4History = guardHistoricalHits({
        exactAnchor, top1Margin: leadMargin, tier1,
        lexical: v4EffectiveLexical, commitHits, translationHits, intent,
      });
      const v4CommitWalkWeight = (exactAnchor || (leadMargin >= 0.30)) ? 0.25 : 0.65;
      const v4TransWeight = exactAnchor ? 0.0 : (leadMargin >= 0.30 ? 0.15 : 0.40);
      const v4Lists = [
        ...(tier1.length ? [{ id: 'entity', qppId: 'entity', weight: 3, items: tier1 }] : []),
        ...(tier2.length ? [{ id: 'entity', qppId: tier1.length ? 'entity_tier2' : 'entity', weight: 0.35, items: tier2 }] : []),
        ...(v4EffectiveLexical.length ? [{ id: 'bm25f', weight: 2.35, items: v4EffectiveLexical }] : []),
        ...(stems.length ? [{ id: 'stem', weight: hasScope ? 1.6 : 0.70, maxPhi: 0.85, items: stems }] : []),
        ...(fileGraph.resolver.length ? [{ id: 'resolver', weight: 0.65, items: fileGraph.resolver }] : []),
        ...(fileGraph.pagerank.length ? [{ id: 'pagerank', weight: 0.30, maxPhi: 1.0, items: fileGraph.pagerank }] : []),
        ...(v4Structural.directionalHits.length ? [{ id: 'directional', weight: 0.9, maxPhi: 1.0, items: v4Structural.directionalHits }] : []),
        ...(v4History.commitHits.length ? [{ id: 'commit_ir', weight: 0.70, items: v4History.commitHits }] : []),
        ...(v4CommitWalkHits.length ? [{ id: 'commit_walk', weight: v4CommitWalkWeight, maxPhi: 1.25, items: v4CommitWalkHits }] : []),
        ...(v4History.translationHits.length && v4TransWeight > 0 ? [{ id: 'translation', weight: v4TransWeight, maxPhi: 0.90, items: v4History.translationHits }] : []),
        ...(v4Structural.couplingList.length ? [{ id: 'coupling', weight: 0.15, maxPhi: 1.0, items: v4Structural.couplingList }] : []),
        ...embeddingLists,
      ];
      if (v4Lists.every((c) => c.items.length === 0)) {
        const cent = computeCentrality(allowTests ? allowedSet : new Set([...allowedSet].filter(allowPath)), allowedEdges);
        if (cent.length) v4Lists.push({ id: 'centrality', weight: 1, items: cent });
      }
      const v4PoolsHistory = poolsHistoryFamilies(exactAnchor, leadMargin);
      const v4QppFused = fuseQppChannels(v4Lists, v4PoolsHistory ? { families: CHANNEL_FAMILIES } : {});
      const v4Stage1Sorted = guardDense(
        v4QppFused.ranked,
        v4Lists,
        (fused) => fuseQppChannels(fused, v4PoolsHistory ? { families: CHANNEL_FAMILIES } : {}),
      )
        .map((row) => ({ ...row, resolver: Number(matched.has(row.path)) }))
        .sort(tierFirst((row) => tierMap.get(row.path) === 1));
      v4Result = {
        mode: 'v4',
        directLexMatch,
        qTerms,
        qTermInfo: coverageWeights,
        intent,
        lists: v4Lists,
        poolsHistory: v4PoolsHistory,
        stage1Sorted: v4Stage1Sorted,
        phaseContribs: new Map(),
        historyTokens: view.historyTokens,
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
