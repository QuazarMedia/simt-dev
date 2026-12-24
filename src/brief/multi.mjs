import { parsePathList } from '../argv.mjs';
import { lessonScopes } from '../commands/why.mjs';
import { selectDecisions } from '../decisions/select.mjs';
import { loadRegistry } from '../graph/load.mjs';
import { instantiateRule, readChangeGrammar } from '../index/change-grammar.mjs';
import { scopeHits } from '../index/govern.mjs';
import { loadLiveGraph } from '../index/live.mjs';
import { rankMapV2 } from '../index/map-v2.mjs';
import { namedSource, testEdges, testsFor } from '../index/tests.mjs';
import { isV3OrHigher, resolveRetrievalLevers } from '../index/retrieval-mode.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { commandCard } from '../kernel/card.mjs';
import { readCachedFingerprint } from '../resolve/fingerprint-cache.mjs';
import { rankSkills } from '../resolve/resolve.mjs';
import { tokenize } from '../text/tokens.mjs';
import { cmp } from '../util/sort.mjs';
import { bindSubtaskAnchors } from './anchors.mjs';
import { conformalPredictionSet, readConformalState } from './conformal.mjs';
import { detailCommands, drillFooter, subtaskCoverage } from './drilldown.mjs';
import { classifySubtaskIntents, isConfigPath, isDocPath, subtaskCommands } from './kind.mjs';
import { keptSections } from './packet.mjs';
import { clusterSubtasks, orderSubtasks, subtaskLanes } from './plan-graph.mjs';
import { buildCompactPacket, compactScopedFileLine, compactTestLine, symbolEntrypoints, taggedLine } from './render.mjs';
import { resolveLiveScopes, selectFileScopes } from './scopes.mjs';
import { applySeenWeights, loadSeenState, saveSeenLedger } from './session.mjs';

const TOP_FILES = 3;
const POOL_FILES = 8;
const MIN_GRAMMAR_CONFIDENCE = 0.55;
const MIN_GRAMMAR_LIFT = 3.0;
const MIN_GRAMMAR_SUPPORT = 3;
const HUB_DISCOUNT_ALPHA = 0.35;
const HUB_QUERY_STOPWORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'the', 'to', 'with',
  'add', 'change', 'check', 'code', 'create', 'delete', 'disable', 'doc', 'docs', 'enable', 'ensure',
  'file', 'files', 'fix', 'function', 'handle', 'implement', 'improve', 'make', 'module', 'prevent',
  'refactor', 'remove', 'support', 'test', 'tests', 'update', 'use', 'verify', 'write',
]);

function compact(value, limit) {
  const text = String(value).replace(/\s+/gu, ' ').trim();
  if (Buffer.byteLength(text) <= limit) return text;
  let used = 3;
  let prefix = '';
  for (const point of text) {
    used += Buffer.byteLength(point);
    if (used > limit) break;
    prefix += point;
  }
  return prefix.trimEnd() + '…';
}

function candidatePool(section, tagged) {
  const pool = new Map();
  return {
    add(facet, key, render, id, score = 1, hard = false, variants = null) {
      if (section !== null && section !== facet) return;
      const identity = JSON.stringify([facet, key]);
      const row = pool.get(identity) ?? { rawKey: key, render, variants, facet, relevance: new Map(), hard: false };
      row.hard ||= hard;
      if (variants && !row.variants) row.variants = variants;
      row.relevance.set(id, Math.max(score, row.relevance.get(id) ?? 0));
      pool.set(identity, row);
    },
    items() {
      return [...pool].map(([id, row], order) => {
        const subtaskIds = [...row.relevance.keys()].filter((value) => value !== 0).sort((a, b) => a - b);
        const ids = tagged ? subtaskIds : [];
        const text = typeof row.render === 'function' ? row.render(ids) : taggedLine(row.render, ids);
        const variants = typeof row.variants === 'function' ? row.variants(ids) : row.variants;
        const path = (row.facet === 'FILES' || row.facet === 'TESTS') ? row.rawKey : null;
        return {
          id, order, section: row.facet, text, subtaskIds,
          key: `${row.facet}:${row.rawKey}`,
          ...(path ? { path } : {}),
          ...(Array.isArray(variants) ? { variants } : {}),
          priority: row.hard ? 'hard' : 'soft',
          relevance: [...row.relevance].map(([subtask, score]) => ({ subtask, score })),
          why: ['evidence for the named subtasks'],
        };
      });
    },
  };
}

function classifyArtifactRole(query) {
  const text = String(query ?? '');
  if (/\b(?:add|write|update|fix)?\s*(?:regression\s+|unit\s+|integration\s+)?tests?\b|\btest\s+coverage\b|\bspec\b/iu.test(text)) {
    return 'tests';
  }
  if (/\b(?:config|configuration|settings?|json|yaml|toml)\b/iu.test(text)) {
    return 'config';
  }
  if (/\b(?:doc|docs|document|documentation|guide|readme|changelog)\b/iu.test(text)) {
    return 'docs';
  }
  return 'code';
}

function stemOf(path) {
  const base = (path.split('/').pop() ?? '').toLowerCase();
  return base.replace(/(?:\.(?:test|spec))?\.[^.]+$/u, '').replace(/(?:_test|_spec)$/u, '');
}

