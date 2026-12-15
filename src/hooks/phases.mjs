// Three-phase gate execution engine (ADR-281):
//   Phase 0: built-in in-process gates (secret-scan)
//   Phase 1: mutating staged gates sequentially, restaging immediately after any staged gate
//   Phase 2: independent read-only gates in a bounded parallel worker pool

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { GATES, gateCommandSpec, getGate } from './gates.mjs';
import { resolveGateCwd } from './cwd.mjs';
import { resolveGate } from './resolve.mjs';
import { resolveNodeRunner } from '../ecosystem/node-runner.mjs';
import { MANIFEST_FILE } from '../name.mjs';
import { assertVersionPin } from '../package-version.mjs';
import { createTreeSnapshotter } from '../ledger/index.mjs';
import { isPreCommitCacheEnabled, readPreCommitEntries } from './precommit-skip.mjs';
import { gitPaths } from '../sys/git.mjs';
import { hasFilesPlaceholder, matchesGateFilter, mergeGateFilters } from './argv-template.mjs';
import { stagedFiles, unstagedFiles } from './restage.mjs';
import { runPool } from './runner.mjs';
import { defaultConcurrency } from './profiles.mjs';
import { executeBuiltinTask, executeProcessTask } from './task.mjs';
import { lifecycleEvent } from './lifecycle-events.mjs';

