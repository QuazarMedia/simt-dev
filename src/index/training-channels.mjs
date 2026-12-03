import { classifyTask, inferRetrievalIntent, isMetaDocPath, kindPriorFor } from '../brief/kind.mjs';
import { cmp } from '../util/sort.mjs';
import {
  fieldQueryTokenRoles, fieldQueryTerms, scoreFieldRows,
} from './bm25f.mjs';
import { computeTop1Margin, runCcaeExpansionSync } from './ccae.mjs';
import { guardHistoricalHits } from './channels.mjs';
import { buildCodeLsa, prepareCodeLsaBase, queryCodeLsa } from './code-lsa.mjs';
import { buildCommitFtsRows, isUntangledCommit, scoreCommitRows } from './commit-ir.mjs';
import { buildCommitCsr, buildCommitGraphRows, runCommitWalk } from './commit-walk.mjs';
import { lexicalNqc, selectiveExpansionWeights } from './explain.mjs';
import { buildHyperGraph } from './hyper-csr.mjs';
import { applyHyperMultiFileDamp, runHyperCodeWalk } from './hyper-walk.mjs';
import { collectFileTerms } from './lexical.mjs';
import { rankByFileGraph } from './map.mjs';
import {
  couplingHits, stemBoosts, structuralHits, subsystemCohesionDirs,
} from './map-v2.mjs';
import { fusePhaseChannels } from './phase-fusion.mjs';
import { feedbackSources, interpolate, scoreTerms } from './prf.mjs';
import { fuseQppChannels } from './qpp.mjs';
import { computeQueryTermWeights } from './query-terms.mjs';
import { rerankWithSdm } from './sdm.mjs';
import {
  ALL_FIELD_INDICES, V3_FIELD_INDICES, buildStaticTrainingContext,
  computeCentrality, fastConceptualPartners,
} from './training-context.mjs';
import {
  TRANSLATION_SELF_P,
  buildTranslationObservations,
  fitTranslationModel, scoreTranslationModel,
} from './translation.mjs';

export { buildStaticTrainingContext };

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
  const activeQuery = termWeights?.pruned?.size ? activeTerms.join(' ') : query;
  const hits = scoreCommitRows(matched, activeQuery, { allowPath, limit, termWeights, stats });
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

      const v5Top1Margin = computeTop1Margin(effectiveLexical);
      const v5History = guardHistoricalHits({
        exactAnchor, directLexMatch, top1Margin: v5Top1Margin, tier1,
        lexical: effectiveLexical, commitHits, translationHits, intent,
      });
      const v5Confident = exactAnchor || (directLexMatch && v5Top1Margin >= 0.30);
      const commitWalkWeight = v5Confident ? 0.25 : 0.65;
      const transWeight = exactAnchor ? 0.0 : (directLexMatch && v5Top1Margin >= 0.30 ? 0.15 : 0.40);
      const codeLsaWeight = v5Confident ? 0.35 : 0.75;
      const lists = [
        ...(tier1.length ? [{ id: 'entity', qppId: 'entity', weight: 3, items: tier1 }] : []),
        ...(tier2.length ? [{ id: 'entity', qppId: tier1.length ? 'entity_tier2' : 'entity', weight: 0.35, items: tier2 }] : []),
        ...(effectiveLexical.length ? [{ id: 'bm25f', weight: 2.35, items: effectiveLexical }] : []),
        ...(ccaeResult.hits.length && (ccaeResult.weight ?? 0) > 0
          ? [{ id: 'ccae', weight: 0.70 * ccaeResult.weight, maxPhi: 1.0, items: ccaeResult.hits }]
          : []),
        ...(stems.length ? [{ id: 'stem', weight: hasScope ? 1.6 : 0.70, maxPhi: 0.85, items: stems }] : []),
        ...(fileGraph.resolver.length ? [{ id: 'resolver', weight: 0.65, items: fileGraph.resolver }] : []),
        ...(fileGraph.pagerank.length ? [{ id: 'pagerank', weight: 0.30, maxPhi: 1.0, items: fileGraph.pagerank }] : []),
        ...(sharedStructural.directionalHits.length ? [{ id: 'directional', weight: 0.9, maxPhi: 1.0, items: sharedStructural.directionalHits }] : []),
        ...(v5History.commitHits.length ? [{ id: 'commit_ir', weight: 0.70, items: v5History.commitHits }] : []),
        ...(commitWalkHits.length ? [{ id: 'commit_walk', weight: commitWalkWeight, maxPhi: 1.25, items: commitWalkHits }] : []),
        ...(v5History.translationHits.length && transWeight > 0 ? [{ id: 'translation', weight: transWeight, maxPhi: 0.90, items: v5History.translationHits }] : []),
        ...(codeLsaHits.length ? [{ id: 'code_lsa', weight: codeLsaWeight, maxPhi: 1.25, items: codeLsaHits }] : []),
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
        commit_ir: v5History.commitHits,
        commit_walk: commitWalkHits,
        translation: v5History.translationHits,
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
      const v4Top1Margin = computeTop1Margin(v4EffectiveLexical);
      const v4History = guardHistoricalHits({
        exactAnchor, directLexMatch: v4DirectLexMatch, top1Margin: v4Top1Margin, tier1,
        lexical: v4EffectiveLexical, commitHits, translationHits, intent,
      });
      const v4CommitWalkWeight = (exactAnchor || (v4DirectLexMatch && v4Top1Margin >= 0.30)) ? 0.25 : 0.65;
      const v4TransWeight = exactAnchor ? 0.0 : (v4DirectLexMatch && v4Top1Margin >= 0.30 ? 0.15 : 0.40);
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
        commit_ir: v4History.commitHits,
        commit_walk: v4CommitWalkHits,
        translation: v4History.translationHits,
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
