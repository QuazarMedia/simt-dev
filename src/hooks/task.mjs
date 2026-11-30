// Single-gate task executors (built-in in-process and spawned subprocess) for phases.mjs.

import { MANIFEST_FILE } from '../name.mjs';
import { emitGateStarted, gateConfigDigest, recordRun } from '../ledger/index.mjs';
import { maybePreCommitSkip } from './precommit-skip.mjs';
import { renderFindings, scanStaged } from '../secrets.mjs';
import { focusedGate, rerunGate } from './focused-push.mjs';
import { focusedRunTimeoutMs } from '../testing/focused-run.mjs';
import { parseTestReport } from '../testing/parsers.mjs';
import { gateTimeoutMs, toolchainIdentity } from '../util/gates.mjs';
import { tail } from '../util/text.mjs';
import { restage } from './restage.mjs';
import { runGate } from './runner.mjs';

const BUILTIN_GATES = new Map([['secret-scan', scanStaged]]);
const BUILTIN_REPORT_MAX = 12;

async function runBuiltinGate(name, { root, staged, options }) {
  const scan = BUILTIN_GATES.get(name);
  if (scan === undefined) {
    return {
      ok: false,
      detail: `no built-in implementation for gate "${name}"`,
      remedy: `remove "${name}" from ${MANIFEST_FILE} gates`,
      output: '',
    };
  }
  if (staged.length === 0) {
    return { ok: true, detail: 'nothing staged; no added line to scan', output: '' };
  }
  const result = await scan(root, options ?? {});
  if (result.error !== null) {
    return {
      ok: false,
      detail: `the staged diff could not be read: ${result.error}`,
      remedy: 'the gate fails closed; inspect the repository state and commit again',
      output: '',
    };
  }
  if (result.findings.length === 0) {
    return { ok: true, detail: `${result.lines} added line(s) scanned, no secret found`, output: '' };
  }
  const files = new Set(result.findings.map((f) => f.file));
  const shown = result.findings.slice(0, BUILTIN_REPORT_MAX);
  const more = result.findings.length - shown.length;
  return {
    ok: false,
    detail: `${result.findings.length} probable secret(s) in ${files.size} staged file(s)`,
    remedy:
      'remove the value from the staged file (or unstage it with git restore --staged <path>) ' +
      'and commit again; the report never prints the matched bytes',
    output: renderFindings(shown) + (more > 0 ? `\n  … ${more} more finding(s) not shown` : ''),
  };
}

function gateKind(name, gate) {
  if (name === 'test' || name === 'coverage') return 'test';
  if (name === 'lint') return 'lint';
  if (name === 'format') return 'format';
  return gate.kind ?? name;
}

export async function executeBuiltinTask(task, ctx) {
  const { name, gate, resolution } = task;
  const {
    root,
    ledgerRoot,
    event,
    staged,
    diffRange,
    manifest,
    subjectRevision,
    treeSnapshotter,
    canUsePreCommitCache,
    getPreCommitEntries,
  } = ctx;
  const startedBuiltin = Date.now();
  const snapshot = await treeSnapshotter.get();
  const builtinOpts = { ...(manifest?.gates?.secretScan ?? {}), ...(diffRange ? { range: diffRange } : {}) };
  const configDigest = gateConfigDigest({ gate: name, builtin: resolution.builtin, options: builtinOpts });
  const skipHit = await maybePreCommitSkip({
    canCache: canUsePreCommitCache,
    gateName: name,
    gate,
    snapshot,
    getEntries: getPreCommitEntries,
    toolchain: toolchainIdentity(null),
    configDigest,
  });
  if (skipHit !== null) return skipHit;

  await emitGateStarted(ledgerRoot, {
    tree: snapshot?.worktreeTree ?? null,
    cmd: `builtin:${resolution.builtin}`,
    gate: name,
    kind: 'builtin',
    phase: event,
    gateConfigDigest: configDigest,
  });
  const outcome = await runBuiltinGate(resolution.builtin, { root, staged, options: builtinOpts });
  try {
    await recordRun(ledgerRoot, {
      cmd: `builtin:${resolution.builtin}`,
      exit: outcome.ok ? 0 : 1,
      ms: Date.now() - startedBuiltin,
      output: outcome.output,
      gate: name,
      kind: 'builtin',
      subject: root,
      revision: subjectRevision,
      toolchain: toolchainIdentity(null),
      outcome: outcome.ok ? 'passed' : 'failed',
      phase: event,
      gateConfigDigest: configDigest,
      ...(snapshot?.worktreeTree ? { worktreeTree: snapshot.worktreeTree, indexTree: snapshot.indexTree } : {}),
    });
  } catch {
    // Recorded by absence.
  }
  return {
    name,
    status: outcome.ok ? 'passed' : 'failed',
    detail: outcome.detail,
    output: outcome.ok ? '' : outcome.output,
    ...(outcome.remedy !== undefined ? { remedy: outcome.remedy } : {}),
    adr: gate.adr,
    exitCode: outcome.ok ? 0 : 1,
  };
}