function buildTestLookup(graph, root, rawPaths, fileSet) {
  const csrView = graph.csrView && (graph.csrView.overlayAware || (!graph._dirtyFiles && !graph._dirtyBinding)) ? graph.csrView : null;
  let edges;
  let testPaths;
  if (csrView) {
    const byKey = new Map();
    const addEdge = (src, dst) => {
      const key = `${src}\0${dst}`;
      if (!byKey.has(key)) byKey.set(key, { src, dst, kind: 'test', weight: 1 });
    };
    const isTest = (p) => isTestPath(p, root);
    const res = csrView.testImportEdges(isTest);
    testPaths = res.testPaths;
    for (const { src, dst } of res.edges) addEdge(src, dst);
    for (const p of testPaths) {
      const src = namedSource(p, fileSet);
      if (src) addEdge(p, src);
    }
    edges = [...byKey.values()].sort((a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst));
  } else {
    edges = testEdges({ files: rawPaths, imports: graph.edges }, { root });
    testPaths = rawPaths.filter((p) => isTestPath(p, root));
  }
  const directBySource = new Map();
  for (const edge of edges) {
    if (edge.kind !== 'test') continue;
    let list = directBySource.get(edge.dst);
    if (!list) { list = []; directBySource.set(edge.dst, list); }
    list.push(edge.src);
  }
  for (const list of directBySource.values()) list.sort();

  const testsByStem = new Map();
  for (const p of testPaths) {
    const stem = stemOf(p);
    if (!stem) continue;
    let list = testsByStem.get(stem);
    if (!list) { list = []; testsByStem.set(stem, list); }
    list.push(p);
  }
  for (const list of testsByStem.values()) list.sort(cmp);

  let reverseCache = null;
  const importersOf = csrView
    ? (node) => csrView.importersOf(node)
    : (node) => {
      if (!reverseCache) {
        reverseCache = new Map();
        for (const { src, dst, kind } of graph.edges ?? []) {
          if (kind && kind !== 'import') continue;
          if (src === dst) continue;
          let list = reverseCache.get(dst);
          if (!list) { list = []; reverseCache.set(dst, list); }
          list.push(src);
        }
      }
      return reverseCache.get(node) ?? [];
    };

  return {
    edges,
    rawPaths,
    testsByStem,
    directFor: (node) => directBySource.get(node) ?? [],
    importersOf,
    hasEdge: csrView
      ? (a, b) => (directBySource.get(a)?.includes(b) ?? false)
        || csrView.importersOf(a).includes(b)
        || csrView.importersOf(b).includes(a)
      : (a, b) => testsFor(a, edges).includes(b)
        || (graph.edges ?? []).some((e) => (e.src === a && e.dst === b) || (e.src === b && e.dst === a)),
  };
}

