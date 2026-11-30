import { parsePathList } from '../argv.mjs';
import { lessonScopes } from '../commands/why.mjs';
import { selectDecisions } from '../decisions/select.mjs';
import { loadRegistry } from '../graph/load.mjs';
import { instantiateRule, readChangeGrammar } from '../index/change-grammar.mjs';
import { scopeHits } from '../index/govern.mjs';
import { loadLiveGraph } from '../index/live.mjs';
import { rankMapV2 } from '../index/map-v2.mjs';
import { testEdges, testsFor } from '../index/tests.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { commandCard } from '../kernel/card.mjs';
import { fingerprint } from '../resolve/fingerprint.mjs';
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

function transitiveTestsFor(anchor, tests, edges, root, sortedFiles = null) {
  const anchorStem = stemOf(anchor);
  const direct = testsFor(anchor, tests);
  const found = new Map(direct.map((path) => [path, 1]));
  const reverse = new Map();
  for (const { src, dst, kind } of edges) {
    if (kind && kind !== 'import') continue;
    if (src === dst) continue;
    const list = reverse.get(dst) ?? [];
    list.push(src);
    reverse.set(dst, list);
  }
  let frontier = [anchor];
  const visited = new Set(frontier);
  for (let hop = 1; hop <= 3; hop += 1) {
    const next = [];
    for (const node of frontier) {
      for (const src of reverse.get(node) ?? []) {
        if (isTestPath(src, root)) {
          if (!found.has(src)) found.set(src, hop);
          continue;
        }
        if (visited.has(src)) continue;
        visited.add(src);
        next.push(src);
        for (const testPath of testsFor(src, tests)) {
          if (!found.has(testPath)) found.set(testPath, hop + 1);
        }
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  if (anchorStem && sortedFiles) {
    for (const path of sortedFiles) {
      if (isTestPath(path, root) && stemOf(path) === anchorStem && !found.has(path)) {
        found.set(path, 2);
      }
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
  const sortedFiles = graph.sortedPaths ?? (graph.sortedPaths = graph.files.map(({ path }) => path));

  if (role === 'tests') {
    for (const anchor of anchors) {
      for (const testPath of transitiveTestsFor(anchor, tests, graph.edges, root, sortedFiles)) push(testPath);
    }
    for (const path of rankedPaths) if (isTestPath(path, root)) push(path);
  } else if (role === 'config') {
    const anchorSet = new Set(anchors);
    const cochange = [...(graph.cochange ?? []), ...graph.edges.filter(({ kind }) => kind === 'cochange')]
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

function projectWithGrammar(role, anchors, rankedPaths, grammarRules, eligible, byPath, { graph, tests, include, root }) {
  const fallback = projectByRole(role, anchors, rankedPaths, { graph, tests, include, root });
  if (!grammarRules?.length || role === 'code') {
    return { projected: fallback, grammarMatches: new Map() };
  }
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
  for (const { path: anchor, i, rank } of strongAnchors) {
    const anchorWeight = topRank > 0 ? Math.max(0.25, rank / topRank) : 1 / (1 + 0.25 * i);
    for (const rule of grammarRules) {
      const target = instantiateRule(rule, anchor);
      if (!target || target === anchor) continue;
      if (!eligible.has(target) || !include({ path: target })) continue;
      if (!matchesProjectedRole(role, target, root)) continue;
      const weight = rule.confidence * anchorWeight;
      const prev = grammarMatches.get(target);
      if (!prev || weight > prev.weight) {
        grammarMatches.set(target, { target, weight, anchor, rule });
      }
    }
  }
  if (!grammarMatches.size) return { projected: fallback, grammarMatches };
  const fromGrammar = [...grammarMatches.values()]
    .sort((a, b) => b.weight - a.weight || b.rule.lift - a.rule.lift || b.rule.support - a.rule.support || cmp(a.target, b.target))
    .map((m) => m.target);
  const seen = new Set(fromGrammar);
  const projected = [...fromGrammar];
  for (const path of fallback) {
    if (!seen.has(path)) {
      seen.add(path);
      projected.push(path);
    }
  }
  return { projected, grammarMatches };
}

async function retrieveSubtasks(root, graph, tasks, allowed, tests, { v3 = false, retrieval = null, embed = false, allowRemote = false, v4Levers = null } = {}) {
  const queries = new Map();
  const useRoleProjection = retrieval === 'v4' && (!v4Levers || v4Levers.includes('role-projection'));
  const grammarRules = useRoleProjection ? await readChangeGrammar(root) : [];
  const v3Options = v3
    ? {
      commitIr: true,
      conceptMap: true,
      qppFusion: true,
      sdm: true,
      hitsWalk: true,
      ...(retrieval ? { retrieval } : {}),
      ...(v4Levers ? { v4Levers } : {}),
      ...(retrieval === 'v4' && embed ? { embed: true, allowRemote } : {}),
    }
    : {};
  return Promise.all(tasks.map(async (task) => {
    if (!task.query) return { ...task, files: [], feedback: null, evidence: [] };
    const excluded = new Set(task.excludedPaths);
    const include = ({ path }) => !excluded.has(path) && (allowed === null || allowed.has(path));
    const explicit = task.anchors.filter(({ kind }) => kind === 'path' || kind === 'suffix');
    if (explicit.length) {
      const paths = [...new Set(explicit.map(({ path }) => path))].filter((path) => include({ path })).slice(0, TOP_FILES);
      return { ...task, files: paths.map((path) => ({ path, rank: 1, resolver: 1 })),
        feedback: { reason: 'exact-anchor', expansion: [] },
        evidence: paths.map((path) => ({ path, channels: { entity: { matches: explicit.filter((row) => row.path === path) } } })),
      };
    }
    const role = classifyArtifactRole(task.query);
    const key = JSON.stringify([task.query, task.excludedPaths, role, v3, retrieval, v4Levers]);
    const eligibleFiles = graph.files.filter(include);
    const eligible = new Set(eligibleFiles.map(({ path }) => path));
    const anchored = [...new Set(task.anchors.map(({ path }) => path))].filter((path) => eligible.has(path));
    const local = allowed === null ? graph : {
      ...graph,
      files: eligibleFiles,
      symbols: graph.symbols.filter(({ path }) => eligible.has(path)),
      fieldedRows: graph.fieldedRows.filter(({ ref }) => eligible.has(ref)),
    };
    if (!queries.has(key)) {
      queries.set(key, rankMapV2(root, local, task.query, {
        explain: true,
        coupling: true,
        includeTests: false,
        ...v3Options,
      }));
    }
    const rank = await queries.get(key);
    const byPath = new Map(rank.ranked.map((row) => [row.path, row]));
    const rankedPaths = [...new Set([...anchored, ...rank.ranked.map(({ path }) => path)])];
    const seedAnchors = rankedPaths.slice(0, TOP_FILES);
    let { projected, grammarMatches } = projectWithGrammar(role, seedAnchors, rankedPaths, grammarRules, eligible, byPath, { graph, tests, include, root });
    if (role === 'tests' && !projected.some((path) => isTestPath(path, root))) {
      const withTests = await rankMapV2(root, local, task.query, {
        explain: true,
        coupling: true,
        includeTests: true,
        ...v3Options,
      });
      ({ projected, grammarMatches } = projectWithGrammar(
        role,
        seedAnchors,
        withTests.ranked.map(({ path }) => path),
        grammarRules,
        eligible,
        byPath,
        { graph, tests, include, root },
      ));
    }
    const candidates = projected.slice(0, TOP_FILES).map((path) =>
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
}

export async function assembleCompositeBrief({
  root, task, parts, paths, budget, flags, build, commands, section, subtask = null, retrieval = 'v3', nash = false, scopeSpans = false, seen = null, recordSeen = true, v4Levers = null,
}) {
  const isV3 = retrieval === 'v3' || retrieval === 'v4';
  const effectiveV4Levers = v4Levers ?? flags?.v4Levers ?? null;
  const need = (facets) => section === null || facets.includes(section);
  const pre = flags?._preloaded;
  const [graph, repo, registry, lessons] = await Promise.all([
    pre?.graph ?? loadLiveGraph(root, { build, fielded: true, nativeLexical: true, binding: true, cochange: true, embed: flags?.embed === true }),
    pre?.repo ?? fingerprint(root),
    pre?.registry !== undefined ? pre.registry : (need(['SKILLS', 'CAUTIONS']) ? loadRegistry(null, { ...flags, root }) : null),
    pre?.lessons !== undefined ? pre.lessons : (need(['LESSONS']) ? lessonScopes(root) : []),
  ]);
  if (graph.cold) return graph;
  const named = paths === null ? null : parsePathList(paths);
  const allowed = named === null ? null : new Set(named);
  const tests = testEdges({ files: graph.files, imports: graph.edges }, { root });
  const bound = bindSubtaskAnchors(parts, graph, { paths: named, scopes: repo.manifest?.work?.scopes });
  const ranked = await retrieveSubtasks(root, graph, bound, allowed, tests, {
    v3: isV3,
    retrieval,
    embed: flags?.embed === true,
    allowRemote: flags?.allowRemote === true,
    v4Levers: effectiveV4Levers,
  });
  const { kind, tasks, obligations } = classifySubtaskIntents(clusterSubtasks(ranked));
  const basis = tasks.length > 1 ? 'the widest kind across ' + tasks.length + ' subtasks' : tasks[0]?.intent?.basis ?? 'no positive action';
  const plan = orderSubtasks(tasks, graph);
  const { lanes, overlaps, lines } = subtaskLanes(tasks);
  const filePaths = new Set(graph.files.map(({ path }) => path));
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

  const symbols = new Map();
  for (const symbol of graph.symbols) {
    const bucket = symbols.get(symbol.path) ?? [];
    bucket.push(symbol);
    symbols.set(symbol.path, bucket);
  }
  const entrypoints = symbolEntrypoints(graph.symbolGraph?.edges ?? []);
  const likelyPaths = new Set(tasks.flatMap(({ files }) => files.map(({ path }) => path)));
  const liveScopes = scopeSpans ? await resolveLiveScopes(root, [...likelyPaths], graph) : new Map();
  const pathScopes = new Map();
  const selected = need(['DECISIONS', 'CAUTIONS'])
    ? await selectDecisions(root, {
      paths: likelyPaths,
      files: filePaths,
      commands: new Set([...card.lines.map((line) => line.command), ...commands]),
      task,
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

  const sortedFilePaths = [...filePaths].sort(cmp);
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
          if (budget <= 1536 && tasks.length >= 2) variants.push(taggedLine(path, ids));
          return variants;
        },
      );
      const reachable = isTestPath(path, root) ? [path] : transitiveTestsFor(path, tests, graph.edges, root, sortedFilePaths);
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
        repoStack: repo.signals, taskTokens: tokenize(subject.query), paths: likely, tree: [...filePaths],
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
  const useExactPack = retrieval === 'v4' && (!effectiveV4Levers || effectiveV4Levers.includes('exact-pack'));
  const useConformal = retrieval === 'v4' && (!effectiveV4Levers || effectiveV4Levers.includes('conformal-brief'));
  const packed = buildCompactPacket(items, {
    budget,
    footer: drillFooter(tasks, drillDown, footerBytes),
    algorithm: useExactPack ? 'exact' : (nash ? 'nash' : 'auto'),
  });
  const cut = new Set(packed.cut);
  await saveSeenLedger(seenState, items.filter((item) => !cut.has(item.id)));
  let confidence = null;
  if (useConformal) {
    const confState = await readConformalState(root);
    if (confState) {
      const merged = new Map();
      for (const t of tasks) {
        for (const f of t.files) {
          const prev = merged.get(f.path);
          if (!prev || (f.score ?? 0) > (prev.score ?? 0)) merged.set(f.path, f);
        }
      }
      const rankedRows = [...merged.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || cmp(a.path, b.path));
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
