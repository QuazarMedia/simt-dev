import { stat } from 'node:fs/promises';
import { basename, dirname, join, normalize } from 'node:path';

import { isRepositoryGlob, listOf } from '../manifest/architecture.mjs';
import { MANIFEST_FILE } from '../name.mjs';
import { cmp } from '../util/sort.mjs';
import { cyclicComponents } from '../util/components.mjs';

let toolkit;

/**
 * What a policy needs once it runs: the index, the resolver and sqlite. The manifest schema
 * imports this module to validate `limits.graph`, and a manifest read must not load them.
 */
function heavy() {
  toolkit ??= Promise.all([
    import('./graph-checks.mjs'),
    import('../resolve/resolve.mjs'),
    import('../index/bind.mjs'),
    import('../index/import-database.mjs'),
    import('../index/overlay.mjs'),
  ]).then(([checks, resolver, bind, database, overlay]) => ({
    adjacency: checks.adjacency,
    shortestPath: checks.shortestPath,
    sourceImports: checks.sourceImports,
    matchesGlob: resolver.matchesGlob,
    symbolKey: bind.symbolKey,
    symbolNodePaths: bind.symbolNodePaths,
    withImportDatabase: database.withImportDatabase,
    readWorktreeFile: overlay.readWorktreeFile,
  }));
  return toolkit;
}

async function cycles({ edges, scope }, policy) {
  const { adjacency, matchesGlob, shortestPath } = await heavy();
  const excluded = (path) => (policy.exclude ?? []).some((glob) => matchesGlob(path, glob));
  const neighbors = adjacency(edges.filter(({ src, dst }) => !excluded(src) && !excluded(dst)));
  return cyclicComponents(neighbors).filter((members) => !scope || members.some((path) => scope.has(path))).sort(([a], [b]) => cmp(a, b)).map((component) => {
    const members = new Set(component);
    const internal = new Map(component.map((path) => [path, neighbors.get(path).filter((dst) => members.has(dst))]));
    const file = component[0];
    const witness = shortestPath(internal, file, file);
    return { file, status: 'import-cycle', detail: witness.join(' -> '), witness,
      remedy: `remove an import in this cycle, or list a legacy path under limits.graph.cycles.exclude in ${MANIFEST_FILE}` };
  });
}

