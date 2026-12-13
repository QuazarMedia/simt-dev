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

import { architectureProblem, graphLimitsProblem } from '../manifest/architecture.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { IMPORT_LANGUAGES } from '../index/extract.mjs';
import { loadLiveGraph, readWorktreeState } from '../index/live.mjs';
import { SQLITE_FILE } from '../index/persist.mjs';
import { gitErrorLine, GitError, probeRepository } from '../sys/git.mjs';
import { readFileLinesPolicy, unusedExcludes } from '../limits/file-lines.mjs';
import { fenceStates, opensFence } from '../text/fences.mjs';
import { isUnder, normalisePath } from '../text/paths.mjs';
import { cmp } from '../util/sort.mjs';
import { ADDED_TEXT_BOUND, readChangeSet } from './change-set.mjs';
import { changedNeighborhood, readCheckSources, trackedFiles } from './check-sources.mjs';

export const CHECK_MARKER = 'simt-check';

/** Checkers this tool can run. `import-direction` is recognised and waits on a named direction. */
const RUNNABLE = new Set(['max-file-lines', 'forbid-regex', 'forbidden-path-edit', 'required-file']);

// The argument runs to the first `-->` and may hold any other character: a pattern like
// `Array<any>` is the reason for the marker. `.` stops at a newline, so one marker is one line.
const MARKER = /<!--\s*simt-check:\s*(.*?)\s*-->/g;
const MARKER_AT = /\s*<!--\s*simt-check:.*?-->/g;
const HAS_MARKER = /<!--\s*simt-check:/;
const ITEM_START = /^(\s*)(?:[-*]|\d+\.)\s+/;
// A wildcard or a brace list. Brackets are left alone: `app/[id]/page.tsx` is a path.
const PATTERN = /[*?]|\{[^}]*,[^}]*\}/u;

/**
 * What is wrong with the markers in a body, or null. The same field as a
 * frontmatter defect, so `check` needs no second way to see a broken rule.
 */
export function checkDefect(body) {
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
    const parsed = parseCheck(found[0]);
    if (parsed.error) return parsed.error;
  }
  return null;
}

/**
 * What a runnable check enforces, in the reader's terms. The bare checker id is
 * vocabulary for the manifest author; the projected region is read by a repository
 * that has no manifest and no checker registry.
 */
function checkSummary(check) {
  const arg = check.arg;
  switch (check.name) {
    case 'max-file-lines':
      return `by \`${CLI} check\`: a file longer than \`limits.fileLines.warn\` lines warns and one longer than \`limits.fileLines.error\` fails (both are set in \`${MANIFEST_FILE}\`)`;
    case 'forbid-regex':
      return `added lines matching \`${arg}\` are rejected`;
    case 'forbidden-path-edit':
      return `\`${arg}\` is not to be edited`;
    case 'required-file':
      return `\`${arg}\` must exist`;
    default:
      return check.name;
  }
}

/**
 * Replace each runnable check with one `Enforced:` line. A body with no marker
 * is returned unchanged, so a rule nobody marked does not move a byte.
 *
 * @returns {{body: string, enforced: {name: string, summary: string}[], changed: boolean}}
 */
export function foldChecks(body) {
  if (checkDefect(body) !== null || !HAS_MARKER.test(body)) {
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
    const parsed = parseCheck(found[0]);
    if (!parsed.runnable) {
      kept.push(stripMarkers(unit));
      continue;
    }
    const summary = checkSummary(parsed);
    kept.push(`${ITEM_START.exec(unit)[1]}- Enforced: ${summary}`);
    enforced.push({ name: parsed.name, summary });
  }
  const next = kept.join('\n');
  return { body: next, enforced, changed: next !== body };
}

/**
 * Run the checkers the selected rules declare.
 *
 * Three states of the tree are kept apart, because only one of them is an answer. A directory
 * that is not a git repository has no tracked tree and no diff, so the checkers that need one
 * are named as skipped (ADR-088 ruling 4: not a failure). A repository git cannot read, or a
 * git that cannot run, is a failure: a checker that did not read the tree has not passed it
 * (ADR-320). Graph and non-graph runs share this rule, because one of them used to throw out
 * of `check` for the very index the other reported green.
 *
 * @param {string} root
 * @param {{id: string, source: string, body: string}[]} rules
 * @param {object|null} manifest
 */