function transitiveTestsFor(anchor, testCtx, root) {
  const anchorStem = stemOf(anchor);
  const direct = testCtx.directFor(anchor);
  const found = new Map(direct.map((path) => [path, 1]));
  let frontier = [anchor];
  const visited = new Set(frontier);
  for (let hop = 1; hop <= 3; hop += 1) {
    const next = [];
    for (const node of frontier) {
      for (const src of testCtx.importersOf(node)) {
        if (isTestPath(src, root)) {
          if (!found.has(src)) found.set(src, hop);
          continue;
        }
        if (visited.has(src)) continue;
        visited.add(src);
        next.push(src);
        for (const testPath of testCtx.directFor(src)) {
          if (!found.has(testPath)) found.set(testPath, hop + 1);
        }
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  if (anchorStem) {
    for (const path of testCtx.testsByStem.get(anchorStem) ?? []) {
      if (!found.has(path)) found.set(path, 2);
    }
  }
  return [...found.entries()]
    .sort(([a, hopA], [b, hopB]) => {
      const exactA = anchorStem && stemOf(a) === anchorStem ? 0 : 1;
      const exactB = anchorStem && stemOf(b) === anchorStem ? 0 : 1;
      return exactA - exactB || hopA - hopB || cmp(a, b);
    })
    .map(([path]) => path);
}

function projectByRole(role, anchors, rankedPaths, { graph, tests, include, root }) {
  const seen = new Set();
  const projected = [];
  const push = (path) => {
    if (path && include({ path }) && !seen.has(path)) {
      seen.add(path);
      projected.push(path);
    }
  };
  const anchorStems = new Set(anchors.map(stemOf).filter(Boolean));
  const sortedFiles = tests.rawPaths;

  if (role === 'tests') {
    for (const anchor of anchors) {
      for (const testPath of transitiveTestsFor(anchor, tests, root)) push(testPath);
    }
    for (const path of rankedPaths) if (isTestPath(path, root)) push(path);
  } else if (role === 'config') {
    const anchorSet = new Set(anchors);
    const edgeCochange = graph.csrView && (graph.csrView.overlayAware || !graph._dirtyBinding) && !graph.csrView.hasEdgeKind('cochange')
      ? []
      : graph.edges.filter(({ kind }) => kind === 'cochange');
    const cochange = [...(graph.cochange ?? []), ...edgeCochange]
      .flatMap(({ src, dst, weight = 0 }) => {
        if (anchorSet.has(src)) return [{ path: dst, weight }];
        if (anchorSet.has(dst)) return [{ path: src, weight }];
        return [];
      })
      .sort((a, b) => b.weight - a.weight || cmp(a.path, b.path));
    for (const { path } of cochange) if (isConfigPath(path)) push(path);
    for (const path of rankedPaths) if (isConfigPath(path)) push(path);
    for (const path of sortedFiles) if (isConfigPath(path) && anchorStems.has(stemOf(path))) push(path);
  } else if (role === 'docs') {
    for (const path of rankedPaths) if (isDocPath(path)) push(path);
    for (const path of sortedFiles) if (isDocPath(path) && anchorStems.has(stemOf(path))) push(path);
  }
  for (const path of rankedPaths) push(path);
  return projected;
}

function matchesProjectedRole(role, path, root) {
  if (role === 'tests') return isTestPath(path, root);
  if (role === 'docs') return isDocPath(path);
  if (role === 'config') return isConfigPath(path);
  return false;
}

function isExplicitArtifactOnlyQuery(query, role) {
  if (role === 'code') return false;
  const text = String(query ?? '').replace(/^\s*(?:[-*+•]|\d+[.)])\s+/u, '').trim();
  if (!text) return false;
  // Conventional commit prefixes for code changes often mention config/test/doc nouns incidentally.
  if (/^(?:fix|feat|refactor|perf|build|ci|style)(?:\([^)]*\))?:/iu.test(text)) return false;
  const clauses = text.split(/\s+(?:and|then|plus)\s+|;\s*/iu).map((c) => c.trim()).filter(Boolean);
  if (clauses.length > 1 && classifyArtifactRole(clauses[0]) === 'code') return false;
  if (role === 'tests') {
    return /^(?:add|write|update|fix|create|extend|restore)\s+(?:[\w-]+\s+){0,3}(?:tests?|specs?|test\s+coverage)\b|\b(?:tests?|specs?)\s+for\b|^(?:test|verify|check)\b/iu.test(text);
  }
  if (role === 'docs') {
    return /^(?:add|write|update|document|explain|describe|edit|revise)\s+(?:[\w-]+\s+){0,3}(?:doc|docs|documentation|guide|readme|changelog)\b|^document\b|\bin\s+the\s+(?:doc|docs|documentation|guide|readme)\b/iu.test(text);
  }
  if (role === 'config') {
    return /^(?:add|write|update|edit|enable|disable|configure|set|migrate|switch|move|replace)\s+(?:[\w-]+\s+){0,3}(?:config|configuration|settings?|yaml|toml|json)\b|\bin\s+(?:the\s+)?(?:config|configuration|settings)\b/iu.test(text);
  }
  return false;
}

function hasAnchorRelation(anchor, target, { tests, graph }) {
  if (tests.hasEdge ? tests.hasEdge(anchor, target) : testsFor(anchor, tests).includes(target)) return true;
  if (!tests.hasEdge || (graph._dirtyBinding && !graph.csrView?.overlayAware)) {
    for (const edge of graph.edges ?? []) {
      if ((edge.src === anchor && edge.dst === target) || (edge.src === target && edge.dst === anchor)) {
        return true;
      }
    }
  }
  for (const edge of graph.cochange ?? []) {
    if ((edge.src === anchor && edge.dst === target) || (edge.src === target && edge.dst === anchor)) {
      return true;
    }
  }
  return false;
}

function targetCorroborated(target, anchor, queryTokens, { tests, graph }) {
  if (hasAnchorRelation(anchor, target, { tests, graph })) return true;
  const anchorStem = stemOf(anchor);
  const targetTokens = new Set([...tokenize(target), stemOf(target)].filter(Boolean));
  if (anchorStem && (stemOf(target) === anchorStem || targetTokens.has(anchorStem))) return true;
  for (const tok of queryTokens) {
    if (tok.length >= 2 && targetTokens.has(tok)) return true;
  }
  return false;
}

function projectWithGrammar(role, anchors, rankedPaths, grammarRules, eligible, byPath, {
  graph, tests, include, root, taskQuery = '', precisionGate = false, useGrammar = true,
}) {
  const fallback = projectByRole(role, anchors, rankedPaths, { graph, tests, include, root });
  if (role === 'code') {
    return { projected: fallback, grammarMatches: new Map(), explicitArtifactOnly: false, companionPaths: new Set() };
  }
  if (!precisionGate) {
    if (!grammarRules?.length) return { projected: fallback, grammarMatches: new Map(), explicitArtifactOnly: true, companionPaths: new Set() };
  }
  const queryTokens = new Set(tokenize(taskQuery).filter((t) => !HUB_QUERY_STOPWORDS.has(t)));
  const explicitArtifactOnly = precisionGate
    ? isExplicitArtifactOnlyQuery(taskQuery, role) && !(rankedPaths[0] && matchesProjectedRole(role, rankedPaths[0], root))
    : true;
  const anchorRows = anchors.map((path, i) => ({
    path,
    i,
    rank: byPath.get(path)?.rank ?? 0,
    resolver: byPath.get(path)?.resolver ?? 0,
  }));
  const hasResolved = anchorRows.some((r) => r.resolver > 0);
  const topRank = anchorRows.reduce((m, r) => Math.max(m, r.rank), 0);
  const strongAnchors = anchorRows.filter((r) => (
    (!hasResolved || r.resolver > 0) && (topRank <= 0 || r.rank >= topRank * 0.5 || r.i === 0)
  ));
  const grammarMatches = new Map();
  if (useGrammar && grammarRules?.length) {
    for (const { path: anchor, i, rank } of strongAnchors) {
      const anchorWeight = topRank > 0 ? Math.max(0.25, rank / topRank) : 1 / (1 + 0.25 * i);
      for (const rule of grammarRules) {
        if (precisionGate) {
          if (rule.confidence < MIN_GRAMMAR_CONFIDENCE || rule.lift < MIN_GRAMMAR_LIFT || rule.support < MIN_GRAMMAR_SUPPORT) {
            continue;
          }
        }
        const target = instantiateRule(rule, anchor);
        if (!target || target === anchor) continue;
        if (!eligible.has(target) || !include({ path: target })) continue;
        if (!matchesProjectedRole(role, target, root)) continue;
        if (precisionGate && !targetCorroborated(target, anchor, queryTokens, { tests, graph })) continue;
        const weight = rule.confidence * anchorWeight;
        const prev = grammarMatches.get(target);
        if (!prev || weight > prev.weight) {
          grammarMatches.set(target, { target, weight, anchor, rule });
        }
      }
    }
  }
  const fromGrammar = [...grammarMatches.values()]
    .sort((a, b) => b.weight - a.weight || b.rule.lift - a.rule.lift || b.rule.support - a.rule.support || cmp(a.target, b.target))
    .map((m) => m.target);

  if (explicitArtifactOnly) {
    if (!fromGrammar.length) return { projected: fallback, grammarMatches, explicitArtifactOnly, companionPaths: new Set() };
    const seen = new Set(fromGrammar);
    const projected = [...fromGrammar];
    for (const path of fallback) {
      if (!seen.has(path)) {
        seen.add(path);
        projected.push(path);
      }
    }
    return { projected, grammarMatches, explicitArtifactOnly, companionPaths: new Set() };
  }

  // Keep rank-1 (and a strong secondary resolver hit) ahead of companion artifacts
  // so mixed code+test/doc/config subtasks do not displace their primary code target.
  const eligibleRanked = rankedPaths.filter((p) => include({ path: p }));
  const protectedHead = [];
  if (eligibleRanked[0]) protectedHead.push(eligibleRanked[0]);
  if (eligibleRanked[1]) {
    const r0 = byPath.get(eligibleRanked[0])?.rank ?? 0;
    const r1 = byPath.get(eligibleRanked[1]);
    if ((r1?.resolver ?? 0) > 0 && (r0 <= 0 || (r1?.rank ?? 0) >= r0 * 0.75)) {
      protectedHead.push(eligibleRanked[1]);
    }
  }
  const seen = new Set(protectedHead);
  const projected = [...protectedHead];
  const roleCompanions = [
    ...fromGrammar,
    ...fallback.filter((p) => matchesProjectedRole(role, p, root)),
  ];
  const companionPaths = new Set();
  for (const path of roleCompanions) {
    if (!seen.has(path)) {
      seen.add(path);
      projected.push(path);
      companionPaths.add(path);
    }
  }
  for (const path of eligibleRanked) {
    if (!seen.has(path)) {
      seen.add(path);
      projected.push(path);
    }
  }
  for (const path of fallback) {
    if (!seen.has(path)) {
      seen.add(path);
      projected.push(path);
    }
  }
  return { projected, grammarMatches, explicitArtifactOnly, companionPaths };
}

function contentTokensOf(query) {
  return new Set(tokenize(query).filter((t) => t.length >= 2 && !HUB_QUERY_STOPWORDS.has(t)));
}

function queriesDisjoint(tokensA, tokensB) {
  if (!tokensA.size || !tokensB.size) return false;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) return false;
  }
  return true;
}