export async function executeProcessTask(task, ctx, { signal = null } = {}) {
  const { name, gate, resolution, cwd, focusedKind } = task;
  const {
    root,
    ledgerRoot,
    event,
    runner,
    timeouts,
    subjectRevision,
    focusTest,
    rerun,
    manifest,
    treeSnapshotter,
    canUsePreCommitCache,
    getPreCommitEntries,
    failedGate,
  } = ctx;

  if (signal?.aborted) {
    return {
      row: {
        name,
        status: 'skipped',
        detail: `cancelled: fail-fast after ${failedGate?.() ?? 'earlier gate'} failed`,
        adr: gate.adr,
        exitCode: null,
      },
      extra: null,
      failed: false,
    };
  }

  if (focusedKind !== null) {
    const focusedCtx = {
      root,
      ledgerRoot,
      spec: manifest?.test?.runner ?? null,
      name,
      adr: gate.adr,
      subjectRevision,
      toolchain: toolchainIdentity(runner),
      phase: event,
      treeSnapshot: await treeSnapshotter.get(),
      focusedMode: ctx.focusedMode ?? 'file',
      pushRanges: ctx.pushRanges ?? null,
      concurrency: ctx.concurrency ?? null,
    };
    const ms = gateTimeoutMs(timeouts, name);
    const timeoutMs = ms === 0 ? focusedRunTimeoutMs() : ms;
    if (focusedKind === 'rerun' && rerun !== null) {
      const row = await rerunGate({ ...focusedCtx, timeoutMs, rerun });
      if (row !== null) {
        if (row.status === 'failed' || !rerun.sourceChanged) {
          return { row, extra: null, failed: row.status === 'failed' };
        }
      }
    }
    if ((focusedKind === 'rerun' || focusedKind === 'focus') && focusTest !== null) {
      const row = await focusedGate({ ...focusedCtx, files: focusTest, timeoutMs });
      if (row !== null) return { row, extra: null, failed: row.status === 'failed' };
    }
  }

  const timeoutMs =
    typeof resolution.timeout === 'number' ? resolution.timeout * 1000 : gateTimeoutMs(timeouts, name);
  const cmd = typeof resolution.command === 'string' ? resolution.command : resolution.argv.join(' ');
  const kind = gateKind(name, gate);
  const snapshot = await treeSnapshotter.get();
  const configDigest = gateConfigDigest({ gate: name, kind, cmd, cwd: cwd !== root ? cwd : null, staged: gate.kind === 'staged' || resolution.staged === true });
  const skipHit = await maybePreCommitSkip({
    canCache: canUsePreCommitCache,
    gateName: name,
    gate,
    snapshot,
    getEntries: getPreCommitEntries,
    toolchain: toolchainIdentity(runner),
    configDigest,
  });
  if (skipHit !== null) return { row: skipHit, extra: null, failed: false };

  await emitGateStarted(ledgerRoot, {
    tree: snapshot?.worktreeTree ?? null,
    cmd,
    gate: name,
    kind,
    phase: event,
    gateConfigDigest: configDigest,
  });
  const started = Date.now();
  const outcome = await runGate(resolution, cwd, timeoutMs, { signal });
  if (!resolution.checkOnly && (gate.kind === 'staged' || resolution.staged === true)) treeSnapshotter.invalidate();

  const cancelled = outcome.cancelled === true && !outcome.timedOut;
  const failedByStdout = resolution.failOnStdout === true && (outcome.stdout ?? '').trim() !== '';
  const passed = !cancelled && outcome.code === 0 && !outcome.timedOut && !failedByStdout;
  const recordedExit = (outcome.timedOut || cancelled || failedByStdout) && outcome.code === 0 ? 1 : outcome.code;
  const outputText = `${outcome.stdout ?? ''}\n${outcome.stderr ?? ''}`;
  let failedTests = null;
  if (name === 'test' && !passed && !cancelled) {
    const report = parseTestReport(outputText);
    if (report !== null && report.failed.length > 0) failedTests = report.failed;
  }

  try {
    await recordRun(ledgerRoot, {
      cmd,
      exit: recordedExit,
      ms: Date.now() - started,
      output: outputText,
      gate: name,
      kind,
      ...(failedTests !== null ? { failedTests } : {}),
      subject: root,
      revision: subjectRevision,
      toolchain: toolchainIdentity(runner),
      ...(cwd !== root ? { cwd } : {}),
      outcome: cancelled ? 'cancelled' : outcome.timedOut ? 'timeout' : passed ? 'passed' : 'failed',
      phase: event,
      gateConfigDigest: configDigest,
      ...(snapshot?.worktreeTree ? { worktreeTree: snapshot.worktreeTree, indexTree: snapshot.indexTree } : {}),
    });
  } catch {
    // Recorded by absence.
  }

  if (cancelled) {
    return {
      row: {
        name,
        status: 'skipped',
        detail: `cancelled: fail-fast after ${failedGate?.() ?? 'earlier gate'} failed`,
        adr: gate.adr,
        exitCode: null,
      },
      extra: null,
      failed: false,
    };
  }

  const row = {
    name,
    status: passed ? 'passed' : 'failed',
    detail: outcome.timedOut
      ? `${resolution.detail}: timed out after ${Math.round(timeoutMs / 1000)} s`
      : failedByStdout
        ? `${resolution.detail}: unformatted files reported`
        : `${resolution.detail}${outcome.code === 0 ? '' : `: exit ${outcome.code}`}`,
    output: passed ? '' : tail(outcome.stderr || outcome.stdout || (failedByStdout ? outcome.stdout : '')),
    ...(outcome.timedOut
      ? { remedy: 'fix the hang, raise gates.timeout to give it longer, or set gates.timeout to 0 to remove the bound' }
      : {}),
    adr: gate.adr,
    exitCode: failedByStdout && outcome.code === 0 ? 1 : outcome.code,
  };

  let extra = null;
  if (ctx.files === null && event === 'pre-commit' && !resolution.checkOnly && (gate.kind === 'staged' || resolution.staged === true) && passed) {
    const targets = resolution.targets ?? ctx.staged;
    const restagedOutcome = await restage(root, targets);
    if (restagedOutcome.error) {
      extra = {
        name: 'restage',
        status: 'failed',
        detail: `the formatter passed but its output could not be staged: ${restagedOutcome.error}`,
        remedy: 'stage the formatted files yourself and commit again',
        adr: null,
        exitCode: null,
      };
    } else if (restagedOutcome.restaged.length > 0) {
      treeSnapshotter.invalidate();
      extra = {
        name: 'restage',
        status: 'passed',
        detail: `re-staged ${restagedOutcome.restaged.length} file(s) the formatter rewrote: ${restagedOutcome.restaged.join(', ')}`,
        adr: null,
        exitCode: 0,
      };
    }
  }

  return { row, extra, failed: !passed || extra?.status === 'failed' };
}
