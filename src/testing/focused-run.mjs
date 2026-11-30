// The selection-plus-execution path `simt gate` and the pre-push focused threshold share.
//
// Given a file set, it selects the tests that import those files (ADR-094) and runs
// exactly them through the same bounded spawn `simt gate` always used. The hook
// dispatcher is the second real caller, so the loop lives here rather than in both
// (ADR-002). Nothing re-implements selection or runner detection; a caller that
// already selected (the `--precise` path) hands in the list and skips the graph read.

import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { coverage, preciseCoverage } from '../index/coverage.mjs';
import { readGateGraph } from '../index/gate.mjs';
import { packageOf } from '../index/store.mjs';
import { cmp } from '../util/sort.mjs';
import { compactReport } from '../index/compact.mjs';
import { commandAvailable } from './contract.mjs';
import { parseReportEvidence, readReports } from './parsers.mjs';
import { detectTestRunner } from './runners.mjs';
import { spawnBounded } from '../sys/proc.mjs';
import { defaultConcurrency } from '../hooks/profiles.mjs';
import { runPool } from '../hooks/runner.mjs';

/**
 * How long one focused run may take, overridable for a test that must not wait for it.
 *
 * The gate used its own `execFile` with no deadline, so a hung runner held the commit
 * forever and the author's only exit was `--no-verify`. The hook dispatcher and the bench
 * already run through `spawnBounded`; the focused gate shares that bound here.
 */
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

/** The deadline for one run, resolved at run time so a test can shorten it. */
export function focusedRunTimeoutMs() {
  return Number(process.env.SIMT_GATE_TIMEOUT_MS ?? 0) || DEFAULT_TIMEOUT_MS;
}

function reportPathMatches(reported, file, rel) {
  const norm = String(reported ?? '').replaceAll('\\', '/');
  if (!norm) return false;
  return norm === file || norm === rel || norm.endsWith(`/${file}`) || norm.endsWith(`/${rel}`);
}

function junitClassMatches(classname, file, rel) {
  const clean = String(classname ?? '').replace(/\$[^.]*$/, '');
  if (!clean) return false;
  const cnPath = clean.replaceAll('.', '/');
  const cnParent = dirname(cnPath);
  const relNoExt = rel.replace(/\.[^.]+$/, '');
  const fileNoExt = file.replace(/\.[^.]+$/, '');
  if (
    relNoExt === cnPath ||
    relNoExt.endsWith(`/${cnPath}`) ||
    fileNoExt.endsWith(`/${cnPath}`) ||
    (cnParent !== '.' && (relNoExt === cnParent || relNoExt.endsWith(`/${cnParent}`) || fileNoExt.endsWith(`/${cnParent}`)))
  ) {
    return true;
  }
  const simple = clean.split('.').pop();
  return Boolean(simple) && basename(relNoExt) === simple;
}

function unprovenFiles({ files, relative, body, parsed, evidence }) {
  if (evidence) {
    if (evidence.format === 'vitest' && evidence.files.length > 0) {
      return files.filter((file, i) => !evidence.files.some((rf) => reportPathMatches(rf, file, relative[i])));
    }
    if (evidence.format === 'junit' && evidence.files.length + evidence.classnames.length > 0) {
      return files.filter(
        (file, i) =>
          !evidence.files.some((rf) => reportPathMatches(rf, file, relative[i])) &&
          !evidence.classnames.some((cn) => junitClassMatches(cn, file, relative[i])),
      );
    }
    if (evidence.format === 'go' && evidence.packages.length > 0 && evidence.passed.length + evidence.failed.length > 0) {
      return files.filter((_file, i) => {
        const dir = dirname(relative[i]);
        return !evidence.packages.some((pkg) => (dir === '.' ? pkg.length > 0 : pkg === dir || pkg.endsWith(`/${dir}`)));
      });
    }
    if (evidence.format === 'tap') {
      if (evidence.files.length > 0) {
        return files.filter((file, i) => !evidence.files.some((rf) => reportPathMatches(rf, file, relative[i])));
      }
      if (evidence.passed.length + evidence.failed.length > 0) return [];
    }
    if (evidence.format === 'cargo' && evidence.passed.length + evidence.failed.length > 0) {
      return [];
    }
  }
  if (parsed && parsed.passed.length + parsed.failed.length > 0) return [];
  return files.filter((file, i) => !body.includes(file) && !body.includes(relative[i]) && !body.includes(basename(file)));
}