function isSubtaskExplicitAnchor(task, row) {
  if ((row.resolver ?? 0) > 0) return true;
  return (task.anchors ?? []).some(
    (a) => a.path === row.path && (a.kind === 'path' || a.kind === 'suffix' || a.kind === 'symbol'),
  );
}

function deduplicateSubtaskHubs(subtasks, metaByIndex, root) {
  if (subtasks.length < 2) return;
  const tokens = subtasks.map((t) => contentTokensOf(t.query));
  const topTwo = subtasks.map((t) => new Set(t.files.slice(0, 2).map((f) => f.path)));

  for (let k = 0; k < subtasks.length; k += 1) {
    const task = subtasks[k];
    if (task.files.length < 2) continue;
    let changed = false;
    const adjusted = task.files.map((row) => {
      if (isSubtaskExplicitAnchor(task, row)) return row;
      let otherSubtaskOverlap = 0;
      for (let j = 0; j < subtasks.length; j += 1) {
        if (j === k) continue;
        if (!queriesDisjoint(tokens[k], tokens[j])) continue;
        if (topTwo[j].has(row.path)) otherSubtaskOverlap += 1;
      }
      if (otherSubtaskOverlap === 0) return row;
      changed = true;
      const factor = 1 / (1 + HUB_DISCOUNT_ALPHA * otherSubtaskOverlap);
      return {
        ...row,
        rank: (row.rank ?? row.score ?? 0) * factor,
        ...(typeof row.score === 'number' ? { score: row.score * factor } : {}),
      };
    });
    if (!changed) continue;
    const meta = metaByIndex[k];
    const headRank = task.files[0]?.rank ?? task.files[0]?.score ?? 1;
    const rolePriority = (row) => (meta?.explicitArtifactOnly && matchesProjectedRole(meta.role, row.path, root) ? 1 : 0);
    const effectiveSortScore = (row, idx) => {
      const base = row.rank ?? row.score ?? 0;
      if (!meta?.explicitArtifactOnly && meta?.companionPaths?.has(row.path)) {
        return Math.max(base, headRank * 0.85 - idx * 1e-4);
      }
      return base;
    };
    const indexed = adjusted.map((row, idx) => ({ row, idx, sortScore: effectiveSortScore(row, idx) }));
    indexed.sort((a, b) => (
      rolePriority(b.row) - rolePriority(a.row)
      || (isSubtaskExplicitAnchor(task, b.row) ? 1 : 0) - (isSubtaskExplicitAnchor(task, a.row) ? 1 : 0)
      || b.sortScore - a.sortScore
      || cmp(a.row.path, b.row.path)
    ));
    task.files = indexed.map((entry) => entry.row);
  }
}

