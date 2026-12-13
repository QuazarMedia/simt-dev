// A marked line is enforced by a checker, so the projection keeps its name and not
// its prose.
//
// The unit is one list item, including the wrapped lines under it. A blank-line
// block would be the whole section: the core rules are consecutive bullets, and
// marking one of them must not take its neighbours with it.
//
// An import-direction marker only activates a policy declared in the manifest.
// Projection without that context keeps the instruction.

import { realpath, stat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

import { architectureProblem } from '../manifest/architecture.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { IMPORT_LANGUAGES, importsOf } from '../index/extract.mjs';
import { loadLiveGraph, readWorktreeState } from '../index/live.mjs';
import { SQLITE_FILE } from '../index/persist.mjs';
import { gitErrorLine, GitError, probeRepository } from '../sys/git.mjs';
import { readFileLinesPolicy, unusedExcludes } from '../limits/file-lines.mjs';
import { fenceStates, opensFence } from '../text/fences.mjs';
import { isUnder, normalisePath } from '../text/paths.mjs';
import { cmp } from '../util/sort.mjs';
import { ADDED_TEXT_BOUND, readChangeSet } from './change-set.mjs';
import { changedNeighborhood, readCheckSources, trackedFiles } from './check-sources.mjs';
import {
  enabledGraphPolicies, graphEdgeKinds, graphInvariantFindings, graphLimitsProblem, graphOfKinds, graphStatuses,
} from './graph-invariants.mjs';

export const CHECK_MARKER = 'simt-check';

// The argument runs to the first `-->` and may hold any other character: a pattern like
// `Array<any>` is the reason for the marker. `.` stops at a newline, so one marker is one line.
const MARKER = /<!--\s*simt-check:\s*(.*?)\s*-->/g;
const MARKER_AT = /\s*<!--\s*simt-check:.*?-->/g;
const HAS_MARKER = /<!--\s*simt-check:/;
const ITEM_START = /^(\s*)(?:[-*]|\d+\.)\s+/;
// A wildcard or a brace list. Brackets are left alone: `app/[id]/page.tsx` is a path.
const PATTERN = /[*?]|\{[^}]*,[^}]*\}/u;

const IMPORT_EDGES = ['import'];

/**
 * Every checker is one row, and everything this module says or does with a checker name
 * derives from it: the marker parser, the projected sentence, the runner, and which of the
 * statuses it emits block. A new checker is a row and a test.
 *
 *   arg         what follows the name in a marker: `none`, a repository `path`, or a `regex`
 *   noArgument  how the defect for an argument given to an `arg: none` row ends; default
 *               "takes no argument"
 *   summary     what the line enforces, for the projected region; its reader has no manifest
 *               and no registry, so the checker's id would mean nothing there. A row without
 *               one is recognised and its marker is dropped, and the line keeps its prose
 *   needs       what `run` reads, read once per run however many rows ask: `none`, `diff`
 *               (the uncommitted changes), `worktree` (the tracked tree) or `graph`
 *   marker      false for a row no marker names, which the manifest switches on instead
 *   enabled     whether the manifest gives the row something to run; default true
 *   inert       the finding for a marked row that is not enabled, or null
 *   edgeKinds   the index edge kinds a `graph` row reads; default `['import']`
 *   bindings    whether the row also needs the symbol graph (`graph` rows only)
 *   run         (check, {root, manifest, data, scope, seen}) => findings, where `data` is
 *               what `needs` names and `seen` is shared by one run
 *   statuses    every status the row can emit, and whether it `blocking` or is `advisory`
 */
