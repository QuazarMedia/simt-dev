// How many commits a push carries, and which files they change (plan 0010, ADR-258).
//
// The focused threshold needs both numbers: the count decides whether the push is small
// enough to run only its impacted tests, and the files are the selection input. The shape
// is `classifyPush` in push-skip.mjs extended to the file set. Nothing here runs a gate:
// it answers "what does this push carry", which is a question about commits, not about
// the tree the gates then run in. Every uncertainty - an unparseable ref list, a new
// branch with no remote history, a manual run with no upstream - fails closed to the full
// suite with the reason it runs.

import { gateConfigDigest, readLedgerTail, recordRun } from '../ledger/index.mjs';
import { noteEvent } from '../state/events.mjs';
import { runFocused } from '../testing/focused-run.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { tail } from '../util/text.mjs';
import { readChangeHunks } from '../sys/changes.mjs';
import { gitPaths, gitText } from '../sys/git.mjs';
import { ZERO_SHA, parsePushedRefs } from './push-skip.mjs';

const KNOWN_FOCUSED_RUNNER_RE =
  /^\s*(?:(?:uv|poetry|pipenv|pdm)\s+run\s+(?:-m\s+)?|(?:npx|pnpm\s+(?:exec|dlx)|yarn|bunx)\s+)?(?:[^\s/]+\/)*(?:pytest|go\s+test|cargo\s+test|vitest|jest|node\s+--test)(?:\s|$)/;

/** Whether a repo-declared `gates.commands.test` invokes a known focused-capable runner. */
export function isKnownTestRunnerCommand(command) {
  return typeof command === 'string' && KNOWN_FOCUSED_RUNNER_RE.test(command);
}

/**
 * Whether a `test` gate with optional `gates.commands.test` can run via the focused selector.
 */
export function isCustomCommandFocusable(testCommand, spec = null) {
  if (typeof testCommand !== 'string' || testCommand.trim() === '') return true;
  if (spec !== null && spec !== undefined) return true;
  return isKnownTestRunnerCommand(testCommand);
}

/**
 * Resolve the base ref used to compute a merge-base for new-branch pushes (`ZERO_SHA`).
 * Uses an explicit `baseBranch` when provided, or auto-detects `refs/remotes/origin/HEAD`.
 */
export async function resolveBaseBranch(root, baseBranch = null) {
  if (typeof baseBranch === 'string' && baseBranch.trim() !== '') {
    return baseBranch.trim();
  }
  const sym = await gitText(root, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { allowFailure: true });
  if (sym) return 'refs/remotes/origin/HEAD';
  const verified = await gitText(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD'], {
    allowFailure: true,
  });
  return verified ? 'refs/remotes/origin/HEAD' : null;
}

/**
 * What a push carries: the commit count summed across its branch refs, and the union of
 * the files those commits change.
 *
 * A ref list is the raw pre-push stdin git feeds the hook; `undefined` is a manual run
 * (`simt hooks run pre-push`), which counts the branch against its upstream instead.
 * For new-branch pushes (`remoteSha === ZERO_SHA`), resolves `git merge-base` against
 * `baseBranch` (or auto-detected `refs/remotes/origin/HEAD`) when available, failing
 * closed to the full suite if the base cannot be resolved.
 *
 * @param {string} root the repository to ask git
 * @param {string|undefined} pushed the raw pre-push stdin, or undefined for a manual run
 * @param {{targetRefs?: string[]|null, baseBranch?: string|null}} [options]
 * @returns {Promise<{commits: number, files: string[], fullSuite: string|null, ranges?: {from: string, to: string}[]}>}
 */