async function retrieveSubtasks(root, graph, tasks, allowed, tests, { v3 = false, retrieval = null, embed = false, allowRemote = false, embedQuery = null, levers = null, v4Levers = null, filePaths = null, onDense = null } = {}) {
  const queries = new Map();
  const explicitLevers = levers ?? v4Levers ?? null;
  const activeLevers = resolveRetrievalLevers(retrieval, explicitLevers);
  const useRoleProjection = activeLevers.has('role-projection');
  const precisionGate = useRoleProjection;
  const grammarRules = useRoleProjection ? await readChangeGrammar(root) : [];
  const v3Options = v3
    ? {
      commitIr: true,
      conceptMap: true,
      qppFusion: true,
      sdm: true,
      hitsWalk: true,
      ...(retrieval ? { retrieval } : {}),
      ...(explicitLevers ? { levers: explicitLevers } : {}),
      ...(embed ? { embed: true, allowRemote, embedQuery, onDense } : {}),
    }
    : {};
  const metaByIndex = [];
  const results = await Promise.all(tasks.map(async (task, taskIdx) => {
    if (!task.query) {
      metaByIndex[taskIdx] = { role: 'code', explicitArtifactOnly: false };
      return { ...task, files: [], feedback: null, evidence: [] };
    }
    const excluded = new Set(task.excludedPaths);
    const include = ({ path }) => !excluded.has(path) && (allowed === null || allowed.has(path));
    const explicit = task.anchors.filter(({ kind }) => kind === 'path' || kind === 'suffix');
    if (explicit.length) {
      const paths = [...new Set(explicit.map(({ path }) => path))].filter((path) => include({ path })).slice(0, TOP_FILES);
      metaByIndex[taskIdx] = { role: 'code', explicitArtifactOnly: false };
      return { ...task, files: paths.map((path) => ({ path, rank: 1, resolver: 1 })),
        feedback: { reason: 'exact-anchor', expansion: [] },
        evidence: paths.map((path) => ({ path, channels: { entity: { matches: explicit.filter((row) => row.path === path) } } })),
      };
    }
    const role = classifyArtifactRole(task.query);
    const key = JSON.stringify([task.query, task.excludedPaths, role, v3, retrieval, explicitLevers]);
    let eligible;
    let eligibleFiles = null;
    if (allowed === null && excluded.size === 0 && filePaths) {
      eligible = filePaths;
    } else {
      eligibleFiles = graph.files.filter(include);
      eligible = new Set(eligibleFiles.map(({ path }) => path));
    }
    const anchored = [...new Set(task.anchors.map(({ path }) => path))].filter((path) => eligible.has(path));
    const local = allowed === null ? graph : {
      ...graph,
      files: eligibleFiles ?? graph.files.filter(include),
      symbols: graph.symbols.filter(({ path }) => eligible.has(path)),
      fieldedRows: graph.fieldedRows.filter(({ ref }) => eligible.has(ref)),
    };
    // v2 does not embed inside the ranking, so it is handed the vector.
    const handed = !v3 && embed && embedQuery ? { queryVector: await embedQuery(task.query) } : {};
    if (!queries.has(key)) {
      queries.set(key, rankMapV2(root, local, task.query, {
        explain: true,
        coupling: true,
        includeTests: false,
        ...v3Options,
        ...handed,
      }));
    }
    const rank = await queries.get(key);
    const byPath = new Map(rank.ranked.map((row) => [row.path, row]));
    const rankedPaths = [...new Set([...anchored, ...rank.ranked.map(({ path }) => path)])];
    const seedAnchors = rankedPaths.slice(0, TOP_FILES);
    let { projected, grammarMatches, explicitArtifactOnly, companionPaths } = projectWithGrammar(
      role, seedAnchors, rankedPaths, grammarRules, eligible, byPath,
      { graph, tests, include, root, taskQuery: task.query, precisionGate, useGrammar: useRoleProjection },
    );
    if (role === 'tests' && !projected.some((path) => isTestPath(path, root))) {
      const withTests = await rankMapV2(root, local, task.query, {
        explain: true,
        coupling: true,
        includeTests: true,
        ...v3Options,
        ...handed,
      });
      ({ projected, grammarMatches, explicitArtifactOnly, companionPaths } = projectWithGrammar(
        role,
        seedAnchors,
        withTests.ranked.map(({ path }) => path),
        grammarRules,
        eligible,
        byPath,
        { graph, tests, include, root, taskQuery: task.query, precisionGate, useGrammar: useRoleProjection },
      ));
    }
    metaByIndex[taskIdx] = { role, explicitArtifactOnly, companionPaths };
    const poolLimit = precisionGate ? POOL_FILES : TOP_FILES;
    const candidates = projected.slice(0, poolLimit).map((path) =>
      byPath.get(path) ?? { path, rank: grammarMatches.get(path)?.weight ?? 0, resolver: Number(anchored.includes(path)) });
    const selected = new Set(candidates.map(({ path }) => path));
    const evidence = rank.evidence.filter(({ path }) => selected.has(path));
    if (grammarMatches.size) {
      const evByPath = new Map(evidence.map((e) => [e.path, e]));
      for (const path of selected) {
        const gm = grammarMatches.get(path);
        if (!gm) continue;
        const entry = evByPath.get(path) ?? { path, channels: {} };
        entry.channels.change_grammar = { anchor: gm.anchor, lhs: gm.rule.lhs, rhs: gm.rule.rhs, confidence: gm.rule.confidence };
        if (!evByPath.has(path)) {
          evidence.push(entry);
          evByPath.set(path, entry);
        }
      }
    }
    return { ...task, files: candidates, feedback: rank.feedback, evidence };
  }));
  if (precisionGate && results.length >= 2) {
    deduplicateSubtaskHubs(results, metaByIndex, root);
  }
  for (const task of results) {
    if (task.files.length > TOP_FILES) {
      task.files = task.files.slice(0, TOP_FILES);
      const kept = new Set(task.files.map(({ path }) => path));
      task.evidence = task.evidence.filter(({ path }) => kept.has(path));
    }
  }
  return results;
}