export const CHECKERS = Object.freeze({
  'max-file-lines': {
    arg: 'none',
    noArgument: "takes the repository's limits.fileLines, not an argument",
    summary: () => `by \`${CLI} check\`: a file longer than \`limits.fileLines.warn\` lines warns and one longer than \`limits.fileLines.error\` fails (both are set in \`${MANIFEST_FILE}\`)`,
    needs: 'worktree',
    run: (check, { root, manifest, data, scope }) => fileLines(root, manifest, data, scope),
    statuses: { 'file-lines': 'blocking', 'file-lines-warn': 'advisory' },
  },
  'forbid-regex': {
    arg: 'regex',
    summary: (arg) => `added lines matching \`${arg}\` are rejected`,
    needs: 'diff',
    run: forbidRegex,
    statuses: { 'forbid-regex': 'blocking', 'diff-overflow': 'blocking' },
  },
  'forbidden-path-edit': {
    arg: 'path',
    summary: (arg) => `\`${arg}\` is not to be edited`,
    needs: 'diff',
    run: forbiddenPath,
    statuses: { 'forbidden-path': 'blocking' },
  },
  'required-file': {
    arg: 'path',
    summary: (arg) => `\`${arg}\` must exist`,
    needs: 'none',
    run: requiredFile,
    statuses: { 'required-file': 'blocking' },
  },
  'import-direction': {
    arg: 'none',
    needs: 'graph',
    edgeKinds: IMPORT_EDGES,
    enabled: (manifest) => manifest?.architecture !== undefined && architectureProblem(manifest.architecture) === null,
    inert: (manifest, check) => (manifest?.architecture !== undefined ? null : {
      file: check.source,
      status: 'check-unbuilt',
      detail: 'import-direction has no direction to enforce; the index records imports and no rule names which way they may point',
      remedy: `declare architecture.layers or architecture.forbid in ${MANIFEST_FILE}, or remove the marker from the rule if no direction is wanted`,
    }),
    run: async (check, { manifest, data }) => {
      const { architectureFindings } = await import('./graph-checks.mjs');
      return architectureFindings(data, manifest.architecture);
    },
    statuses: { 'import-direction-violation': 'blocking', 'check-unbuilt': 'advisory' },
  },
  'limits.graph': {
    marker: false,
    needs: 'graph',
    edgeKinds: graphEdgeKinds(),
    enabled: (manifest) => {
      const limits = manifest?.limits?.graph;
      return limits !== undefined && graphLimitsProblem(limits) === null && enabledGraphPolicies(limits).length > 0;
    },
    bindings: (manifest) => enabledGraphPolicies(manifest.limits.graph).some((policy) => policy.bindings === true),
    run: (check, { manifest, data }) => graphInvariantFindings(data, manifest.limits.graph),
    statuses: graphStatuses(),
  },
});

/** The statuses the runner emits for every row: a tree it could not read, or one it was not given. */
const RUNNER_STATUSES = {
  'check-unbuilt': 'advisory',
  'git-unreadable': 'blocking',
  invalid: 'blocking',
  'graph-coverage-warn': 'advisory',
};

/**
 * Each status a registry can emit, and whether it blocks. A status two rows classify
 * differently has no answer, so that is an error here and not a coin toss at the exit code.
 *
 * @returns {Map<string, 'blocking'|'advisory'>}
 */
export function checkStatuses(registry = CHECKERS) {
  const all = new Map();
  const declarers = [['the runner', RUNNER_STATUSES], ...Object.entries(registry).map(([name, row]) => [name, row.statuses ?? {}])];
  for (const [name, statuses] of declarers) {
    for (const [status, weight] of Object.entries(statuses)) {
      if (weight !== 'blocking' && weight !== 'advisory') throw new Error(`${name} declares ${status} as "${weight}", not blocking or advisory`);
      if (all.has(status) && all.get(status) !== weight) throw new Error(`${name} declares ${status} ${weight}, and another row declares it ${all.get(status)}`);
      all.set(status, weight);
    }
  }
  return all;
}

/** The statuses `check` reports and does not fail on, among those the checkers emit. */
export function checkNonBlocking(registry = CHECKERS) {
  return new Set([...checkStatuses(registry)].filter(([, weight]) => weight === 'advisory').map(([status]) => status));
}

export const CHECKER_NON_BLOCKING = checkNonBlocking();

/**
 * What is wrong with the markers in a body, or null. The same field as a
 * frontmatter defect, so `check` needs no second way to see a broken rule.
 */
export function checkDefect(body, registry = CHECKERS) {
  const { units: parts, unclosed } = scan(body);
  if (unclosed !== null) {
    return `has a code fence opened at line ${unclosed} that is never closed, so every ${CHECK_MARKER} marker after it is unread`;
  }
  for (const unit of parts) {
    if (fenced(unit)) continue;
    if (mentionsMarker(unit)) {
      return `has ${CHECK_MARKER} text that is not a complete marker (\`<!-- ${CHECK_MARKER}: <checker> [argument] -->\` on one line): ${excerpt(unit)}`;
    }
    const found = markersIn(unit);
    if (found.length === 0) continue;
    if (found.length > 1) {
      return `carries more than one ${CHECK_MARKER} marker on one line; one line is one checker`;
    }
    if (!ITEM_START.test(unit)) {
      return `carries a ${CHECK_MARKER} marker outside a list item, where it replaces its whole block; put it on the rule's own list item: ${excerpt(unit)}`;
    }
    const parsed = parseCheck(found[0], registry);
    if (parsed.error) return parsed.error;
  }
  return null;
}