export async function runDeclaredChecks(root, rules, manifest, { changed = false } = {}) {
  const declared = [];
  const seen = new Set();
  for (const rule of rules) {
    if (checkDefect(rule.body) !== null) continue;
    for (const unit of units(rule.body)) {
      if (fenced(unit)) continue;
      for (const expr of markersIn(unit)) {
        const parsed = parseCheck(expr);
        if (parsed.error) continue;
        const key = `${parsed.name}\0${parsed.arg}`;
        if (seen.has(key)) continue;
        seen.add(key);
        declared.push({ ...parsed, source: rule.source });
      }
    }
  }
  const findings = [];
  const architecture = manifest?.architecture;
  const graphLimits = manifest?.limits?.graph;
  const hasArchitecture = architecture !== undefined && architectureProblem(architecture) === null
    && declared.some(({ name }) => name === 'import-direction');
  const hasLimits = graphLimits !== undefined && graphLimitsProblem(graphLimits) === null
    && (graphLimits.cycles || graphLimits.brokenImports || graphLimits.deadExports
      || graphLimits.maxFanIn !== undefined || graphLimits.maxFanOut !== undefined);
  const needsGraph = hasArchitecture || hasLimits || changed;
  const needsLines = declared.some(({ name }) => name === 'max-file-lines');
  const gitBacked = [...new Set([
    ...declared.map(({ name }) => name).filter((name) => name === 'max-file-lines' || DIFF_CHECKERS.has(name)),
    ...(hasArchitecture ? ['import-direction'] : []),
    ...(hasLimits ? ['limits.graph'] : []),
  ])];
  const reading = gitBacked.length > 0 ? await readTree(root, needsGraph || needsLines) : null;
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
  let changeSet;
  const overflowed = new Set();
  let scope;
  if (needsGraph && gitState) {
    findings.push(...await attempt(async () => {
      const graphFindings = [];
      const live = await loadLiveGraph(root, {
        binding: hasLimits && graphLimits.deadExports === true, gitState, checkScope: changed,
      });
      if (live.broken && (hasArchitecture || hasLimits)) graphFindings.push(unreadableGraph(live.indexError));
      if (changed) scope = changedNeighborhood(gitState[1], live);
      if (!live.broken && (hasArchitecture || hasLimits)) {
        const files = new Map(live.files.map(({ path, lang }) => [path, lang]));
        const allEdges = live.edges.filter(({ kind }) => kind === 'import');
        const edges = allEdges.filter(({ dst }) => files.has(dst));
        const graph = { ...live, root: await realpath(root), files, allEdges, edges, scope };
        graphFindings.push(...blindLanguages(live.files, scope));
        if (hasArchitecture) {
          const { architectureFindings } = await import('./graph-checks.mjs');
          graphFindings.push(...await architectureFindings(graph, architecture));
        }
        if (hasLimits) {
          const { graphInvariantFindings } = await import('./graph-invariants.mjs');
          graphFindings.push(...await graphInvariantFindings(graph, graphLimits));
        }
      }
      return graphFindings;
    }));
  }
  for (const check of declared) {
    if (check.name === 'max-file-lines') findings.push(...await fileLines(root, manifest, gitState, scope));
    else if (check.name === 'required-file') findings.push(...await requiredFile(root, check));
    else if (check.name !== 'import-direction') {
      findings.push(...await attempt(async () => {
        changeSet ??= readChangeSet(root);
        return runOne(check, await changeSet, overflowed);
      }));
    }
    else if (architecture === undefined) {
      findings.push({
        file: check.source,
        status: 'check-unbuilt',
        detail: 'import-direction has no direction to enforce; the index records imports and no rule names which way they may point',
        remedy: `declare architecture.layers or architecture.forbid in ${MANIFEST_FILE}, or remove the marker from the rule if no direction is wanted`,
      });
    }
  }
  return findings;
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
    if (lang === '' || IMPORT_LANGUAGES.includes(lang) || (scope && !scope.has(path))) continue;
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

const DIFF_CHECKERS = new Set(['forbid-regex', 'forbidden-path-edit']);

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

function runOne(check, changes, overflowed) {
  return check.name === 'forbid-regex' ? forbidRegex(check, changes, overflowed) : forbiddenPath(check, changes);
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

async function requiredFile(root, check) {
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

async function forbidRegex(check, { files }, overflowed) {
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
      if (overflowed.has(file.path)) continue;
      overflowed.add(file.path);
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

function forbiddenPath(check, { files }) {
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

function parseCheck(expr) {
  const [, name = '', arg = ''] = /^(\S*)\s*([\s\S]*)$/u.exec(String(expr).trim());
  if (name === 'import-direction') {
    if (arg !== '') return { error: `${CHECK_MARKER} import-direction takes no argument` };
    return { name, arg: '', runnable: false };
  }
  if (!RUNNABLE.has(name)) {
    return { error: `${CHECK_MARKER} names "${name}", which is not a checker; the checkers are ${[...RUNNABLE, 'import-direction'].sort().join(', ')}` };
  }
  if (name !== 'max-file-lines' && arg === '') {
    return { error: `${CHECK_MARKER} ${name} needs its argument` };
  }
  if (name === 'max-file-lines' && arg !== '') {
    return { error: `${CHECK_MARKER} max-file-lines takes the repository's limits.fileLines, not an argument` };
  }
  if (name === 'forbid-regex') {
    try {
      RegExp(arg);
    } catch (error) {
      return { error: `${CHECK_MARKER} forbid-regex is not a regular expression (${error.message})` };
    }
  }
  if (name === 'forbidden-path-edit' || name === 'required-file') {
    if (PATTERN.test(arg)) {
      return { error: `${CHECK_MARKER} ${name} takes a path, not a pattern; name the file or directory itself` };
    }
    const path = normalisePath(arg);
    if (path === '' || path === '.' || path.startsWith('/') || path.split('/').includes('..')) {
      return { error: `${CHECK_MARKER} ${name} needs a path inside the repository` };
    }
    return { name, arg: path, runnable: true };
  }
  return { name, arg, runnable: true };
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
