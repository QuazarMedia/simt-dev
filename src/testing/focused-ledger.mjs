// The ledger line a focused test run leaves behind.
//
// Two callers run a focused selection and owe the ledger a record of it: the pre-push
// focused threshold and `simt gate`. They read the same `executeFocused` result and must
// agree on what counts as a pass, or a run the hook calls green is one the command calls
// red. The verdict and the line therefore live here, once (ADR-002).

import { FOCUSED_KIND, emitGateStarted, gateConfigDigest, recordRun } from '../ledger/index.mjs';

/**
 * The digest a focused run is keyed on: the files that named it and how the selection was
 * made. The push skip asks for exactly this digest, so every writer of a focused line, the
 * hook and `simt gate`, builds it here; two spellings of one run would make a green run
 * invisible to the skip that is meant to find it.
 *
 * The selection is a function of the tree, these files and the mode, so a run on the same
 * tree with the same inputs proved the same tests. The order files arrive in is not part of
 * that, and `precise` is the only mode that narrows the file-level selection.
 *
 * @param {{spec?: object|null, files: Iterable<string>, focusedMode?: string}} run
 * @returns {string}
 */
export function focusedConfigDigest({ spec = null, files, focusedMode = 'file' }) {
  return gateConfigDigest({
    gate: 'test',
    spec,
    files: [...new Set(files)].sort(),
    ...(focusedMode === 'precise' ? { focusedMode } : {}),
  });
}

/**
 * Announce a focused run before it executes, so a consumer tailing the event log sees the
 * same started/finished pair the full-suite gate writes. The command is not known yet, so
 * the subject names the selection.
 *
 * @param {string} ledgerRoot
 * @param {{gate: string, files: string[], gateConfigDigest: string,
 *   treeSnapshot?: {worktreeTree: string|null}|null, phase?: string|null}} run
 */
export async function startFocusedRun(ledgerRoot, { gate, files, gateConfigDigest, treeSnapshot = null, phase = null }) {
  return emitGateStarted(ledgerRoot, {
    tree: treeSnapshot?.worktreeTree ?? null,
    cmd: `focused:${files.length} file(s)`,
    gate,
    kind: FOCUSED_KIND,
    phase,
    gateConfigDigest,
  });
}

/**
 * What a focused run proved.
 *
 * A zero exit is not enough: a runner that never mentioned a selected file passed nothing
 * about it, and a cancelled or timed-out run proved nothing either way.
 *
 * @param {{code: number, cancelled?: boolean, runs: object[], unproven?: string[]}} result an `executeFocused` result
 * @returns {{passed: boolean, exit: number, outcome: string, failedTests: string[]}}
 */
export function focusedVerdict(result) {
  const cancelled = result.cancelled === true;
  const timedOut = result.runs.some((run) => run.timedOut === true);
  const passed = result.code === 0 && (result.unproven ?? []).length === 0 && !cancelled;
  const outcome = cancelled ? 'cancelled' : timedOut ? 'timeout' : passed ? 'passed' : 'failed';
  const exit = passed ? 0 : result.code === 0 ? 1 : result.code;
  const failedTests = passed ? [] : [...new Set(result.runs.flatMap((run) => run.failed ?? []))];
  return { passed, exit, outcome, failedTests };
}

/**
 * Append the run to the ledger and return its verdict.
 *
 * Recording is best effort: a ledger that cannot be written leaves no line, which the next
 * evidence read treats as no evidence, and must not change what the caller reports about
 * the tests themselves. The verdict is returned either way for that reason.
 *
 * @param {string} ledgerRoot the repository whose ledger receives the line
 * @param {{code: number, cancelled?: boolean, runs: object[], unproven?: string[], output: string}} result an `executeFocused` result
 * @param {{gate: string, ms: number, gateConfigDigest: string, subject?: string|null, revision?: string|null,
 *   toolchain?: object|null, treeSnapshot?: {worktreeTree: string|null, indexTree: string|null}|null,
 *   phase?: string|null}} context who ran it, how long it took, and what the line is keyed on
 * @returns {Promise<{passed: boolean, exit: number, outcome: string, failedTests: string[]}>}
 */
export async function recordFocusedRun(ledgerRoot, result, context) {
  const verdict = focusedVerdict(result);
  const { gate, ms, gateConfigDigest, subject = null, revision = null, toolchain = null, treeSnapshot = null, phase = null } = context;
  try {
    await recordRun(ledgerRoot, {
      cmd: result.runs.map((run) => run.command).join(' | '),
      exit: verdict.exit,
      ms,
      output: result.output,
      gate,
      kind: FOCUSED_KIND,
      ...(verdict.failedTests.length > 0 ? { failedTests: verdict.failedTests } : {}),
      ...(subject !== null ? { subject } : {}),
      revision,
      toolchain,
      outcome: verdict.outcome,
      ...(treeSnapshot ? { worktreeTree: treeSnapshot.worktreeTree, indexTree: treeSnapshot.indexTree } : {}),
      ...(phase !== null ? { phase } : {}),
      gateConfigDigest,
    });
  } catch {
    // Recorded by absence.
  }
  return verdict;
}