export async function focusedPush(root, pushed, { targetRefs = null, baseBranch = null } = {}) {
  if (pushed === undefined) {
    try {
      const count = await gitText(root, ['rev-list', '--count', '@{u}..HEAD']);
      const files = await gitPaths(root, ['diff', '--name-only', '@{u}..HEAD']);
      if (count === null || Number(count) === 0) {
        return { commits: 0, files: [], fullSuite: 'the branch is already up to date with its upstream; running the full suite' };
      }
      return { commits: Number(count), files, fullSuite: null, ranges: [{ from: '@{u}', to: 'HEAD' }] };
    } catch (error) {
      return { commits: 0, files: [], fullSuite: `no upstream to count against (${String(error.stderr ?? error.message).trim()}); running the full suite` };
    }
  }
  const { refs, error } = parsePushedRefs(pushed);
  if (error !== null) {
    return { commits: 0, files: [], fullSuite: `the push carries no readable ref list (${error}); running the full suite` };
  }
  const scopeSet = Array.isArray(targetRefs) && targetRefs.length > 0 ? new Set(targetRefs) : null;
  const scopedRefs = scopeSet ? refs.filter((r) => scopeSet.has(r.ref)) : refs;
  const branches = scopedRefs.filter((r) => r.localSha !== ZERO_SHA && !r.ref.startsWith('refs/tags/'));
  if (branches.length === 0) {
    return { commits: 0, files: [], fullSuite: 'the push carries no branch ref with new commits; running the full suite' };
  }
  let commits = 0;
  const files = new Set();
  const ranges = [];
  for (const { ref, localSha, remoteSha } of branches) {
    let fromSha = remoteSha;
    if (remoteSha === ZERO_SHA) {
      const candidate = await resolveBaseBranch(root, baseBranch);
      if (!candidate) {
        return { commits: 0, files: [], fullSuite: `a new branch is being pushed (${ref}); its history cannot be counted or diffed against the remote` };
      }
      const mergeBase = await gitText(root, ['merge-base', candidate, localSha], { allowFailure: true });
      if (!mergeBase) {
        return { commits: 0, files: [], fullSuite: `a new branch is being pushed (${ref}); its history cannot be counted or diffed against the remote` };
      }
      fromSha = mergeBase;
    }
    let count, names;
    try {
      count = await gitText(root, ['rev-list', '--count', `${fromSha}..${localSha}`]);
      names = await gitPaths(root, ['diff', '--name-only', `${fromSha}..${localSha}`]);
    } catch (error) {
      return { commits: 0, files: [], fullSuite: `the push could not be diffed: ${String(error.stderr ?? error.message).trim()}` };
    }
    commits += Number(count);
    for (const name of names) files.add(name);
    ranges.push({ from: fromSha, to: localSha });
  }
  if (commits === 0) {
    return { commits: 0, files: [], fullSuite: 'the push carries no new commits; running the full suite' };
  }
  return { commits, files: [...files].sort(), fullSuite: null, ranges };
}

/**
 * The threshold half of ADR-258: is this push small enough to run only the tests
 * that import its files, and which files are those?
 *
 * @param {string} root the repository to ask git
 * @param {string|undefined} pushed the raw pre-push stdin, or undefined for a manual run
 * @param {{threshold?: number, commandTest?: boolean, testCommand?: string|null, spec?: object|null, targetRefs?: string[]|null, baseBranch?: string|null, returnDetails?: boolean}} [options]
 * @returns {Promise<string[]|{files: string[], ranges: {from: string, to: string}[]}|null>}
 */
export async function focusedThreshold(
  root,
  pushed,
  { threshold = 1, commandTest = false, testCommand = null, spec = null, targetRefs = null, baseBranch = null, returnDetails = false } = {},
) {
  if (commandTest) return null;
  if (typeof testCommand === 'string' && !isCustomCommandFocusable(testCommand, spec)) return null;
  const { commits, files, fullSuite, ranges = [] } = await focusedPush(root, pushed, { targetRefs, baseBranch });
  if (fullSuite !== null) return null;
  if (commits > threshold) return null;
  if (files.length === 0) return null;
  return returnDetails ? { files, ranges } : files;
}

/**
 * Run the `test` gate over the tests that import `files`, and record the run in the
 * ledger (ADR-258). Returns the report row, or `null` when the full suite must run
 * instead.
 */