/**
 * Replace each runnable check with one `Enforced:` line. A body with no marker
 * is returned unchanged, so a rule nobody marked does not move a byte.
 *
 * @returns {{body: string, enforced: {name: string, summary: string}[], changed: boolean}}
 */
export function foldChecks(body, registry = CHECKERS) {
  if (checkDefect(body, registry) !== null || !HAS_MARKER.test(body)) {
    return { body, enforced: [], changed: false };
  }
  const enforced = [];
  const kept = [];
  for (const unit of units(body)) {
    const found = fenced(unit) ? [] : markersIn(unit);
    if (found.length === 0) {
      kept.push(unit);
      continue;
    }
    const parsed = parseCheck(found[0], registry);
    if (!parsed.runnable) {
      kept.push(stripMarkers(unit));
      continue;
    }
    const summary = registry[parsed.name].summary(parsed.arg);
    kept.push(`${ITEM_START.exec(unit)[1]}- Enforced: ${summary}`);
    enforced.push({ name: parsed.name, summary });
  }
  const next = kept.join('\n');
  return { body: next, enforced, changed: next !== body };
}

/**
 * Run the checkers the selected rules declare, and the ones the manifest switches on.
 *
 * Three states of the tree are kept apart, because only one of them is an answer. A directory
 * that is not a git repository has no tracked tree and no diff, so the checkers that need one
 * are named as skipped (ADR-088 ruling 4: not a failure). A repository git cannot read, or a
 * git that cannot run, is a failure: a checker that did not read the tree has not passed it
 * (ADR-320). Graph and non-graph runs share this rule, because one of them used to throw out
 * of `check` for the very index the other reported green.
 *
 * Findings come in this order: the tree could not be read, the graph rows, then each declared
 * checker where its line was declared. The graph goes first because it also yields the scope
 * a `--changed` run narrows the others to.
 *
 * @param {string} root
 * @param {{id: string, source: string, body: string}[]} rules
 * @param {object|null} manifest
 * @param {{changed?: boolean, registry?: object}} [options] `registry` is the seam a test
 *   gives a row the shipped table does not have
 */
export async function runDeclaredChecks(root, rules, manifest, { changed = false, registry = CHECKERS } = {}) {
  const declared = declaredChecks(rules, registry);
  const switched = Object.entries(registry).filter(([, row]) => row.marker === false)
    .map(([name]) => ({ name, arg: '', source: MANIFEST_FILE }));
  const enabled = (check) => registry[check.name].enabled?.(manifest) ?? true;
  const active = [...declared, ...switched].filter(enabled);
  const needs = (check) => registry[check.name].needs;
  const graphChecks = active.filter((check) => needs(check) === 'graph');
  const gitBacked = [...new Set([
    ...active.filter((check) => needs(check) === 'diff' || needs(check) === 'worktree'),
    ...graphChecks,
  ].map(({ name }) => name))];
  const wantsState = changed || active.some((check) => needs(check) === 'worktree' || needs(check) === 'graph');
  const findings = [];
  const reading = gitBacked.length > 0 ? await readTree(root, wantsState) : null;
  if (reading?.absent) findings.push(checkSkipped(gitBacked));
  if (reading?.failure) findings.push(gitUnreadable(reading.failure, gitBacked));
  const gitState = reading?.gitState ?? null;
  let readable = Boolean(reading && !reading.absent && !reading.failure);
  const attempt = async (run) => {
    if (!readable) return [];
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      readable = false;
      return [gitUnreadable({ kind: 'failed', message: gitErrorLine(error) }, gitBacked)];
    }
  };
  let scope;
  const shared = { root, manifest, seen: new Set() };
  if ((graphChecks.length > 0 || changed) && gitState) {
    findings.push(...await attempt(async () => {
      const graphFindings = [];
      const live = await loadLiveGraph(root, {
        binding: graphChecks.some((check) => registry[check.name].bindings?.(manifest)), gitState, checkScope: changed,
      });
      if (live.broken && graphChecks.length > 0) graphFindings.push(unreadableGraph(live.indexError));
      if (changed) scope = changedNeighborhood(gitState[1], live);
      if (!live.broken && graphChecks.length > 0) {
        const files = new Map(live.files.map(({ path, lang }) => [path, lang]));
        const kindsOf = (check) => registry[check.name].edgeKinds ?? IMPORT_EDGES;
        const kinds = new Set(graphChecks.flatMap(kindsOf));
        const allEdges = live.edges.filter(({ kind }) => kinds.has(kind));
        const edges = allEdges.filter(({ dst }) => files.has(dst));
        const graph = { ...live, root: await realpath(root), files, allEdges, edges, scope };
        graphFindings.push(...blindLanguages(live.files, scope));
        for (const check of graphChecks) {
          const data = graphOfKinds(graph, kindsOf(check));
          graphFindings.push(...await registry[check.name].run(check, { ...shared, data, scope }));
        }
      }
      return graphFindings;
    }));
  }
  let changes;
  const read = {
    none: () => null,
    worktree: () => gitState,
    diff: () => (changes ??= readChangeSet(root)),
  };
  for (const check of [...declared, ...switched]) {
    const row = registry[check.name];
    if (!enabled(check)) {
      const inert = row.marker === false ? null : row.inert?.(manifest, check);
      if (inert) findings.push(inert);
    } else if (row.needs !== 'graph') {
      const run = async () => row.run(check, { ...shared, data: await read[row.needs](), scope });
      findings.push(...(row.needs === 'diff' ? await attempt(run) : await run()));
    }
  }
  return findings;
}