async function runPackageGroup(root, pkg, files, { spec, timeoutMs, signal = null }) {
  const relative = files.map((file) => (pkg && file.startsWith(`${pkg}/`) ? file.slice(pkg.length + 1) : file));
  const cwd = join(root, pkg);
  const runner = await detectTestRunner(cwd, relative, { spec, pkg });
  if (!runner) {
    throw new FocusedRunError(
      `no runner for ${files.length} test${files.length === 1 ? '' : 's'} in ${pkg || 'this repository'}`,
      'declare "test": {"runner": {"command": [argv]}} in simt.json, or a package manifest a built-in detector reads',
    );
  }
  const missing = (runner.requires ?? []).filter((command) => !commandAvailable(command, { cwd }));
  if (missing.length > 0) {
    throw new FocusedRunError(
      `the ${runner.runner} runner needs ${missing.join(', ')}, which is not installed`,
      `install ${missing.join(', ')} or declare a different "test": {"runner": ...} in simt.json`,
    );
  }
  const built = runner.buildExec(cwd);
  const preexistingReports = new Set((built.reportPaths ?? []).filter((path) => existsSync(path)));
  const textLines = [`selected  ${files.length}`, ...files, '', runner.displayCmd];
  // A parent `node --test` puts NODE_TEST_CONTEXT in the environment. Left
  // there, the child reports to that parent and exits 0 whether or not it failed.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST')) delete env[key];
  }
  const result = await spawnBounded(built.cmd, built.args, {
    cwd: built.cwd ?? cwd,
    env,
    timeoutMs,
    maxOutputBytes: 32 << 20,
    signal,
  });
  const stdout = result.stdout.toString('utf8');
  const stderr = result.stderr.toString('utf8');
  let reportText = '';
  if (Array.isArray(built.reportPaths) && built.reportPaths.length > 0) {
    reportText = await readReports(built.reportPaths).catch(() => '');
    const created = built.reportPaths.filter((path) => !preexistingReports.has(path));
    for (const path of created) await unlink(path).catch(() => {});
  }
  const reportSource = reportText || stdout;
  const parsed = runner.parse ? runner.parse(reportSource, reportText) : undefined;
  if (result.timedOut) textLines.push(`timeout  ${runner.displayCmd} exceeded ${timeoutMs / 1000}s`);
  const body = stderr ? `${stdout}\n${stderr}` : stdout;
  const evidence = parseReportEvidence(reportText || body);
  const compaction = compactReport(reportText || body);
  const unproven = unprovenFiles({ files, relative, body, parsed, evidence });
  textLines.push(compaction.text ?? body);
  return {
    code: result.code,
    body,
    textLines,
    run: {
      package: pkg,
      command: runner.displayCmd,
      code: result.code,
      stdout,
      stderr,
      unproven,
      timedOut: result.timedOut,
      cancelled: Boolean(result.cancelled),
      truncated: result.truncated,
      compact: compaction.status,
      ...(compaction.format ? { reportFormat: compaction.format } : {}),
      ...(parsed ? { passed: parsed.passed, failed: parsed.failed } : {}),
    },
  };
}

/**
 * Run the already-selected test files, grouped by package concurrently up to `concurrency`.
 *
 * @param {string} root the repository the files are relative to
 * @param {string[]} selected test files, repository-relative
 * @param {{spec?: object|null, timeoutMs?: number, concurrency?: number|null}} [options]
 * @returns {Promise<{code: number, runs: object[], output: string, text: string[], unproven: string[]}>}
 */
export async function executeFocused(root, { selected, spec = null, timeoutMs = focusedRunTimeoutMs(), concurrency = null, signal = null }) {
  const cache = new Map();
  const groups = new Map();
  for (const file of selected) {
    const pkg = await packageOf(root, file, cache);
    const list = groups.get(pkg);
    if (list) list.push(file);
    else groups.set(pkg, [file]);
  }
  const sortedGroups = [...groups.entries()].sort((a, b) => cmp(a[0], b[0]));
  const limit = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : defaultConcurrency();
  const outcomes = await runPool(
    sortedGroups,
    limit,
    ([pkg, files]) => runPackageGroup(root, pkg, files, { spec, timeoutMs, signal }),
    { failFast: false },
  );
  const runs = [];
  let code = 0;
  let cancelled = false;
  const text = [];
  const rawParts = [];
  for (const outcome of outcomes) {
    if (outcome.code !== 0) code = outcome.code;
    if (outcome.run?.cancelled) cancelled = true;
    runs.push(outcome.run);
    rawParts.push(outcome.body);
    text.push(...outcome.textLines);
  }
  const unprovenAll = runs.flatMap((run) => run.unproven ?? []);
  return { code, cancelled, runs, output: rawParts.join('\n'), text, unproven: unprovenAll };
}

/**
 * The selection half plus the execution: select the tests that import `files` and run
 * them. An empty selection is returned as-is, not an error.
 *
 * @param {string} root the repository
 * @param {{files: Iterable<string>, spec?: object|null, timeoutMs?: number, gone?: Set<string>, hunks?: object[]|null, precise?: boolean, concurrency?: number|null, signal?: AbortSignal|null}} options
 * @returns {Promise<{selected: string[], edges: object[], selection: object|null, code: number, cancelled?: boolean, runs: object[], output: string, text: string[], unproven: string[]}>}
 */
export async function runFocused(
  root,
  { files, spec = null, timeoutMs = focusedRunTimeoutMs(), gone = new Set(), hunks = null, precise = false, concurrency = null, signal = null } = {},
) {
  const fileList = [...new Set([...files].filter(Boolean))];
  const live = await readGateGraph(root, { gone, hunks });
  const edges = live.edges;
  const { selected, selection } = precise
    ? preciseCoverage(live, fileList, hunks, { root })
    : { selected: coverage({ imports: edges }, fileList, { root }), selection: null };
  if (selected.length === 0) {
    return { selected, edges, selection, code: 0, cancelled: false, runs: [], output: '', text: [], unproven: [] };
  }
  const result = await executeFocused(root, { selected, spec, timeoutMs, concurrency, signal });
  return { selected, edges, selection, ...result };
}

/** A focused run that cannot be BUILT (no runner, a missing tool): configuration, not a failing test. */
export class FocusedRunError extends Error {
  constructor(message, remedy) {
    super(message);
    this.name = 'FocusedRunError';
    this.remedy = remedy;
  }
}