export async function focusedGate({
  root,
  ledgerRoot,
  files,
  spec = null,
  timeoutMs,
  name,
  adr = null,
  subjectRevision = null,
  toolchain = {},
  detail = null,
  treeSnapshot = null,
  phase = null,
  focusedMode = 'file',
  pushRanges = null,
  concurrency = null,
}) {
  const started = Date.now();
  const cmdHint = `focused:${files.length} file(s)`;
  const precise = focusedMode === 'precise';
  const configDigest = gateConfigDigest({ gate: name, spec, files, ...(precise ? { focusedMode } : {}) });
  await noteEvent(ledgerRoot, {
    kind: 'gate.started',
    tree: treeSnapshot?.worktreeTree ?? null,
    subject: cmdHint,
    data: { gate: name, kind: 'test-focused', ...(phase !== null ? { phase } : {}), gateConfigDigest: configDigest },
  });
  let hunks = null;
  if (precise && Array.isArray(pushRanges) && pushRanges.length === 1) {
    hunks = await readChangeHunks(ledgerRoot, { from: pushRanges[0].from, to: pushRanges[0].to }).catch(() => null);
  }
  let focused = null;
  try {
    focused = await runFocused(root, { files, spec, timeoutMs, hunks, precise, concurrency });
  } catch {
    // The full suite runs in its place; the run below says what the gate did.
  }
  if (focused === null || focused.selected.length === 0) return null;
  const passed = focused.code === 0 && focused.unproven.length === 0;
  const exitCode = passed ? 0 : focused.code === 0 ? 1 : focused.code;
  const failedTests = passed ? [] : [...new Set(focused.runs.flatMap((run) => run.failed ?? []))];
  try {
    await recordRun(ledgerRoot, {
      cmd: focused.runs.map((run) => run.command).join(' | '),
      exit: exitCode,
      ms: Date.now() - started,
      output: focused.output,
      gate: name,
      kind: 'test-focused',
      ...(failedTests.length > 0 ? { failedTests } : {}),
      subject: root,
      revision: subjectRevision,
      toolchain,
      outcome: passed ? 'passed' : 'failed',
      ...(treeSnapshot ? { worktreeTree: treeSnapshot.worktreeTree, indexTree: treeSnapshot.indexTree } : {}),
      ...(phase !== null ? { phase } : {}),
      gateConfigDigest: configDigest,
    });
  } catch {
    // Recorded by absence: the next evidence read for this tree has no line.
  }
  const modeNote = focused.selection?.mode === 'precise' ? ' (precise)' : '';
  return {
    name,
    status: passed ? 'passed' : 'failed',
    detail:
      detail ??
      `focused: ${focused.selected.length} test file(s) for ${files.length} pushed file(s)${modeNote}; the push is at or below gates.prePushFocusedCommits${focused.unproven.length > 0 ? `; the runner never ran: ${focused.unproven.join(', ')}` : ''}`,
    output: passed ? '' : tail(focused.output),
    adr,
    exitCode,
  };
}

/**
 * The re-run lever (ADR-258, plan 0010 PT06): is there a failed `test` run in the
 * ledger with recorded failing ids, exactly one commit below the pushed HEAD?
 * Returns `{ files, ids, at, sourceChanged }` even when source files changed so the
 * dispatcher can fail fast on prior failures before running the broader impacted selection.
 *
 * @param {string} root the repository for both git and the ledger (the caller's checkout)
 * @param {string} revision the pushed HEAD
 * @returns {Promise<{files: string[], ids: string[], at: string, sourceChanged: boolean}|null>}
 */
export async function rerunFailures(root, revision) {
  const parent = await gitText(root, ['rev-parse', `${revision}^`], { allowFailure: true });
  if (parent === null) return null; // no parent below the pushed HEAD: nothing to re-check against
  const changed = await gitPaths(root, ['diff', '--name-only', parent, revision]).catch(() => null);
  if (changed === null || changed.length === 0) return null;
  const sourceChanged = changed.some((f) => !isTestPath(f));
  const { entries } = await readLedgerTail(root, { entries: 200, bytes: 256 * 1024 }).catch(() => ({ entries: [] }));
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if ((entry.kind !== 'test' && entry.kind !== 'test-focused') || entry.revision !== parent) continue;
    if (entry.exit === 0) break;
    const ids = Array.isArray(entry.failedTests) ? entry.failedTests : [];
    if (ids.length === 0) continue; // a crash left no ids: the full suite re-checks
    const files = filesForIds(ids);
    if (files === null) continue;
    return { files, ids, at: parent, sourceChanged };
  }
  return null;
}

/**
 * The test files a set of failing ids points at, deduped and sorted.
 */
function filesForIds(ids) {
  const files = new Set();
  for (const id of ids) {
    const head = String(id).split(' > ')[0].trim();
    if (!isTestPath(head)) return null;
    files.add(head);
  }
  return [...files].sort();
}

/**
 * Run the re-run lever's selection and report it (ADR-258).
 */
export async function rerunGate({
  root,
  ledgerRoot,
  spec = null,
  timeoutMs,
  name,
  adr = null,
  subjectRevision = null,
  toolchain = {},
  rerun,
  treeSnapshot = null,
  phase = null,
  concurrency = null,
}) {
  const changeNote = rerun.sourceChanged
    ? 'failing tests run first after source edits'
    : 'the intervening commit touches test files only';
  return focusedGate({
    root,
    ledgerRoot,
    files: rerun.files,
    spec,
    timeoutMs,
    name,
    adr,
    subjectRevision,
    toolchain,
    treeSnapshot,
    phase,
    concurrency,
    detail: `re-run of ${rerun.ids.length} failing test(s) recorded at ${String(rerun.at).slice(0, 12)}; ${changeNote}`,
  });
}