async function brokenImports({ root, files, allEdges, scope }) {
  const { sourceImports } = await heavy();
  const results = [];
  const sources = new Map();
  for (const { src, dst } of allEdges) {
    if ((scope && !scope.has(src)) || files.has(dst) || !/^\.\.?\//u.test(dst)) continue;
    const specifier = dst;
    const clean = specifier.split(/[?#]/u)[0];
    const relative = normalize(join(dirname(src), clean));
    if (relative === '..' || relative.startsWith('../')) continue;
    // Generated outputs may be ignored by Git while still satisfying a literal import.
    if (files.has(relative) || await stat(join(root, relative)).then(() => true, () => false)) continue;
    if (!sources.has(src)) sources.set(src, await sourceImports(root, src, files.get(src)));
    const origin = sources.get(src).find(({ spec }) => spec === specifier);
    if (!origin?.line) continue;
    results.push({ file: src, status: 'broken-relative-import', line: origin.line, specifier,
      detail: `line ${origin.line} imports ${JSON.stringify(specifier)}, which resolves to no file`,
      remedy: 'correct the relative import or restore its target' });
  }
  return results;
}

function entrypointTargets(value) {
  if (typeof value === 'string') return value.startsWith('./') ? [value.slice(2)] : [];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(entrypointTargets);
}

async function entrypoints({ root, files }, declared) {
  const { readWorktreeFile } = await heavy();
  const paths = new Set(declared);
  for (const file of new Set(['package.json', ...[...files.keys()].filter((path) => basename(path) === 'package.json')])) {
    const text = await readWorktreeFile(root, file, 1024 * 1024).catch(() => null);
    if (text === null) continue;
    let metadata;
    try {
      metadata = JSON.parse(text.toString('utf8'));
    } catch {
      continue;
    }
    for (const target of entrypointTargets(metadata?.exports)) paths.add(join(dirname(file), target));
  }
  return [...paths];
}

const bindings = new Set(['imports_symbol', 'refs_symbol', 'reexports_symbol', 'calls_symbol', 'inherits']);
const minCoverage = 0.90;

async function deadExports(graph, declared) {
  const { matchesGlob, symbolKey, symbolNodePaths, withImportDatabase } = await heavy();
  const globs = await entrypoints(graph, declared);
  const remedy = `declare public entrypoints under limits.graph.entrypoints in ${MANIFEST_FILE}`;
  if (!globs.length) {
    return [{ file: MANIFEST_FILE, status: 'graph-coverage-warn', detail: 'dead-export analysis requires explicit entrypoints', remedy }];
  }
  const { files, symbols, symbolGraph, scope } = graph;
  const edges = symbolGraph?.edges ?? [];
  const coverage = symbolGraph?.bindingCoverage ?? {};
  const owners = symbolNodePaths(files.keys(), edges);
  const languages = new Set();
  const candidates = [];
  for (const { path, name, line, exported } of symbols) {
    if (!exported || (scope && !scope.has(path)) || globs.some((glob) => matchesGlob(path, glob))) continue;
    const lang = files.get(path);
    languages.add(lang);
    const key = symbolKey(path, name, line);
    if ((coverage[lang]?.ratio ?? 0) >= minCoverage && owners.has(key)) candidates.push({ key, path, name, line });
  }
  const findings = [...languages].filter((lang) => (coverage[lang]?.ratio ?? 0) < minCoverage).sort().map((lang) => ({
    file: MANIFEST_FILE, status: 'graph-coverage-warn',
    detail: `dead-export analysis skipped for ${lang}: binding coverage ${coverage[lang]?.ratio ?? 'unavailable'} is below ${minCoverage}`,
    remedy: `resolve the unsupported or unresolved imports in ${lang} files before relying on export coverage, or drop limits.graph.deadExports from ${MANIFEST_FILE}`,
  }));
  if (!candidates.length) return findings;
  const used = new Set(edges.filter(({ kind, src, dst }) => bindings.has(kind) && owners.get(src) !== owners.get(dst))
    .map(({ dst }) => dst));
  const unused = await withImportDatabase([], (db) => db.prepare(`
    with used as (select value as key from json_each(?))
    select candidate.value as row from json_each(?) as candidate
    where json_extract(candidate.value, '$.key') not in (select key from used)
  `).all(JSON.stringify([...used]), JSON.stringify(candidates)));
  for (const { row } of unused) {
    const { path, name, line } = JSON.parse(row);
    findings.push({ file: path, status: 'dead-export', line, detail: `${name} at line ${line} has no observed importer`,
      remedy: `remove the export if unused or ${remedy}` });
  }
  return findings;
}

function hubWarnings({ edges, scope }, policy) {
  const counts = new Map();
  function count(path, side) {
    if (!counts.has(path)) counts.set(path, { in: 0, out: 0 });
    counts.get(path)[side] += 1;
  }
  for (const { src, dst } of edges) {
    count(src, 'out');
    count(dst, 'in');
  }
  return [...counts.keys()].filter((path) => !scope || scope.has(path)).sort().flatMap((file) => ['in', 'out'].flatMap((side) => {
    const fanIn = side === 'in';
    const maximum = fanIn ? policy.maxFanIn : policy.maxFanOut;
    const actual = counts.get(file)[side];
    if (maximum === undefined || actual <= maximum) return [];
    const key = fanIn ? 'limits.graph.maxFanIn' : 'limits.graph.maxFanOut';
    const narrow = fanIn ? 'narrow what imports this module' : 'narrow what this module imports';
    return [{ file, status: fanIn ? 'hub-fanin-warn' : 'hub-fanout-warn', detail: `fan-${side} ${actual} exceeds ${maximum}`,
      remedy: `${narrow}, or raise ${key} (now ${maximum}) in ${MANIFEST_FILE} if the coupling is intentional` }];
  }));
}

const problem = (key, expectation) => `limits.graph.${key} must be ${expectation}`;

/**
 * Every graph limit is one row, and enablement, validation, dispatch and the blocking
 * classification all read it, so a new limit is a row and its runner in this file.
 *
 *   keys       the `limits.graph` keys the row owns
 *   validate   (limits) => what is wrong with those keys, or null
 *   enabled    (limits) => whether the manifest asks for the row to run
 *   edgeKinds  the index edge kinds it reads: the rest are not in the graph it is handed
 *   bindings   true when it also reads the symbol graph, which costs a heavier index read
 *   statuses   every status it can emit, and whether it `blocking` or is `advisory`
 *   run        (graph, limits) => findings
 */
export const GRAPH_POLICIES = Object.freeze({
  cycles: {
    keys: ['cycles'],
    validate: (limits) => {
      const value = limits.cycles;
      const wellFormed = value === undefined || value === false || value === true
        || (value && typeof value === 'object' && !Array.isArray(value)
          && (value.exclude === undefined || listOf(value.exclude, isRepositoryGlob)));
      return wellFormed ? null : problem('cycles', 'a boolean or {exclude: repository globs}');
    },
    enabled: (limits) => Boolean(limits.cycles),
    edgeKinds: ['import'],
    statuses: { 'import-cycle': 'blocking' },
    run: (graph, limits) => cycles(graph, limits.cycles),
  },
  brokenImports: {
    keys: ['brokenImports'],
    validate: (limits) => (limits.brokenImports !== undefined && typeof limits.brokenImports !== 'boolean'
      ? problem('brokenImports', 'a boolean') : null),
    enabled: (limits) => Boolean(limits.brokenImports),
    edgeKinds: ['import'],
    statuses: { 'broken-relative-import': 'blocking' },
    run: (graph) => brokenImports(graph),
  },
  deadExports: {
    keys: ['deadExports', 'entrypoints'],
    validate: (limits) => {
      if (limits.deadExports !== undefined && typeof limits.deadExports !== 'boolean') return problem('deadExports', 'a boolean');
      const declared = limits.entrypoints;
      return declared !== undefined && !listOf(declared, isRepositoryGlob) ? 'limits.graph.entrypoints must list repository globs' : null;
    },
    enabled: (limits) => Boolean(limits.deadExports),
    edgeKinds: ['import'],
    bindings: true,
    statuses: { 'dead-export': 'advisory', 'graph-coverage-warn': 'advisory' },
    run: (graph, limits) => deadExports(graph, limits.entrypoints ?? []),
  },
  hubs: {
    keys: ['maxFanIn', 'maxFanOut'],
    validate: (limits) => {
      for (const key of ['maxFanIn', 'maxFanOut']) {
        if (limits[key] !== undefined && (!Number.isSafeInteger(limits[key]) || limits[key] < 0)) {
          return problem(key, 'a nonnegative integer');
        }
      }
      return null;
    },
    enabled: (limits) => limits.maxFanIn !== undefined || limits.maxFanOut !== undefined,
    edgeKinds: ['import'],
    statuses: { 'hub-fanin-warn': 'advisory', 'hub-fanout-warn': 'advisory' },
    run: (graph, limits) => hubWarnings(graph, limits),
  },
});

/** What is wrong with `limits.graph`, or null. Keys no row owns are ignored. */
export function graphLimitsProblem(value, policies = GRAPH_POLICIES) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'limits.graph must be an object';
  for (const row of Object.values(policies)) {
    const found = row.validate(value);
    if (found !== null) return found;
  }
  return null;
}

/** The rows a valid `limits.graph` turns on, in table order. */
export function enabledGraphPolicies(limits, policies = GRAPH_POLICIES) {
  return Object.values(policies).filter((row) => row.enabled(limits));
}

/** Every status the rows emit, and whether it blocks. A status two rows weigh differently is an error. */
export function graphStatuses(policies = GRAPH_POLICIES) {
  const all = {};
  for (const [name, row] of Object.entries(policies)) {
    for (const [status, weight] of Object.entries(row.statuses)) {
      if (all[status] !== undefined && all[status] !== weight) throw new Error(`${name} declares ${status} ${weight}, and another row declares it ${all[status]}`);
      all[status] = weight;
    }
  }
  return all;
}

/** The edge kinds any row reads. */
export function graphEdgeKinds(policies = GRAPH_POLICIES) {
  return [...new Set(Object.values(policies).flatMap((row) => row.edgeKinds))];
}

/** The graph with only the edges of `kinds`, so a row cannot read an edge it did not declare. */
export function graphOfKinds(graph, kinds) {
  const allEdges = graph.allEdges.filter(({ kind }) => kinds.includes(kind));
  return { ...graph, allEdges, edges: allEdges.filter(({ dst }) => graph.files.has(dst)) };
}

export async function graphInvariantFindings(graph, limits, policies = GRAPH_POLICIES) {
  const findings = [];
  for (const row of enabledGraphPolicies(limits, policies)) {
    findings.push(...await row.run(graphOfKinds(graph, row.edgeKinds), limits));
  }
  return findings;
}