async function readPkg(root) {
  try {
    return JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function detectNodeRunner(root, pkg) {
  if (!pkg) return null;
  const lockfiles = [];
  for (const file of ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json']) {
    try {
      await stat(join(root, file));
      lockfiles.push(file);
    } catch {
      // Absent is normal.
    }
  }
  return resolveNodeRunner({
    lockfiles,
    packageManager: typeof pkg.packageManager === 'string' ? pkg.packageManager : null,
  }).id;
}

/**
 * Execute all declared gates in 3 deterministic phases, returning results in declared order.
 */
export async function runGatesAt(
  event,
  {
    root,
    ledgerRoot,
    manifest,
    declared,
    key,
    skipTest = null,
    focusTest = null,
    pushRanges = null,
    focusedMode = 'file',
    rerun = null,
    subjectRevision = null,
    files = null,
    diffRange = null,
    touchedFiles: givenTouchedFiles = undefined,
    concurrency = defaultConcurrency(),
    failFast = event === 'pre-commit',
    hookEnv = null,
    placeholders = null,
  },
) {
  const lifecycle = lifecycleEvent(event) !== null;
  const pkg = await readPkg(root);
  const runner = await detectNodeRunner(root, pkg);
  const staged = files !== null ? files : (event === 'pre-commit' ? await stagedFiles(root) : []);
  const unstaged = files !== null ? new Set() : (event === 'pre-commit' ? await unstagedFiles(root) : new Set());
  const touchedFiles =
    givenTouchedFiles !== undefined
      ? givenTouchedFiles
      : event === 'pre-commit'
        ? (files !== null ? files : await gitPaths(root, ['diff', '--cached', '--name-only']).catch(() => []))
        : null;
  const commands = manifest?.gates?.commands;
  const filters = manifest?.gates?.filters ?? {};
  const cwds = manifest?.gates?.cwd ?? {};
  const timeouts = manifest?.gates?.timeout;
  const treeSnapshotter = createTreeSnapshotter(root);
  const canUsePreCommitCache =
    event === 'pre-commit' && files === null && isPreCommitCacheEnabled(manifest) && !assertVersionPin(manifest);
  let cachedPreCommitEntries = null;
  const getPreCommitEntries = async () => {
    if (cachedPreCommitEntries === null) cachedPreCommitEntries = await readPreCommitEntries(ledgerRoot);
    return cachedPreCommitEntries;
  };
  let cachedTrackedFiles = null;
  const getTrackedFiles = async () => {
    if (cachedTrackedFiles === null) cachedTrackedFiles = await gitPaths(root, ['ls-files']).catch(() => []);
    return cachedTrackedFiles;
  };

  const results = new Array(declared.length);
  const extraAfter = new Map();
  const phase0 = [];
  const phase1 = [];
  const phase2 = [];
  let firstFailed = null;
  const noteFailure = (name) => {
    if (firstFailed === null) firstFailed = name;
  };
  // A lifecycle event runs in declared order, so a failure at resolution time must not
  // pre-empt the names before it: it takes its turn in the queue and fails there.
  const reject = (i, name, adr, row) => {
    if (lifecycle) {
      phase2.push({ i, name, gate: { adr }, fixed: row, cwd: root, resolution: null, focusedKind: null });
      return;
    }
    results[i] = row;
    noteFailure(name);
  };

  for (let i = 0; i < declared.length; i += 1) {
    const name = declared[i];
    const gate = getGate(name, commands);
    if (gate === null) {
      reject(i, name, null, {
        name,
        status: 'failed',
        detail: `unknown gate; the shared dispatcher knows: ${Object.keys(GATES).sort().join(', ')}`,
        remedy: `remove "${name}" from ${MANIFEST_FILE} gates.${key}`,
        adr: null,
      });
      continue;
    }

    if (skipTest !== null && name === 'test') {
      results[i] = { name, status: 'skipped', detail: skipTest.reason, adr: skipTest.adr, exitCode: null };
      continue;
    }

    const cmdSpec = commands?.[name] !== undefined ? gateCommandSpec(commands[name]) : null;
    const gateFilter = mergeGateFilters(filters[name], cmdSpec);
    if (gateFilter !== null && touchedFiles !== null && !touchedFiles.some((f) => matchesGateFilter(f, gateFilter))) {
      results[i] = { name, status: 'skipped', detail: 'no matching files touched', adr: gate.adr, exitCode: null };
      continue;
    }

    const focusedKind = name === 'test' ? (rerun !== null ? 'rerun' : focusTest !== null ? 'focus' : null) : null;
    const placement = await resolveGateCwd(root, cwds[name] ?? cmdSpec?.cwd, name);
    if (!placement.ok) {
      reject(i, name, gate.adr, { name, status: 'failed', detail: placement.detail, remedy: placement.remedy, adr: gate.adr });
      continue;
    }

    const checkOnly = event === 'pre-push';
    const needsFiles = gate.kind === 'staged' || cmdSpec?.staged === true || hasFilesPlaceholder(cmdSpec?.cmd);
    const cwd = (gate.kind === 'staged' || cmdSpec?.staged === true) ? root : placement.path;
    const scopedPkg = cwd === root ? pkg : await readPkg(cwd);
    const trackedFiles = checkOnly && needsFiles ? await getTrackedFiles() : null;
    const resolution = await resolveGate(gate, {
      root: cwd,
      pkg: scopedPkg,
      staged,
      commands,
      runner,
      fallbackRoot: root,
      checkOnly,
      trackedFiles,
      placeholders: lifecycle ? (placeholders ?? {}) : null,
    });
    if (!resolution.ok) {
      reject(i, name, gate.adr, { name, status: 'failed', detail: resolution.reason, remedy: resolution.remedy, adr: gate.adr });
      continue;
    }
    if (lifecycle && (resolution.builtin !== undefined || resolution.argv === null || resolution.staged === true)) {
      reject(i, name, gate.adr, {
        name,
        status: 'failed',
        detail: `${resolution.detail ?? 'gate'} cannot run on ${event}: it works on staged or tracked files, and a lifecycle event has none`,
        remedy: `name a command in gates.commands that takes no {files}, or remove "${name}" from ${MANIFEST_FILE} gates.${key}`,
        adr: gate.adr,
      });
      continue;
    }

    if (resolution.builtin !== undefined) {
      phase0.push({ i, name, gate, resolution, cwd, focusedKind: null });
    } else if (resolution.argv === null && focusedKind === null) {
      results[i] = { name, status: 'skipped', detail: resolution.detail, adr: gate.adr, exitCode: null };
    } else if (!resolution.checkOnly && (gate.kind === 'staged' || resolution.staged === true)) {
      phase1.push({ i, name, gate, resolution, cwd, focusedKind: null });
    } else {
      phase2.push({ i, name, gate, resolution, cwd, focusedKind });
    }
  }

  const ctx = {
    root,
    ledgerRoot,
    event,
    runner,
    staged,
    timeouts,
    subjectRevision,
    focusTest,
    pushRanges,
    focusedMode,
    rerun,
    manifest,
    files,
    diffRange,
    treeSnapshotter,
    canUsePreCommitCache,
    getPreCommitEntries,
    concurrency,
    hookEnv,
    failedGate: () => firstFailed,
  };

  const skipRemaining = (tasks) => {
    for (const task of tasks) {
      results[task.i] = {
        name: task.name,
        status: 'skipped',
        detail: `skipped: fail-fast after ${firstFailed} failed`,
        adr: task.gate.adr,
        exitCode: null,
      };
    }
  };

  for (let p0 = 0; p0 < phase0.length; p0 += 1) {
    const task = phase0[p0];
    if (failFast && firstFailed !== null) {
      skipRemaining(phase0.slice(p0));
      break;
    }
    const row = await executeBuiltinTask(task, ctx);
    results[task.i] = row;
    if (row.status === 'failed') noteFailure(task.name);
  }

  if (failFast && firstFailed !== null) {
    skipRemaining(phase1);
  } else {
    for (let p1 = 0; p1 < phase1.length; p1 += 1) {
      const task = phase1[p1];
      if (failFast && firstFailed !== null) {
        skipRemaining(phase1.slice(p1));
        break;
      }
      const targets = task.resolution.targets ?? staged;
      const conflicts = targets.filter((f) => unstaged.has(f));
      if (conflicts.length > 0) {
        results[task.i] = {
          name: task.name,
          status: 'failed',
          detail: `${conflicts.length} staged file(s) also have unstaged changes: ${conflicts.join(', ')}`,
          remedy:
            `stage the whole file (git add ${conflicts[0]}) so the formatter sees all of it, ` +
            'or run the formatter yourself and stage the result',
          adr: task.gate.adr,
        };
        noteFailure(task.name);
        continue;
      }
      const out = await executeProcessTask(task, ctx);
      results[task.i] = out.row;
      if (out.extra) extraAfter.set(task.i, out.extra);
      if (out.failed) noteFailure(task.name);
    }
  }

  if (failFast && firstFailed !== null) {
    skipRemaining(phase2);
  } else if (phase2.length > 0) {
    await treeSnapshotter.get();
    if (canUsePreCommitCache) await getPreCommitEntries();
    const outcomes = await runPool(
      phase2,
      concurrency,
      async (task, _idx, signal) => {
        if (task.fixed !== undefined) {
          if (signal.aborted) {
            const row = { name: task.name, status: 'skipped', detail: `skipped: fail-fast after ${firstFailed} failed`, adr: task.gate.adr, exitCode: null };
            return { row, extra: null, failed: false };
          }
          noteFailure(task.name);
          return { row: task.fixed, extra: null, failed: true };
        }
        const out = await executeProcessTask(task, ctx, { signal });
        if (out.failed) noteFailure(task.name);
        return out;
      },
      { failFast },
    );
    for (let p2 = 0; p2 < phase2.length; p2 += 1) {
      results[phase2[p2].i] = outcomes[p2].row;
    }
  }

  const gates = [];
  for (let i = 0; i < results.length; i += 1) {
    if (results[i] !== undefined) gates.push(results[i]);
    if (extraAfter.has(i)) gates.push(extraAfter.get(i));
  }
  return { event, gates, failed: gates.some((r) => r.status === 'failed') };
}