/** The checks the selected rules declare, each once, in the order the rules declare them. */
function declaredChecks(rules, registry) {
  const declared = [];
  const seen = new Set();
  for (const rule of rules) {
    if (checkDefect(rule.body, registry) !== null) continue;
    for (const unit of units(rule.body)) {
      if (fenced(unit)) continue;
      for (const expr of markersIn(unit)) {
        const parsed = parseCheck(expr, registry);
        if (parsed.error) continue;
        const key = `${parsed.name}\0${parsed.arg}`;
        if (seen.has(key)) continue;
        seen.add(key);
        declared.push({ ...parsed, source: rule.source });
      }
    }
  }
  return declared;
}

/**
 * The graph could not be read. The index error is the finding's reason and the remedy is the
 * one that works: `index` does not replace a corrupt file, so the file is named for deletion
 * (it is a cache, rebuilt from the repository).
 */
function unreadableGraph(error) {
  const reason = error?.message ?? 'the index cannot be read';
  const remedy = error?.code === 'INDEX_BUSY'
    ? `wait for the other index run to finish, then run \`${CLI} check\` again`
    : error?.code === 'INDEX_CORRUPT'
      ? `delete ${SQLITE_FILE}, which is a cache, then run \`${CLI} index\``
      : `run \`${CLI} index\`; if that fails too, delete ${SQLITE_FILE}, which is a cache, and run it again`;
  return { file: SQLITE_FILE, status: 'invalid', detail: `cannot read the import graph: ${reason}`, remedy };
}

/**
 * A graph policy is on and some tracked files are in a language this tool reads no imports
 * for, so a cycle, a broken import or a forbidden direction among them is not reported. The
 * silence is the defect (ADR-320), so each such language is named, advisory.
 */
function blindLanguages(files, scope) {
  const blind = new Map();
  for (const { path, lang } of files) {
    if (lang === '' || importsOf(lang) === 'resolved' || (scope && !scope.has(path))) continue;
    if (!blind.has(lang)) blind.set(lang, []);
    blind.get(lang).push(path);
  }
  return [...blind].sort(([a], [b]) => cmp(a, b)).map(([lang, paths]) => {
    const named = paths.sort(cmp).slice(0, 3).join(', ');
    return {
      file: MANIFEST_FILE,
      status: 'graph-coverage-warn',
      detail: `${paths.length} tracked ${lang} file${paths.length === 1 ? '' : 's'} (${named}${paths.length > 3 ? ', ...' : ''}): this check reads imports for ${IMPORT_LANGUAGES.join(', ')} only, so an import cycle, a broken import or a forbidden direction among ${lang} files is not reported`,
      remedy: `check ${lang} imports with that language's own tooling; ${CLI} check cannot read them, and no key in ${MANIFEST_FILE} adds a reader`,
    };
  });
}