export async function assembleCompositeBrief({
  root, task, parts, paths, budget, flags, build, commands, section, subtask = null, retrieval = 'v3', nash = false, scopeSpans = false, seen = null, recordSeen = true, levers = null, v4Levers = null,
  dense = { embed: false },
}) {
  const isV3 = isV3OrHigher(retrieval);
  const explicitLevers = levers ?? v4Levers ?? flags?.levers ?? flags?.v4Levers ?? null;
  const activeLevers = resolveRetrievalLevers(retrieval, explicitLevers);
  const need = (facets) => section === null || facets.includes(section);
  const pre = flags?._preloaded;
  const [graph, registry, lessons] = await Promise.all([
    pre?.graph ?? loadLiveGraph(root, { build, fielded: true, nativeLexical: true, binding: true, cochange: true, embed: dense.embed }),
    pre?.registry !== undefined ? pre.registry : (need(['SKILLS', 'CAUTIONS']) ? loadRegistry(null, { ...flags, root }) : null),
    pre?.lessons !== undefined ? pre.lessons : (need(['LESSONS']) ? lessonScopes(root) : []),
  ]);
  if (graph.cold) return graph;
  const repo = pre?.repo ?? await readCachedFingerprint(root, {
    gitIndexStat: graph._gitIndexStat ?? null,
    dirty: graph._worktreeChanges ?? null,
  });
  const named = paths === null ? null : parsePathList(paths);
  const allowed = named === null ? null : new Set(named);
  const rawPaths = graph.csrView && (graph.csrView.overlayAware || !graph._dirtyFiles) ? graph.csrView.paths : graph.files.map(({ path }) => path);
  const filePaths = new Set(rawPaths);
  const tests = buildTestLookup(graph, root, rawPaths, filePaths);
  const bound = bindSubtaskAnchors(parts, graph, { paths: named, scopes: repo.manifest?.work?.scopes });
  const ranked = await retrieveSubtasks(root, graph, bound, allowed, tests, {
    v3: isV3,
    retrieval,
    embed: dense.embed,
    embedQuery: dense.embedQuery,
    allowRemote: flags?.allowRemote === true,
    onDense: flags?.onDense ?? null,
    levers: explicitLevers,
    filePaths,
  });
  const { kind, tasks, obligations } = classifySubtaskIntents(clusterSubtasks(ranked));
  const basis = tasks.length > 1 ? 'the widest kind across ' + tasks.length + ' subtasks' : tasks[0]?.intent?.basis ?? 'no positive action';
  const plan = orderSubtasks(tasks, graph);
  const { lanes, overlaps, lines } = subtaskLanes(tasks);
  const card = need(['COMMANDS', 'DECISIONS']) ? await commandCard({ root, manifest: repo.manifest, stack: repo.stack, facts: repo.facts }) : { lines: [] };
  const scope = named ?? [...new Set(tasks.flatMap(({ anchors }) => anchors.map(({ path }) => path)))].sort(cmp);
  const candidates = candidatePool(section, tasks.length > 1);
  const add = candidates.add;
  add('TASK', 'kind', 'kind ' + kind + ' — ' + basis, 0, 1, true);
  if (tasks.length <= 1) add('TASK', 'task', compact(subtask === null ? task : tasks[0].text, 180), 0, 1, true);
  for (const row of subtaskCommands(tasks, card).commands) {
    for (const id of row.subtasks) add('COMMANDS', row.command, row.label + '  ' + row.command, id, 1, ['test', 'focused'].includes(row.verb));
  }
  if (tasks.length > 1) {
    if (tasks.length > 2) {
      add('SUBTASKS', 'summary', 'T1..T' + tasks.length + ' (' + tasks.length + ' tasks; --subtask N for details)', 0, 1, true);
    }
    for (const line of lines) add('SUBTASKS', line, compact(line, 170), 0, 0.3);
    for (const subject of tasks) {
      add('SUBTASKS', String(subject.id), (ids) => taggedLine(compact(subject.text, 78), ids), subject.id, 1, tasks.length <= 2);
    }
  }

  const likelyPaths = new Set(tasks.flatMap(({ files }) => files.map(({ path }) => path)));
  const useCsrSyms = Boolean(graph.csrView && (graph.csrView.overlayAware || !graph._dirtySymbols));
  const scopedSymbols = useCsrSyms ? graph.csrView.symbolsForPaths(likelyPaths) : graph.symbols;
  const symbols = new Map();
  for (const symbol of scopedSymbols) {
    const bucket = symbols.get(symbol.path) ?? [];
    bucket.push(symbol);
    symbols.set(symbol.path, bucket);
  }
  const entrypoints = graph.csrView && (graph.csrView.overlayAware || !graph._dirtyBinding)
    ? graph.csrView.symbolEntrypointsForPaths(likelyPaths)
    : symbolEntrypoints(graph.symbolGraph?.edges ?? []);
  const liveScopes = scopeSpans ? await resolveLiveScopes(root, [...likelyPaths], graph) : new Map();
  const pathScopes = new Map();
  const selected = need(['DECISIONS', 'CAUTIONS'])
    ? await selectDecisions(root, {
      paths: likelyPaths,
      files: filePaths,
      commands: new Set([...card.lines.map((line) => line.command), ...commands]),
      task,
      cachedSignals: repo.signals,
      graphTree: graph.basis?.index?.tree ?? null,
      dirtyPaths: Array.isArray(graph._worktreeChanges) ? graph._worktreeChanges : null,
    })
    : null;
  const recordById = new Map();
  const governed = new Map();
  if (selected) {
    for (const entry of selected.decisions) {
      if (!entry.effective) continue;
      if (!recordById.has(entry.key)) recordById.set(entry.key, entry);
      if (!recordById.has(entry.localId)) recordById.set(entry.localId, entry);
      if (entry.witness) {
        const rows = governed.get(entry.witness) ?? [];
        rows.push(entry);
        governed.set(entry.witness, rows);
      }
    }
    for (const entry of selected.decisions) {
      if (entry.effective && entry.relevance === 'fts') {
        add('DECISIONS', entry.key, entry.key + ' — ' + compact(entry.title, 60), 0, 0.6);
      } else if (entry.authority === 'proposal') {
        add('CAUTIONS', 'proposal:' + entry.key, 'proposal ' + entry.key + ' (' + entry.status + ') — ' + compact(entry.title, 60), 0, 0.8);
      }
    }
    for (const conflict of selected.conflicts) {
      add('CAUTIONS', 'conflict:' + conflict.code + ':' + conflict.keys.join(','), 'decision conflict (' + conflict.code + '): ' + compact(conflict.detail, 100), 0, 1, true);
    }
  }
  const byId = new Map(tasks.map((row) => [row.id, row]));

  const skillTree = rawPaths;
  for (const subject of tasks) {
    const id = subject.id;
    const likely = subject.files.map(({ path }) => path);
    for (const [index, path] of likely.entries()) {
      const weight = 1 / (1 + index * 0.7);
      if (scopeSpans && !pathScopes.has(path)) {
        const picked = selectFileScopes(path, liveScopes.get(path), task, { entrypoints });
        if (picked.length) pathScopes.set(path, picked);
      }
      add(
        'FILES',
        path,
        (ids) => {
          const query = ids.length ? ids.map((value) => byId.get(value).query).join(' ') : subject.query;
          const fileScopes = scopeSpans ? selectFileScopes(path, liveScopes.get(path), query, { entrypoints }) : [];
          if (fileScopes.length) pathScopes.set(path, fileScopes);
          return compactScopedFileLine(path, fileScopes, symbols.get(path) ?? [], query, { entrypoints, subtasks: ids });
        },
        id,
        weight,
        false,
        (ids) => {
          const query = ids.length ? ids.map((value) => byId.get(value).query).join(' ') : subject.query;
          const fileScopes = scopeSpans ? (pathScopes.get(path) ?? []) : [];
          const variants = [2, 1, 0].map((maxSymbols) =>
            compactScopedFileLine(path, fileScopes, symbols.get(path) ?? [], query, { entrypoints, subtasks: ids, maxSymbols }));
          if (tasks.length >= 2) variants.push(taggedLine(path, ids));
          return variants;
        },
      );
      const reachable = isTestPath(path, root) ? [path] : transitiveTestsFor(path, tests, root);
      if (reachable.length) add('TESTS', path, (ids) => compactTestLine(path, reachable, { subtasks: ids }), id, weight);
      else if (index === 0) add('CAUTIONS', 'test:' + path, 'No direct test recorded for ' + path, id, 0.5);

      if (selected) {
        for (const decision of governed.get(path) ?? []) {
          add('DECISIONS', decision.key, decision.key + ' — ' + compact(decision.title, 60), id, weight);
        }
      }
    }
    for (const key of subject.decisions) {
      const record = recordById.get(key);
      if (record) add('DECISIONS', key, key + ' — ' + compact(record.title, 60), id, 1);
    }
    for (const caution of subject.cautions) add('CAUTIONS', caution, caution, id, 1, true);
    if (!likely.length && subject.query) add('CAUTIONS', 'no-match:' + id, 'No eligible files resolved for this subtask.', id, 1);
    const registrySkills = Array.isArray(registry?.registry?.skills) ? registry.registry.skills : [];
    if (registrySkills.length) {
      const evidence = rankSkills(registrySkills, {
        repoStack: repo.signals, taskTokens: tokenize(subject.query), paths: likely, tree: skillTree,
      });
      for (const row of evidence.selected.filter(({ skill }) => !skill.deferred).slice(0, 2)) {
        add('SKILLS', row.skill.name, row.skill.name + ' — ' + row.skill.bytes + ' B', id, 1);
      }
    }
    for (const lesson of lessons) {
      if (likely.some((path) => scopeHits(path, { lessons: [lesson] }).length)) {
        add('LESSONS', lesson.id, lesson.id + ' — ' + compact(lesson.detail, 74), id, 1);
      }
    }
  }
  if (graph.stale) add('CAUTIONS', 'stale', 'The live index has incomplete source evidence. Run simt index.', 0, 1, true);

  const rawItems = candidates.items();
  const seenState = await loadSeenState(root, seen ?? flags?.seen ?? null, { record: recordSeen });
  const { items, summary: seenSummary } = await applySeenWeights(rawItems, seenState);
  const drillDown = detailCommands(task, tasks, { paths: named, selected: subtask, retrieval: isV3 ? retrieval : 'v2' });
  const footerBytes = Math.min(350, Math.floor(budget / 4));
  const useExactPack = activeLevers.has('exact-pack') || activeLevers.has('anchor-pack');
  const useConformal = activeLevers.has('conformal-brief');
  const packed = buildCompactPacket(items, {
    budget,
    footer: drillFooter(tasks, drillDown, footerBytes),
    algorithm: useExactPack ? 'exact' : (nash ? 'nash' : 'auto'),
  });
  const cut = new Set(packed.cut);
  await saveSeenLedger(seenState, items.filter((item) => !cut.has(item.id)));
  let confidence = null;
  if (useConformal) {
    const confState = await readConformalState(root, { mode: retrieval === 'v5' ? 'v5' : 'v4' });
    if (confState) {
      const rowScore = (row) => (typeof row?.rank === 'number' && Number.isFinite(row.rank) ? row.rank : (row?.score ?? 0));
      const cmpConformal = (a, b) => {
        if (typeof a?.prob === 'number' && typeof b?.prob === 'number' && b.prob !== a.prob) return b.prob - a.prob;
        return rowScore(b) - rowScore(a) || cmp(a.path, b.path);
      };
      const evByPath = new Map();
      for (const t of tasks) {
        for (const ev of t.evidence ?? []) {
          if (ev?.path && !evByPath.has(ev.path)) evByPath.set(ev.path, ev);
        }
      }
      const merged = new Map();
      for (const t of tasks) {
        for (const f of t.files) {
          const prev = merged.get(f.path);
          if (!prev || cmpConformal(f, prev) < 0) {
            const ev = evByPath.get(f.path);
            const bm25fScore = ev?.channels?.bm25f?.score ?? f.bm25fScore ?? 0;
            merged.set(f.path, bm25fScore > 0 ? { ...f, bm25fScore } : f);
          }
        }
      }
      const rankedRows = [...merged.values()].sort(cmpConformal);
      if (rankedRows.length > 0) {
        const cs = conformalPredictionSet(rankedRows, confState);
        confidence = { setSize: cs.setSize, alpha: cs.alpha, topProbability: cs.topProbability };
      }
    }
  }
  const constraints = tasks.flatMap(({ id, constraints: rows }) => rows.map((row) => ({ subtaskId: id, ...row })));
  const structuredScopes = scopeSpans && pathScopes.size
    ? [...pathScopes.entries()]
      .sort(([a], [b]) => cmp(a, b))
      .flatMap(([path, list]) => list.map(({ name, startLine, endLine }) => ({ path, name, startLine, endLine })))
    : null;
  return {
    root, kind, basis, task, scope, budget, items, packed,
    sections: keptSections(items, packed.cut),
    ...(selected ? { decisions: selected.decisions } : {}),
    ...(seenSummary ? { seen: seenSummary } : {}),
    ...(confidence ? { confidence } : {}),
    composite: {
      retrieval: isV3 ? retrieval : 'v2', subtasks: tasks, lanes, overlaps, taskOrder: { ...plan, obligations },
      constraints, subtaskCoverage: subtaskCoverage(tasks, items, packed.cut), drillDown,
      ...(structuredScopes ? { scopes: structuredScopes } : {}),
      ...(subtask === null ? {} : { selectedSubtask: subtask }),
    },
  };
}
