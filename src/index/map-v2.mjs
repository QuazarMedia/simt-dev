import { classifyTask, inferRetrievalIntent, isMetaDocPath, kindPriorFor } from '../brief/kind.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { cmp, tierFirst } from '../util/sort.mjs';
import {
  BM25F_FIELDS, V3_BM25F_FIELDS, fieldQueryTerms, fieldQueryTokenRoles, scoreFtsBm25F,
} from './bm25f.mjs';
import {
  formatChannelNatsExplain, fuseCalibratedChannels,
} from './calibrate.mjs';
import { applyGamRanker } from './ranker.mjs';
import { readRankerSupportBatch } from './ranker-guard.mjs';
import { STAGE1_CAPS, buildV4ChannelRegistry, denseConfidence, guardCommitDenseTop1, guardDenseTop1, guardHistoricalHits } from './channels.mjs';
import { diversifyRankedList, diversifyXquad } from './diversify.mjs';
import { applySetCompletion, completeChangeSet } from './change-grammar.mjs';
import { COMMIT_DENSE_LIMIT, scoreCommitDense } from './commit-dense.mjs';
import { readCommitVectors } from './commit-vectors.mjs';
import { exactEntityCandidates, searchEntityCandidates } from './entities.mjs';
import { readFileHits, searchCommitIr, searchCommitIrWithSeeds } from './graph-read.mjs';
import { searchCommitWalk } from './commit-walk.mjs';
import { searchHyperWalk } from './hyper-walk.mjs';
import { searchCodeLsa } from './code-lsa.mjs';
import { computeTop1Margin, runCcaeExpansion } from './ccae.mjs';
import {
  explainRanks, fusedContributions, hasExactAnchor, lexicalNqc, matchedFields, selectiveExpansionWeights,
} from './explain.mjs';
import { computeHitsScores } from './hits.mjs';
import { rankByFileGraph } from './map.mjs';
import {
  centrality, couplingHits, fuseChannels, prepareMapStructure,
  prepareSeededStructure, stemBoosts, structuralHits, subsystemCohesionDirs,
} from './map-v2-channels.mjs';
import { fusePhaseChannels } from './phase-fusion.mjs';
import { searchWithConceptMap, searchWithFeedback } from './prf.mjs';
import { CHANNEL_FAMILIES } from './cord-calibrate.mjs';
import { fuseQppChannels } from './qpp.mjs';
import { SHORT_REGIME_MAX_TERMS, resolveQueryTermWeights } from './query-terms.mjs';
import {
  COMMIT_DENSE_LEVER, COMMIT_KEYWORDS_LEVER, KEEP_LEAD_LEVER, isV3OrHigher, isV4OrHigher, resolveRetrievalLevers,
} from './retrieval-mode.mjs';
import { rerankWithSdm } from './sdm.mjs';
import { searchBmwBm25F } from './bmw-index.mjs';
import { nativeConceptualPartners, searchFtsBm25FBundle } from './store.mjs';
import { searchTranslationChannel } from './translation.mjs';
import { withReadScope } from './sqlite-read.mjs';
import { compatibleQueryVector, embedTaskQuery, rankByCosine } from './vectors.mjs';

export {
  couplingHits, prepareMapStructure, prepareSeededStructure,
  selectiveExpansionWeights, stemBoosts, structuralHits, subsystemCohesionDirs,
};

const LIMIT = 30;
const SEED_CAP = 12;
const CONFIDENT_LEADER_MARGIN = 0.30;
// The channels whose results may not take the lead, with the control that stands in for them.
const GUARDED_CHANNELS = new Set(['embedding', 'commit_dense', 'commit_keywords']);

/**
 * Whether v4 fusion pools the history families. Pooling only helps behind a confident lexical
 * leader; elsewhere the history channels are the best evidence available and damping them
 * cost recall.
 */
export function poolsHistoryFamilies(exactAnchor, top1Margin) {
  return exactAnchor || top1Margin >= CONFIDENT_LEADER_MARGIN;
}

/**
 * Whether query-term reweighting may replace the lexical list. The margin is the unweighted
 * one: measured on the reweighted list it could never protect the leader it is meant to guard.
 * A verbose query's raw margin is earned partly by its noise terms, so it is distilled whatever
 * the margin; gating it too cost v4 its verbose-body recall@10 superiority on the internal panel.
 */
export function reweightsQueryTerms(task, unweightedMargin) {
  return unweightedMargin < CONFIDENT_LEADER_MARGIN || fieldQueryTokenRoles(task).length > SHORT_REGIME_MAX_TERMS;
}
/**
 * Per-path sets of the query terms each document's fielded rows contain. Only query-term
 * membership is ever read, so a path's rows are split when a consumer asks for it, and only
 * the query terms are kept: the ranked candidates, not every row of the repository.
 */
export function queryTermMembership(rows, fields, queryTerms) {
  const rowsByPath = new Map();
  for (const r of rows) {
    const p = r.ref ?? r.path;
    if (!p) continue;
    const list = rowsByPath.get(p);
    if (list) list.push(r); else rowsByPath.set(p, [r]);
  }
  const sets = new Map();
  return {
    get(path) {
      let set = sets.get(path);
      if (set) return set;
      const list = rowsByPath.get(path);
      if (!list) return undefined;
      set = new Set();
      for (const r of list) {
        for (const f of fields) {
          if (!r[f]) continue;
          for (const t of r[f].split(' ')) if (t && queryTerms.has(t)) set.add(t);
        }
      }
      sets.set(path, set);
      return set;
    },
  };
}