/**
 * The tracked tree and its uncommitted changes, or the reason there are none.
 * `absent`: git ran and there is no work tree here. `failure`: git could not be asked, or
 * answered with an error. Anything else is a tree the checkers may read.
 */
async function readTree(root, wantsState) {
  const probe = await probeRepository(root);
  if (probe.state === 'absent') return { absent: true };
  if (probe.state === 'unreadable') return { failure: probe };
  if (!wantsState) return {};
  try {
    return { gitState: await readWorktreeState(root) };
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    return { failure: { kind: 'failed', message: gitErrorLine(error) } };
  }
}

// Reported as `check-unbuilt`, the status `check` already reports without failing: the
// marked line names a checker that has nothing to run against here. A status of its own
// would fail every adopted directory that is not a repository until the sets in
// `commands/sync.mjs` named it.
function checkSkipped(names) {
  return {
    file: '.',
    status: 'check-unbuilt',
    detail: `not a git repository, so ${names.join(', ')} did not run`,
    remedy: `run \`${CLI} check\` inside a git repository (\`git init\` makes this directory one): these checkers read the tracked files and the uncommitted diff`,
  };
}

function gitUnreadable({ kind, message }, names) {
  const remedies = {
    'git-not-found': `install git and put it on PATH, then re-run \`${CLI} check\``,
    'root-missing': `pass a root that exists: \`${CLI} check --root <repository>\``,
    failed: `repair the repository, then re-run \`${CLI} check\`: \`git status\` shows the failure, and a corrupt index is rebuilt by deleting the file \`git rev-parse --git-path index\` names and running \`git reset\``,
  };
  return {
    file: '.git',
    status: 'git-unreadable',
    detail: `${message}; ${names.join(', ')} did not run`,
    remedy: remedies[kind],
  };
}

async function fileLines(root, manifest, gitState, scope) {
  if (!gitState) return [];
  const policy = readFileLinesPolicy(manifest);
  const findings = [];
  const sources = await readCheckSources(root, gitState, (path) => (!scope || scope.has(path)) && !policy.exempt(path));
  for (const { file: rel, lines, generated } of sources) {
    if (lines === null || policy.exempt(rel, { generated })) continue;
    const verdict = policy.verdict(lines);
    if (verdict === 'error') {
      findings.push({
        file: rel,
        status: 'file-lines',
        detail: `${lines} lines, over the ceiling of ${policy.error}`,
        remedy: 'split the file, or name it in limits.fileLines.exclude',
      });
    } else if (verdict === 'warn') {
      findings.push({
        file: rel,
        status: 'file-lines-warn',
        detail: `${lines} lines, over the review trigger of ${policy.warn}`,
        remedy: 'say why the file stays whole, or split it',
      });
    }
  }
  // A changed-files run sees part of the tree, and an entry it cannot match may match the rest.
  if (!scope) {
    for (const entry of unusedExcludes(policy, [...trackedFiles(gitState).keys()])) {
      findings.push({
        file: MANIFEST_FILE,
        status: 'file-lines-warn',
        detail: `limits.fileLines.exclude names "${entry}", which matches no tracked path`,
        remedy: `name a tracked file or directory in limits.fileLines.exclude in ${MANIFEST_FILE}, as a path and not a pattern, or remove the entry`,
      });
    }
  }
  return findings;
}

async function requiredFile(check, { root }) {
  const full = resolve(root, check.arg);
  const rel = relative(root, full);
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    return [{
      file: check.source,
      status: 'required-file',
      detail: `${check.arg} is outside the repository`,
      remedy: 'name a path inside the repository',
    }];
  }
  const info = await stat(full).catch(() => null);
  if (info?.isFile()) return [];
  return [{
    file: check.arg,
    status: 'required-file',
    detail: 'a rule requires this file and it is absent',
    remedy: `add ${check.arg}`,
  }];
}

async function forbidRegex(check, { data: { files }, seen }) {
  let pattern;
  try {
    pattern = new RegExp(check.arg);
  } catch {
    return [];
  }
  const findings = [];
  for (const file of files) {
    if (file.status === 'deleted') continue;
    const { lines, overflow } = await file.addedLines();
    if (overflow) {
      // A file's overflow is one fact however many patterns could not read it.
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      findings.push({
        file: file.path,
        status: 'diff-overflow',
        detail: `the change adds more than ${ADDED_TEXT_BOUND} bytes of text, over the bound \`${CLI} check\` reads, so forbid-regex did not read this file`,
        remedy: `commit this file's change on its own: \`${CLI} check\` reads only uncommitted changes, so a committed file leaves the diff`,
      });
    } else if (lines.some((line) => pattern.test(line))) {
      findings.push({
        file: file.path,
        status: 'forbid-regex',
        detail: `an added line matches ${check.arg}`,
        remedy: 'take the match out of the change',
      });
    }
  }
  return findings;
}

function forbiddenPath(check, { data: { files } }) {
  const hit = files.find((file) => isUnder(file.path, check.arg) || (file.oldPath !== null && isUnder(file.oldPath, check.arg)));
  if (!hit) return [];
  const moved = hit.oldPath !== null;
  const inside = moved && isUnder(hit.oldPath, check.arg) ? hit.oldPath : hit.path;
  return [{
    file: inside,
    status: 'forbidden-path',
    detail: moved
      ? `${check.arg} is a path a rule says not to edit; ${hit.oldPath} was renamed to ${hit.path}`
      : `${check.arg} is a path a rule says not to edit`,
    remedy: `revert the change to ${inside}, move the work to a path the rule allows, or amend the rule that forbids ${check.arg}`,
  }];
}

/** Read one argument by its kind: the argument, or what is wrong with it. */
const ARGUMENTS = {
  none: (name, arg, row) => (arg === '' ? { arg } : { error: `${name} ${row.noArgument ?? 'takes no argument'}` }),
  regex: (name, arg) => {
    if (arg === '') return { error: `${name} needs its argument` };
    try {
      RegExp(arg);
    } catch (error) {
      return { error: `${name} is not a regular expression (${error.message})` };
    }
    return { arg };
  },
  path: (name, arg) => {
    if (arg === '') return { error: `${name} needs its argument` };
    if (PATTERN.test(arg)) return { error: `${name} takes a path, not a pattern; name the file or directory itself` };
    const path = normalisePath(arg);
    if (path === '' || path === '.' || path.startsWith('/') || path.split('/').includes('..')) {
      return { error: `${name} needs a path inside the repository` };
    }
    return { arg: path };
  },
};

function parseCheck(expr, registry) {
  const [, name = '', arg = ''] = /^(\S*)\s*([\s\S]*)$/u.exec(String(expr).trim());
  const row = Object.hasOwn(registry, name) ? registry[name] : null;
  if (!row || row.marker === false) {
    const names = Object.keys(registry).filter((key) => registry[key].marker !== false).sort();
    return { error: `${CHECK_MARKER} names "${name}", which is not a checker; the checkers are ${names.join(', ')}` };
  }
  const read = ARGUMENTS[row.arg](name, arg, row);
  if (read.error) return { error: `${CHECK_MARKER} ${read.error}` };
  return { name, arg: read.arg, runnable: typeof row.summary === 'function' };
}

function fenced(unit) {
  return opensFence(unit.split('\n', 1)[0]) !== null;
}

/** Marker text left over once every complete marker and every code span is taken out. */
function mentionsMarker(unit) {
  return unit.replace(MARKER, '').replace(/`[^`\n]*`/g, '').includes(CHECK_MARKER);
}

const excerpt = (unit) => {
  const line = unit.split('\n', 1)[0].trim();
  return line.length > 72 ? `${line.slice(0, 69)}...` : line;
};

function markersIn(unit) {
  return [...unit.matchAll(MARKER)].map((m) => m[1]);
}

function stripMarkers(unit) {
  return unit.replace(MARKER_AT, '').replace(/[ \t]+$/gm, '');
}

/** Lines of a body, fences kept whole, list items split from their neighbours. */
function units(body) {
  return scan(body).units;
}

/** The units of a body, and the line of a fence that is never closed. */
function scan(body) {
  const lines = String(body ?? '').split('\n');
  const { states, unclosed } = fenceStates(lines);
  const out = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) out.push(current.join('\n'));
    current = [];
  };
  lines.forEach((line, index) => {
    const state = states[index];
    if (state === 'open') flush();
    if (state !== null) {
      current.push(line);
      if (state === 'close') flush();
      return;
    }
    if (line.trim() === '') {
      flush();
      out.push(line);
      return;
    }
    if (ITEM_START.test(line) && current.length > 0) flush();
    current.push(line);
  });
  flush();
  return { units: out, unclosed };
}