const byScore = (a, b) => b.score - a.score || cmp(a.path, b.path);

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function rankMapV2(root, graph, task, options = {}) {
  return withReadScope(root, () => rankMapV2Scoped(root, graph, task, options));
}

async function rankMapV2Scoped(root, graph, task, {
  explain = false, queryVector = null, coupling = true, structure = null,
  exactOnly = false, feedbackEnabled = true, directional = true, includeTests = undefined,
  preloadedBundle = null, commitIr = false, commitRows = null, conceptMap = false, conceptRows = null,
  qppFusion = false, sdm = false, hitsWalk = false,
  retrieval = null, channels = null, outputLimit = null, top1Probability = null,
  grammarRows = null, calibration = undefined, ranker = undefined,
  embed = false, allowRemote = false, embedQuery = null, levers = null, v4Levers = null, onDense = null,
} = {}) {
  const twoStage = isV4OrHigher(retrieval);
  const explicitLevers = levers ?? v4Levers;
  const activeLevers = resolveRetrievalLevers(retrieval, explicitLevers);
  const leverOn = (name) => activeLevers.has(name);
  const stage1Limit = (key) => (leverOn('two-stage') ? STAGE1_CAPS[key] : LIMIT);
  const cleanCsr = graph.csrView && (graph.csrView.overlayAware || !graph._dirtyFiles) ? graph.csrView : null;
  const allPaths = cleanCsr
    ? { has: (p) => cleanCsr.hasPath(p), get size() { return cleanCsr.fileCount; }, [Symbol.iterator]: () => cleanCsr.paths[Symbol.iterator]() }
    : new Set(graph.files.map(({ path }) => path));
  const decisions = new Map();
  const decisionSource = cleanCsr
    ? cleanCsr.decisionEntries().map(([path, decision]) => ({ path, decision }))
    : graph.files;
  for (const file of decisionSource) {
    if (!file.decision) continue;
    try {
      const decision = typeof file.decision === 'string' ? JSON.parse(file.decision) : file.decision;
      if (decision?.key) decisions.set(file.path, decision);
    } catch {
      // A malformed cache fact is not evidence that an ordinary file is a decision.
    }
  }
  const isMeta = (path) => decisions.has(path) || isMetaDocPath(path);
  if (!task.trim()) {
    const nonTestPaths = new Set([...allPaths].filter((path) => includeTests === true || !isTestPath(path, root)));
    const structural = centrality(nonTestPaths, graph.edges);
    const ranked = structural.map((row) => ({ ...row, rank: row.score, resolver: 0 }));
    const evidence = explain ? explainRanks(ranked, [{ id: 'centrality', weight: 1, items: structural }], new Map()) : [];
    return { ranked, evidence, matched: 0, feedback: null };
  }
  // The encoder's cold start (tens to hundreds of ms) overlaps the lexical work below
  // instead of following it; the rejection is still delivered where the result is awaited.
  // Without explicit levers a request for embeddings uses both kinds of vector.
  const requested = explicitLevers === null ? null : new Set(explicitLevers);
  const fileDense = requested?.has('dense-calibrated') ?? true;
  const commitDense = requested?.has(COMMIT_DENSE_LEVER) ?? true;
  const shouldEmbed = isV3OrHigher(retrieval) && (fileDense || commitDense) && embed;
  const useFileVectors = Boolean((queryVector || (shouldEmbed && fileDense)) && graph.embeddings?.length > 0);
  const commitVectors = isV3OrHigher(retrieval) && commitDense && (queryVector || shouldEmbed)
    ? readCommitVectors(root, { embed: true })
    : Promise.resolve([]);
  const queryFor = () => (embedQuery
    ? embedQuery(task)
    : embedTaskQuery(root, task, { embed: true, allowRemote }));
  const queryEmbedding = !queryVector && shouldEmbed
    ? (useFileVectors ? queryFor() : commitVectors.then((commits) => (commits.length ? queryFor() : null)))
    : null;
  queryEmbedding?.catch(() => {});
  const fts = graph.nativeLexical ? undefined : graph.fieldedRows;
  const overlayRows = graph.nativeLexical ? (graph.fieldedRows ?? []) : [];
  const activeBm25Fields = leverOn('doc-expansion') ? BM25F_FIELDS : V3_BM25F_FIELDS;
  const preloadedMatches = graph.nativeLexical
    && preloadedBundle
    && Array.isArray(preloadedBundle.fields)
    && arraysEqual(preloadedBundle.fields, activeBm25Fields);
  const expectedBuild = graph.meta?.build ?? graph.basis?.index?.build ?? null;
  const expectedTree = graph.meta?.tree ?? graph.basis?.index?.tree ?? null;
  const bundle = preloadedMatches
    ? preloadedBundle
    : (graph.nativeLexical && preloadedBundle && Array.isArray(preloadedBundle.rows)
      ? {
        ...preloadedBundle,
        fields: activeBm25Fields,
        hits: scoreFtsBm25F(preloadedBundle.rows, task, { fields: activeBm25Fields, stats: preloadedBundle.stats }),
      }
      : await searchFtsBm25FBundle(root, task, {
        fts,
        fields: activeBm25Fields,
        expectedBuild,
        expectedTree,
      }));
  let original = bundle.hits;
  const entityRows = graph.nativeLexical || fts === undefined
    ? (overlayRows.length ? [...bundle.rows, ...overlayRows] : bundle.rows)
    : fts;
  const entityCsr = graph.csrView && (graph.csrView.overlayAware || !graph._dirtySymbols) ? graph.csrView : null;
  const entities = exactOnly
    ? exactEntityCandidates(task, entityCsr ? { files: cleanCsr ? [] : graph.files, csrView: entityCsr } : graph)
    : await searchEntityCandidates(root, task, {
      files: cleanCsr ? undefined : graph.files,
      symbols: entityCsr ? undefined : graph.symbols,
      csrView: entityCsr,
      fts: entityRows,
      stats: bundle.stats,
      fields: activeBm25Fields,
      _sqliteSynced: graph._sqliteSynced,
      _dirtyPathSet: graph._dirtyPathSet,
      _overlayFiles: graph._overlayFiles,
      _overlaySymbols: graph._overlaySymbols,
      expectedBuild,
      expectedTree,
    });
  const explicitTestAnchor = entities.candidates.some(({ tier, path }) => tier === 1 && isTestPath(path, root));
  const intent = inferRetrievalIntent(task, { includeTests: includeTests === true || explicitTestAnchor });
  const allowTests = includeTests !== undefined ? Boolean(includeTests) : (intent === 'tests' || explicitTestAnchor);
  const allowPath = allowTests
    ? (path) => allPaths.has(path)
    : (path) => allPaths.has(path) && !isTestPath(path, root);
  const paths = { has: allowPath, size: allPaths.size };

  const stems = stemBoosts(task, allPaths, allowPath, {
    excludeMetaDocs: intent !== 'docs',
    isMetaDoc: isMeta,
    limit: stage1Limit('stem'),
  });
  const fileGraphAllow = intent === 'docs'
    ? allowPath
    : (path) => allowPath(path) && !isMeta(path);
  const useFileGraphCsr = Boolean(graph.csrView && (graph.csrView.overlayAware || (!graph._dirtyEdges && !graph._dirtySymbols)));
  const fileGraph = rankByFileGraph({
    files: useFileGraphCsr ? [] : graph.files,
    edges: useFileGraphCsr ? [] : graph.edges,
    symbols: useFileGraphCsr ? [] : graph.symbols,
    task,
    allowPath: fileGraphAllow,
    limit: stage1Limit('resolver'),
    csrView: useFileGraphCsr ? graph.csrView : null,
  });
  const changed = new Set(overlayRows.map(({ ref }) => ref));
  const valid = ({ path }) => allowPath(path) && !changed.has(path);
  const rankingOf = (hits) => (graph.nativeLexical ? hits.filter(valid) : hits.filter(({ path }) => allowPath(path)));
  const feedbackOf = (ranked) => {
    const nonMeta = intent === 'docs' ? ranked : ranked.filter(({ path }) => !isMeta(path));
    return nonMeta.length ? nonMeta : ranked;
  };
  // Whether to reweight is decided on the unweighted list, the one v3 would serve.
  const unweightedMargin = computeTop1Margin(feedbackOf(rankingOf(original)));
  const queryWeightInfo = leverOn('query-terms') && reweightsQueryTerms(task, unweightedMargin)
    ? await resolveQueryTermWeights(root, task, {
      stats: bundle.stats,
      symbols: graph.csrView && (graph.csrView.overlayAware || !graph._dirtySymbols) ? null : graph.symbols,
      csrView: graph.csrView && (graph.csrView.overlayAware || !graph._dirtySymbols) ? graph.csrView : null,
      native: Boolean(graph.nativeLexical),
    })
    : null;
  const termWeights = queryWeightInfo?.weights?.size && (queryWeightInfo.weights.pruned?.size > 0 || [...queryWeightInfo.weights.values()].some((w) => w !== 1))
    ? queryWeightInfo.weights
    : null;
  if (termWeights) {
    if (typeof bundle.rescore === 'function') {
      original = (await bundle.rescore(termWeights, 160)).hits;
    } else if (bundle.fromBmw && root) {
      const rescored = await searchBmwBm25F(root, task, {
        fields: activeBm25Fields, stats: bundle.stats, termWeights, limit: 160,
        expectedBuild, expectedTree, hydrateRows: false,
      });
      if (rescored) original = rescored.hits;
    } else if (Array.isArray(bundle.rows) && bundle.rows.length) {
      original = scoreFtsBm25F(bundle.rows, task, { fields: activeBm25Fields, stats: bundle.stats, termWeights });
    }
  }
  const ranking = rankingOf(original);
  const feedbackInput = feedbackOf(ranking);
  // One margin per query, on the bm25f list served, over non-meta documents: the guard, CCAE,
  // selective expansion and family pooling all read it, so "0.30" names one threshold on one list.
  // It equals the unweighted margin whenever the gate kept the list; measuring a reweighted verbose
  // list on its unweighted margin cost recall@10 on the internal verbose-body stratum.
  const top1Margin = termWeights ? computeTop1Margin(feedbackInput) : unweightedMargin;
  const hasScope = /^[a-z]+\([^)]+\):/i.test(String(task ?? '').trim());
  const topLexPaths = new Set(feedbackInput.slice(0, 5).map(({ path }) => path));
  const directLexMatch = (hasScope && stems.length > 0) || (topLexPaths.size > 0 && (
    stems.slice(0, 5).some(({ path }) => topLexPaths.has(path))
    || fileGraph.resolver.slice(0, 5).some(({ path }) => topLexPaths.has(path))
  ));
  const exactAnchor = hasExactAnchor(entities.anchors);
  const bareSymbolQuery = entities.anchors.size > 0 && fieldQueryTerms(task).length <= 1;
  const useCcae = leverOn('ccae');
  const expansionSchedule = !useCcae && leverOn('selective-expansion')
    ? selectiveExpansionWeights(lexicalNqc(feedbackInput), {
      top1Probability,
      top1Margin,
      hasScope,
      directLexMatch,
    })
    : null;
  const expansionScoring = { scorer: twoStage ? 'bmw' : 'fts', expectedBuild, expectedTree };
  const feedback = useCcae
    ? { ranking, reason: 'ccae', expansion: [] }
    : (leverOn('selective-expansion')
      ? (feedbackEnabled && !exactOnly && !exactAnchor && expansionSchedule.prfWeight > 0
        ? await searchWithFeedback(root, task, {
          ranking: feedbackInput,
          graph,
          anchors: entities.anchors,
          fts,
          fields: activeBm25Fields,
          expansionWeight: expansionSchedule.prfWeight,
          ...expansionScoring,
        })
        : {
          ranking,
          reason: exactAnchor ? 'exact-anchor' : (!feedbackEnabled ? 'disabled' : 'confident-top1'),
          expansion: [],
        })
      : (feedbackEnabled && !directLexMatch
        ? await searchWithFeedback(root, task, {
          ranking: feedbackInput, graph, anchors: entities.anchors, fts, ...expansionScoring,
        })
        : { ranking, reason: directLexMatch ? 'direct-lexical' : 'disabled', expansion: [] }));
  const conceptEligible = !useCcae && (leverOn('selective-expansion')
    ? (conceptMap && !exactOnly && !bareSymbolQuery && !exactAnchor && expansionSchedule.conceptWeight > 0)
    : (conceptMap
      && !exactOnly
      && !hasScope
      && !directLexMatch
      && !bareSymbolQuery
      && !exactAnchor
      && (feedbackInput.length === 0 || lexicalNqc(feedbackInput) < 0.75)));
  const conceptResult = conceptEligible
    ? await searchWithConceptMap(root, task, {
      ranking: feedback.ranking,
      fts,
      conceptRows,
      fields: activeBm25Fields,
      ...expansionScoring,
      ...(leverOn('selective-expansion') ? { expansionWeight: expansionSchedule.conceptWeight } : {}),
    })
    : { ranking: feedback.ranking, conceptExpansions: [] };
  const effectiveFeedback = conceptResult.conceptExpansions.length
    ? { ...feedback, ranking: conceptResult.ranking, conceptExpansions: conceptResult.conceptExpansions }
    : { ...feedback, conceptExpansions: [] };
  const exact = entities.candidates.filter(({ tier, path }) => tier <= 2 && allowPath(path));
  const matched = new Set(entities.candidates.filter(({ tier, path }) => tier <= 3 && allowPath(path)).map(({ path }) => path));
  const phrases = new Map(entities.candidates.map(({ path, phrase, components }) => [path, { phrase, score: components.proximity }]));
  const primary = effectiveFeedback.ranking.filter(valid);
  const local = scoreFtsBm25F(overlayRows, task, { fields: activeBm25Fields, ...(termWeights ? { termWeights } : {}) }).filter(({ path }) => allowPath(path));
  const weightedRaw = [primary, local].flatMap((rows) =>
    rows.map((row) => {
      const prior = kindPriorFor(row.path, intent, isTestPath(row.path, root), decisions.get(row.path));
      return { row, prior, weighted: row.score * prior };
    }));
  const globalHigh = Math.max(
    ...weightedRaw.map(({ weighted }) => weighted),
    1e-9,
  );
  const baseLexical = weightedRaw.map(({ row, prior, weighted }) => {
    const phraseBonus = Math.min(0.20, (phrases.get(row.path)?.score ?? 0) * (0.20 / 0.75)) * prior;
    return {
      ...row,
      score: ((weighted / globalHigh) * prior) + phraseBonus,
      phrase: phrases.get(row.path)?.phrase ?? [],
    };
  }).sort(byScore).slice(0, stage1Limit('bm25f'));
  const lexical = sdm
    ? rerankWithSdm(baseLexical, entityRows ?? overlayRows, task, { topK: 32, ...(termWeights ? { termWeights } : {}) })
    : baseLexical;
  const edgeCochange = graph.csrView && (graph.csrView.overlayAware || !graph._dirtyEdges) && !graph.csrView.hasEdgeKind('cochange')
    ? []
    : graph.edges.filter(({ kind }) => kind === 'cochange');
  const changes = [...(graph.cochange ?? []), ...edgeCochange].sort((a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst));
  const tier1 = exact.filter(({ tier: value }) => value === 1);
  const tier2 = exact.filter(({ tier: value }) => value === 2);
  const nonMeta = (rows) => {
    const kept = rows.filter(({ path }) => !isMeta(path));
    return kept.length ? kept : rows;
  };
  const couplingAnchors = nonMeta(exact.length ? exact : lexical);
  const couplingSources = new Set(couplingAnchors.slice(0, 3).map(({ path }) => path));
  const nativePartnersPromise = coupling && graph.nativeLexical && couplingSources.size
    ? (cleanCsr?.hasConceptualNeighbors
      ? Promise.resolve(cleanCsr.conceptualPartners(couplingSources, { limit: 60 }))
      : nativeConceptualPartners(root, couplingSources))
    : null;
  const useCommitSeeds = leverOn('commit-walk') || leverOn('hyper-walk');
  const commitIrPromise = commitIr
    ? (useCommitSeeds
      ? searchCommitIrWithSeeds(root, task, { rows: commitRows, allowPath, limit: stage1Limit('commit_ir') })
      : searchCommitIr(root, task, { rows: commitRows, allowPath, limit: stage1Limit('commit_ir') }))
    : null;
  const keywordControlPromise = requested?.has(COMMIT_KEYWORDS_LEVER)
    ? searchCommitIr(root, task, { rows: commitRows, allowPath, limit: COMMIT_DENSE_LIMIT })
    : null;
  const translationPromise = leverOn('translation')
    ? searchTranslationChannel(root, task, {
      bm25fCandidates: lexical,
      allowPath,
      limit: stage1Limit('translation'),
      termWeights,
      intent,
      kindPriorFn: kindPriorFor,
      isTestFn: (p) => isTestPath(p, root),
      decisions,
      ...(queryWeightInfo?.translationRows ? { modelRows: queryWeightInfo.translationRows } : {}),
      ...(graph.nativeLexical ? {} : { rows: entityRows ?? overlayRows }),
    })
    : null;
  const codeLsaPromise = leverOn('code-lsa')
    ? searchCodeLsa(root, task, {
      expectedBuild: graph.csrView?.meta?.build ?? null,
      queryWeights: termWeights,
      allowPath,
      limit: stage1Limit('code_lsa'),
      intent,
      kindPriorFn: kindPriorFor,
      isMeta,
      isTestFn: (p) => isTestPath(p, root),
      decisions,
    })
    : null;
  const useHyperWalk = leverOn('hyper-walk');
  const commitWalkPromise = useHyperWalk
    ? Promise.all([
      commitIrPromise ?? Promise.resolve({ seeds: [] }),
      translationPromise ?? Promise.resolve([]),
      codeLsaPromise ?? Promise.resolve([]),
    ]).then(([{ seeds = [] }, transHits, lsaHits]) => {
      const semanticSeeds = [...transHits, ...lsaHits];
      return seeds.length || lexical.length || semanticSeeds.length
        ? searchHyperWalk(root, task, {
          seeds,
          lexicalSeeds: lexical,
          semanticSeeds,
          expectedBuild: graph.csrView?.meta?.build ?? null,
          allowPath,
          limit: stage1Limit('commit_walk'),
          intent,
          isMeta,
        })
        : [];
    })
    : (leverOn('commit-walk') && commitIr
      ? commitIrPromise.then(({ seeds }) => (seeds.length
        ? searchCommitWalk(root, task, {
          seeds,
          expectedBuild: graph.csrView?.meta?.build ?? null,
          allowPath,
          limit: stage1Limit('commit_walk'),
        })
        : []))
      : null);
  const needGrammar = leverOn('change-grammar') && !Array.isArray(grammarRows);
  const needCalibration = leverOn('calibrated-fusion') && calibration === undefined;
  const needRanker = (leverOn('gam-ranker') || leverOn('res-lambda-gam') || leverOn('phase-fusion')) && ranker === undefined;
  const supportMode = retrieval === 'v5' ? 'v5' : 'v4';
  const supportBatchPromise = (needGrammar || needCalibration || needRanker)
    ? readRankerSupportBatch(root, { needGrammar, needCalibration, needRanker, mode: supportMode })
    : Promise.resolve({ grammar: [], calibration: null, ranker: null });
  const hitsPromise = hitsWalk
    ? (graph.hits ? Promise.resolve(graph.hits) : readFileHits(root))
    : null;
  const seedPaths = new Set([
    ...exact.slice(0, SEED_CAP).map(({ path }) => path),
    ...lexical.slice(0, SEED_CAP).map(({ path }) => path),
  ]);
  const mapStructure = directional
    ? (structure ?? prepareSeededStructure(graph, seedPaths))
    : null;
  const [nativePartners, commitIrResult, rawCommitWalkHits, translationHits, codeLsaHits, rawHits, supportBatch] = await Promise.all([
    nativePartnersPromise ?? Promise.resolve(null),
    commitIrPromise ?? Promise.resolve(useCommitSeeds ? { hits: [], seeds: [] } : []),
    commitWalkPromise ?? Promise.resolve([]),
    translationPromise ?? Promise.resolve([]),
    codeLsaPromise ?? Promise.resolve([]),
    hitsPromise ?? Promise.resolve(null),
    supportBatchPromise,
  ]);
  const loadedGrammar = Array.isArray(grammarRows) ? grammarRows : supportBatch.grammar;
  const loadedCalibration = calibration !== undefined ? calibration : supportBatch.calibration;
  const loadedRanker = ranker !== undefined ? ranker : supportBatch.ranker;
  const commitHits = Array.isArray(commitIrResult) ? commitIrResult : (commitIrResult?.hits ?? []);
  let hitsMap = rawHits;
  if (hitsWalk && (!hitsMap || !hitsMap.size) && (cleanCsr ? cleanCsr.fileCount : graph.files?.length)) {
    hitsMap = computeHitsScores(graph.files, graph.edges ?? [], { root });
  }
  const walkIntent = hitsWalk
    ? (/\b(?:wiring|wire|entrypoint|dispatch(?:er)?|command|registry|route)\b/i.test(task) ? 'wiring' : classifyTask(task).kind)
    : 'default';
  const cohesionDirs = hitsWalk ? subsystemCohesionDirs(cleanCsr ? cleanCsr.paths : (graph.files ?? []), exact.length ? exact : lexical) : null;
  const tier1Paths = new Set(tier1.map(({ path }) => path));
  const effectiveLexical = hitsWalk && hitsMap && walkIntent === 'bugfix'
    ? lexical.map((row) => (hitsMap.get(row.path)?.barrel && !tier1Paths.has(row.path)
      ? { ...row, score: row.score * 0.25 }
      : row)).sort(byScore)
    : lexical;
  const directionalHits = directional
    ? structuralHits(mapStructure, paths, exact, effectiveLexical, hitsWalk ? { hits: hitsMap, intent: walkIntent, cohesionDirs } : {}, stage1Limit('directional'))
    : [];
  const couplingList = coupling
    ? couplingHits(fts ?? overlayRows, changes, couplingAnchors, paths, nativePartners, stage1Limit('coupling'))
    : [];
  const effectiveQueryVector = queryVector ?? await queryEmbedding;
  const commits = await commitVectors;
  const commitDenseHits = effectiveQueryVector && commits.length
    ? scoreCommitDense(commits, effectiveQueryVector, { allowPath })
    : [];
  const keywordControlHits = (await keywordControlPromise) ?? [];
  const embeddingHits = effectiveQueryVector && useFileVectors
    ? rankByCosine(graph.embeddings, effectiveQueryVector, {
      limit: stage1Limit('embedding'), accept: (path) => paths.has(path),
    })
    : [];
  const embeddingConfidence = retrieval === 'v3' ? undefined : denseConfidence(embeddingHits);
  const ccaeResult = useCcae
    ? (feedbackEnabled && !exactOnly && !exactAnchor && !hasScope && !directLexMatch
      ? await runCcaeExpansion(root, task, {
        bm25fHits: effectiveLexical,
        entityHits: exact,
        commitIrHits: commitHits,
        commitWalkHits: rawCommitWalkHits,
        translationHits,
        codeLsaHits,
        allFtsRows: graph.nativeLexical ? null : (entityRows ?? overlayRows),
        stats: bundle.stats,
        allowPath,
        native: Boolean(graph.nativeLexical),
        exactAnchor,
        hasScope,
        directLexMatch,
        top1Margin,
        intent,
        isMeta,
      })
      : { hits: [], ccaeAnchors: [], ccaeTerms: [], cLex: 1, weight: 0, mode: 'none', blocked: 'lexical-anchors' })
    : null;
  const historical = twoStage
    ? guardHistoricalHits({
      exactAnchor, top1Margin, tier1, lexical: effectiveLexical, commitHits, translationHits, intent,
    })
    : { commitHits, translationHits, guardedDocPaths: new Set() };
  const commitWalkHits = useHyperWalk && historical.guardedDocPaths.size
    ? rawCommitWalkHits.filter(({ path }) => !historical.guardedDocPaths.has(path))
    : rawCommitWalkHits;
  const stemWeight = hasScope ? 1.6 : 0.70;
  let lists;
  let stage1Count = null;
  if (leverOn('two-stage') || leverOn('translation') || leverOn('commit-walk') || leverOn('hyper-walk') || leverOn('code-lsa') || useCcae) {
    const registry = Array.isArray(channels) ? buildV4ChannelRegistry(channels) : (channels ?? buildV4ChannelRegistry());
    const evaluated = await registry.evaluate({
      root,
      graph,
      task,
      intent,
      hasScope,
      exactAnchor,
      directLexMatch,
      top1Margin,
      tier1,
      tier2,
      exact,
      effectiveLexical,
      ccaeHits: ccaeResult?.hits ?? [],
      ccaeWeight: ccaeResult?.weight ?? 0,
      stems,
      fileGraph,
      directional,
      directionalHits,
      ...historical,
      commitDenseHits,
      commitWalkHits,
      codeLsaHits,
      couplingHits: couplingList,
      embeddingHits,
      embeddingConfidence,
      paths,
      matched,
      allowPath,
      isMeta,
    });
    lists = evaluated.lists;
    stage1Count = evaluated.stage1Pool.size;
  } else {
    lists = [
      { id: 'entity', qppId: 'entity', weight: 3, items: tier1 },
      ...(tier2.length ? [{ id: 'entity', qppId: tier1.length ? 'entity_tier2' : 'entity', weight: 0.35, items: tier2 }] : []),
      { id: 'bm25f', weight: 2.35, items: effectiveLexical },
      ...(stems.length ? [{ id: 'stem', weight: stemWeight, items: stems }] : []),
      ...(fileGraph.resolver.length ? [{ id: 'resolver', weight: 0.65, items: fileGraph.resolver }] : []),
      ...(directional && fileGraph.pagerank.length ? [{ id: 'pagerank', weight: 0.30, maxPhi: 1.0, items: fileGraph.pagerank }] : []),
      {
        id: 'directional',
        weight: 0.9,
        maxPhi: 1.0,
        items: directionalHits,
      },
      ...(historical.commitHits.length ? [{ id: 'commit_ir', weight: 0.70, items: historical.commitHits }] : []),
      { id: 'coupling', weight: 0.15, maxPhi: 1.0, items: couplingList },
    ];
    if (embeddingHits.length) {
      lists.push({ id: 'embedding', weight: 1.5, items: embeddingHits });
    }
    if (commitDenseHits.length) {
      lists.push({ id: 'commit_dense', weight: 0.70, maxPhi: 1.25, items: commitDenseHits });
    }
    if (keywordControlHits.length) {
      lists.push({ id: 'commit_keywords', weight: 0.70, maxPhi: 1.25, items: keywordControlHits });
    }
  }
  if (lists.every(({ items }) => items.length === 0)) {
    const allowedSet = allowTests ? allPaths : new Set([...allPaths].filter(allowPath));
    lists.push({ id: 'centrality', weight: 1, items: centrality(allowedSet, graph.edges) });
  }
  const tier = new Map(exact.map(({ path, tier: value }) => [path, value]));
  const usePhaseFusion = leverOn('phase-fusion');
  const poolHistory = twoStage && leverOn('family-pooling') && poolsHistoryFamilies(exactAnchor, top1Margin);
  const calState = !usePhaseFusion && leverOn('calibrated-fusion') && loadedCalibration?.adopted ? loadedCalibration : null;
  // An adopted calibration blends the QPP baseline at 70% with learned log-odds that already
  // weigh the lexical leader, so its baseline pools on every query: on the synthetic composite
  // and vocabulary-gap strata the confident-leader rule left the history channels outvoting gold.
  const fuseCalibrated = (calLists) => fuseCalibratedChannels(calLists, calState.model, {
    adopted: true, families: twoStage && leverOn('family-pooling') ? CHANNEL_FAMILIES : null,
  });
  const calibrated = calState ? fuseCalibrated(lists) : null;
  const fuseLists = (fusedLists) => (usePhaseFusion
    ? fusePhaseChannels(fusedLists, { familyWeights: loadedRanker?.familyWeights ?? loadedRanker?.adoption?.familyWeights ?? null })
    : (qppFusion ? fuseQppChannels(fusedLists, poolHistory ? { families: CHANNEL_FAMILIES } : {}) : { ranked: fuseChannels(fusedLists), qpp: null }));
  const fusion = !usePhaseFusion && calibrated?.adopted ? { ranked: calibrated.ranked, qpp: null } : fuseLists(lists);
  if (embeddingConfidence !== undefined && lists.some(({ id }) => id === 'embedding')) {
    const withoutDense = lists.filter(({ id }) => id !== 'embedding');
    if (withoutDense.length) fusion.ranked = guardDenseTop1(fusion.ranked, (calibrated?.adopted ? fuseCalibrated(withoutDense) : fuseLists(withoutDense)).ranked, embeddingConfidence);
  }
  const exactFirst = tierFirst((row) => tier.get(row.path) === 1);
  let sorted = fusion.ranked.map((row) => ({ ...row, resolver: Number(matched.has(row.path)) })).sort(exactFirst);
  if (commitDenseHits.length || (keywordControlHits.length && requested.has(KEEP_LEAD_LEVER))) {
    const unguarded = lists.filter(({ id }) => !GUARDED_CHANNELS.has(id));
    if (unguarded.length) {
      const sparse = calibrated?.adopted ? fuseCalibrated(unguarded) : fuseLists(unguarded);
      sorted = guardCommitDenseTop1(sorted, [...sparse.ranked].sort(exactFirst));
    }
  }
  let docTokensByPath = null;
  let qTerms = null;
  let qTokenList = null;
  const useGam = leverOn('gam-ranker') || leverOn('res-lambda-gam');
  const useDiversify = leverOn('diversify') || leverOn('vrisker');
  if (useGam || useDiversify) {
    qTokenList = fieldQueryTerms(task);
    qTerms = new Set(qTokenList);
    docTokensByPath = queryTermMembership(entityRows ?? overlayRows ?? [], activeBm25Fields, qTerms);
  }
  if (useGam && loadedRanker?.adopted && loadedRanker?.model) {
    const preCompletions = loadedGrammar.length > 0
      ? completeChangeSet(sorted, loadedGrammar, allPaths, { allowTarget: allowPath, topN: 3, intent, isMeta })
      : [];
    const grammarConfMap = preCompletions.length
      ? new Map(preCompletions.map((c) => [c.path, c.confidence]))
      : null;
    sorted = applyGamRanker(sorted, {
      rankerModel: loadedRanker.model,
      eta: loadedRanker.adoption?.eta ?? 1,
      lists,
      phaseContribs: fusion.phaseContribs ?? null,
      entities,
      grammarConfMap,
      recencyMap: loadedRanker.recencyMap ?? null,
      commitCountMap: loadedRanker.commitCountMap ?? null,
      qTermsCount: qTokenList.length,
      docTokensByPath,
      queryTerms: qTokenList,
      termWeights: queryWeightInfo?.weights ?? null,
      decisions,
      intent,
      root,
      kindPriorFn: kindPriorFor,
    }).sort(exactFirst);
  }
  const completionResult = leverOn('change-grammar') && loadedGrammar.length > 0
    ? applySetCompletion(
      sorted,
      completeChangeSet(sorted, loadedGrammar, allPaths, { allowTarget: allowPath, topN: 3, intent, isMeta }),
      { protectedHead: 3, intent, isMeta },
    )
    : { ranked: sorted, applied: [] };
  const useVrisker = leverOn('vrisker');
  const useXquad = !useVrisker && leverOn('diversify');
  const diversifyResult = useVrisker
    ? diversifyRankedList(completionResult.ranked, {
      protectedHead: 8,
      queryTerms: [...(qTerms ?? [])],
      termWeights,
      docTokensByPath,
      lists,
      intent,
      isMeta,
    })
    : (useXquad
      ? diversifyXquad(completionResult.ranked, {
        queryTerms: [...(qTerms ?? [])],
        termWeights,
        docTokensByPath,
        lists,
        intent,
        isMeta,
      })
      : { ranked: completionResult.ranked, diversified: [] });
  // CORD reads these two from a row when no probability is attached. v3 rows stay as they are,
  // so v3 output is untouched.
  const tier1Anchored = twoStage ? new Set(tier1.map(({ path }) => path)) : null;
  const bm25fScores = new Map();
  if (twoStage) {
    for (const { id, items } of lists) {
      if (id !== 'bm25f') continue;
      for (const { path, score } of items) if (!bm25fScores.has(path)) bm25fScores.set(path, score ?? 0);
    }
  }
  const ranked = (leverOn('two-stage')
    ? diversifyResult.ranked.slice(0, outputLimit ?? STAGE1_CAPS.output)
    : diversifyResult.ranked).map((row) => {
    const out = twoStage
      ? { ...row, tier1Anchor: tier1Anchored.has(row.path), bm25fScore: bm25fScores.get(row.path) ?? 0 }
      : row;
    if (!twoStage || !calibrated?.contributions) return out;
    const contrib = calibrated.contributions.get(row.path);
    return contrib ? { ...out, prob: contrib.prob } : out;
  });
  const evidence = explain
    ? explainRanks(
      ranked,
      lists,
      matchedFields(entityRows ?? overlayRows, task, new Set(ranked.map(({ path }) => path)), activeBm25Fields),
      effectiveFeedback,
      fusion.qpp,
      activeBm25Fields,
      fusion.phaseContribs ?? null,
    )
    : [];
  if (explain && calibrated?.contributions) {
    for (const entry of evidence) {
      const contrib = calibrated.contributions.get(entry.path);
      if (!contrib) continue;
      entry.calibratedProbability = contrib.prob;
      entry.natsExplain = formatChannelNatsExplain(contrib);
      for (const [id, info] of Object.entries(contrib.channels)) {
        if (entry.channels[id]) entry.channels[id].nats = info.nats;
      }
    }
  }
  if (explain && useGam && loadedRanker?.adopted) {
    const byPath = new Map(sorted.map((item) => [item.path, item]));
    for (const entry of evidence) {
      const row = byPath.get(entry.path);
      if (!row || !row.gamContribs) continue;
      entry.baseScore = row.baseScore;
      entry.residualDelta = row.residualDelta;
      entry.eta = row.eta;
      entry.gamScore = row.gamScore;
      entry.gamContribs = row.gamContribs;
    }
  }
  if (explain && completionResult.applied.length > 0) {
    const byPath = new Map(completionResult.applied.map((item) => [item.path, item]));
    for (const entry of evidence) {
      const comp = byPath.get(entry.path);
      if (comp) entry.channels.change_grammar = comp;
    }
  }
  if (onDense) {
    onDense({
      attempted: Boolean(shouldEmbed && (useFileVectors || commits.length)),
      dimensions: (compatibleQueryVector(graph.embeddings, effectiveQueryVector)
        ?? compatibleQueryVector(commits, effectiveQueryVector))?.length ?? null,
      hits: embeddingHits.length,
      // A measured query can leave dense out of fusion: zero confidence weighs it at zero (dev:ADR-304).
      gated: embeddingConfidence === 0 && embeddingHits.length > 0,
      candidates: lists.find(({ id }) => id === 'embedding')?.items.length ?? 0,
      contributions: evidence.slice(0, 10).flatMap(({ path, channels: rowChannels }) => {
        const channel = rowChannels.embedding;
        return channel ? [{ path, score: channel.nats ?? channel.contrib ?? channel.score ?? null }] : [];
      }),
    });
  }
  const fused = explain
    ? fusedContributions(ranked, { phaseContribs: fusion.phaseContribs ?? null, calibrated, qppContribs: fusion.contribs ?? null })
    : null;
  return {
    ranked,
    matched: matched.size,
    ...(stage1Count !== null ? { stage1Count } : {}),
    evidence,
    ...(fused ? { fused } : {}),
    ...(fusion.qpp ? { qpp: fusion.qpp } : {}),
    feedback: {
      reason: effectiveFeedback.reason,
      expansion: effectiveFeedback.expansion,
      conceptExpansions: effectiveFeedback.conceptExpansions,
      ...(expansionSchedule ? { selective: expansionSchedule } : {}),
      ...(queryWeightInfo?.distillation ? { queryDistillation: queryWeightInfo.distillation } : {}),
      ...(ccaeResult ? {
        ccaeAnchors: ccaeResult.ccaeAnchors,
        ccaeTerms: ccaeResult.ccaeTerms,
        ccaeMode: ccaeResult.mode,
        ccaeWeight: ccaeResult.hits.length ? ccaeResult.weight : 0,
        ...(ccaeResult.blocked ? { ccaeBlocked: ccaeResult.blocked } : {}),
      } : {}),
      ...(completionResult.applied.length ? { setCompletion: completionResult.applied } : {}),
    },
  };
}
