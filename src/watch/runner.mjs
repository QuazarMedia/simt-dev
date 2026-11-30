// Background pre-warming watch runner (GH15, ADR-283).
//
// Coordinates POSIX fs.watch batches with:
//   1. Immediate AbortController cancellation of any superseded in-flight gate run
//   2. Incremental live index refresh when stale
//   3. `.simt/local/check.json` cache refresh
//   4. Path-filtered non-mutating `watch.gates` + cancellable focused tests
//   5. Atomic `.simt/local/diagnostics.json` updates & ADR-120 ledger pre-warming

import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { checkRepo } from '../commands/sync.mjs';
import { resolveNodeRunner } from '../ecosystem/node-runner.mjs';
import { matchesGateFilter } from '../hooks/argv-template.mjs';
import { getGate } from '../hooks/gates.mjs';
import { resolveGate } from '../hooks/resolve.mjs';
import { runGate } from '../hooks/runner.mjs';
import { openIndex } from '../index/open.mjs';
import { retrievalMode } from '../index/retrieval-mode.mjs';
import { reindex } from '../index/store.mjs';
import { createTreeSnapshotter, gateConfigDigest, recordRun } from '../ledger/index.mjs';
import { readManifest } from '../projection/manifest.mjs';
import { localRel } from '../state.mjs';
import { appendEvent } from '../state/events.mjs';
import { FocusedRunError, focusedRunTimeoutMs, runFocused } from '../testing/focused-run.mjs';
import { gateTimeoutMs, toolchainIdentity } from '../util/gates.mjs';
import { createWatcher } from './fs-watch.mjs';
import { extractFileDiagnostics, writeDiagnostics } from './diagnostics.mjs';

export const WATCH_PID_FILE = localRel('watch.pid');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function readWatchPid(root) {
  try {
    const raw = await readFile(join(root, WATCH_PID_FILE), 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

async function writeWatchPid(root, data) {
  const path = join(root, WATCH_PID_FILE);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(data)}\n`, 'utf8');
  await rename(tmp, path);
}

export async function stopWatchDaemon(root, { timeoutMs = 2000 } = {}) {
  const info = await readWatchPid(root);
  if (!info || !Number.isInteger(info.pid)) return { stopped: false, pid: null, reason: 'not running' };
  if (!isPidAlive(info.pid)) {
    await rm(join(root, WATCH_PID_FILE), { force: true }).catch(() => {});
    return { stopped: false, pid: info.pid, reason: 'stale pid removed' };
  }
  try { process.kill(info.pid, 'SIGTERM'); } catch { /* exited concurrently */ }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(info.pid)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  await rm(join(root, WATCH_PID_FILE), { force: true }).catch(() => {});
  return { stopped: true, pid: info.pid, reason: 'stopped' };
}

async function readPkgAndRunner(root) {
  let pkg = null;
  try { pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')); } catch { return { pkg: null, runner: null }; }
  const lockfiles = [];
  for (const file of ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json']) {
    try {
      await stat(join(root, file));
      lockfiles.push(file);
    } catch { /* absent is normal */ }
  }
  const runner = resolveNodeRunner({
    lockfiles,
    packageManager: typeof pkg?.packageManager === 'string' ? pkg.packageManager : null,
  }).id;
  return { pkg, runner };
}

function gateKind(name, gate) {
  if (name === 'test' || name === 'coverage') return 'test';
  if (name === 'lint') return 'lint';
  if (name === 'format') return 'format';
  return gate?.kind ?? name;
}

async function refreshIndexIfStale(root, manifest) {
  const opened = await openIndex(root, { build: false }).catch(() => null);
  let needsRefresh = true;
  if (opened?.ok === true) {
    try {
      const status = await opened.status();
      if (status?.ok === true && status.data?.freshness?.state === 'current') {
        needsRefresh = false;
      }
    } finally {
      if (typeof opened.close === 'function') await opened.close();
    }
  }
  if (!needsRefresh) return false;
  const retrieval = retrievalMode(manifest?.brief?.retrieval) ?? 'v3';
  await reindex(root, { retrieval }).catch(() => null);
  return true;
}

/**
 * Start the background watch runner for `root`.
 */
export async function startWatchRunner({
  root,
  debounceMs = null,
  idleTimeoutMin = null,
  forcePoll = false,
  onEvent = null,
  writePid = true,
  onStop = null,
} = {}) {
  const loaded = await readManifest(root);
  const manifest = loaded.manifest ?? {};
  const watchCfg = manifest.watch ?? {};
  const effectiveDebounce = Number.isInteger(debounceMs) && debounceMs > 0
    ? debounceMs
    : (Number.isInteger(watchCfg.debounceMs) && watchCfg.debounceMs > 0 ? watchCfg.debounceMs : 350);
  const effectiveIdleMin = Number.isInteger(idleTimeoutMin) && idleTimeoutMin >= 0
    ? idleTimeoutMin
    : (Number.isInteger(watchCfg.idleTimeoutMin) && watchCfg.idleTimeoutMin >= 0 ? watchCfg.idleTimeoutMin : 30);

  let closed = false;
  let idleTimer = null;
  let activeAbort = null;
  let chain = Promise.resolve();
  let cycleGeneration = 0;

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (closed || effectiveIdleMin <= 0) return;
    idleTimer = setTimeout(() => {
      void stop('idle timeout');
    }, effectiveIdleMin * 60_000);
    idleTimer.unref?.();
  };

  async function runCycle(batch, generation, signal) {
    const startedAt = Date.now();
    const freshManifest = (await readManifest(root)).manifest ?? {};
    const cfg = freshManifest.watch ?? {};
    const watchGates = Array.isArray(cfg.gates) ? cfg.gates : [];
    const runFocusedTests = cfg.focusedTests !== false;
    const prewarmLedger = cfg.prewarmLedger !== false;
    const changed = batch.changed ?? [];

    const stillFresh = () => !closed && !signal.aborted && generation === cycleGeneration;
    if (!stillFresh()) return { cancelled: true };

    const indexRefreshed = await refreshIndexIfStale(root, freshManifest).catch(() => false);
    if (!stillFresh()) return { cancelled: true };

    await checkRepo(root, { writeCache: true }).catch(() => null);
    if (!stillFresh()) return { cancelled: true };

    const snapshotter = createTreeSnapshotter(root);
    const snapshot = await snapshotter.get().catch(() => null);
    if (!stillFresh()) return { cancelled: true };

    const gateResults = {};
    const fileDiagnostics = {};
    const failingGates = [];
    const { pkg, runner } = watchGates.length > 0 ? await readPkgAndRunner(root) : { pkg: null, runner: null };

    for (const gateName of watchGates) {
      if (!stillFresh()) return { cancelled: true };
      const gate = getGate(gateName, freshManifest?.gates?.commands);
      if (!gate || gate.kind === 'staged') continue;

      const filter = {
        paths: gate.paths ?? freshManifest?.gates?.filters?.[gateName]?.paths,
        extensions: gate.extensions ?? freshManifest?.gates?.filters?.[gateName]?.extensions,
      };
      if ((filter.paths?.length > 0 || filter.extensions?.length > 0) && changed.length > 0) {
        if (!changed.some((f) => matchesGateFilter(f, filter))) continue;
      }

      const resolution = await resolveGate(gate, {
        root,
        pkg,
        commands: freshManifest?.gates?.commands,
        runner,
      }).catch(() => null);
      if (!resolution || !resolution.ok) continue;

      const cwd = resolution.cwd ? resolve(root, resolution.cwd) : root;
      const timeoutMs = typeof resolution.timeout === 'number'
        ? resolution.timeout * 1000
        : gateTimeoutMs(freshManifest?.gates?.timeouts, gateName);
      const cmd = typeof resolution.command === 'string' ? resolution.command : (resolution.argv ?? []).join(' ');
      if (!cmd) continue;
      const kind = gateKind(gateName, gate);
      const gateStarted = Date.now();
      const outcome = await runGate(resolution, cwd, timeoutMs, { signal });
      const elapsed = Date.now() - gateStarted;
      if (!stillFresh() || outcome.cancelled) return { cancelled: true };

      const output = `${outcome.stdout ?? ''}\n${outcome.stderr ?? ''}`;
      const passed = outcome.code === 0 && !outcome.timedOut;
      gateResults[gateName] = {
        outcome: passed ? 'passed' : 'failed',
        ms: elapsed,
        summary: passed ? 'passed' : (output.trim().split('\n')[0] || 'failed'),
      };
      if (!passed) {
        failingGates.push(gateName);
        const extracted = extractFileDiagnostics(gateName, output, changed);
        for (const [f, list] of Object.entries(extracted)) {
          fileDiagnostics[f] = [...(fileDiagnostics[f] ?? []), ...list];
        }
      } else if (prewarmLedger && snapshot?.worktreeTree && stillFresh()) {
        const configDigest = gateConfigDigest({
          gate: gateName,
          kind,
          cmd,
          cwd: cwd !== root ? cwd : null,
          staged: false,
        });
        await recordRun(root, {
          gate: gateName,
          kind,
          cmd,
          exit: 0,
          outcome: 'passed',
          ms: elapsed,
          output,
          worktreeTree: snapshot.worktreeTree,
          indexTree: snapshot.indexTree ?? snapshot.worktreeTree,
          toolchain: toolchainIdentity(runner),
          gateConfigDigest: configDigest,
          phase: 'watch',
        });
      }
    }

    if (runFocusedTests && changed.length > 0 && stillFresh()) {
      try {
        const focusedStarted = Date.now();
        const focused = await runFocused(root, {
          files: changed,
          spec: freshManifest?.test?.runner ?? null,
          timeoutMs: focusedRunTimeoutMs(),
          concurrency: freshManifest?.gates?.concurrency ?? null,
          signal,
        });
        const elapsed = Date.now() - focusedStarted;
        if (!stillFresh() || focused.cancelled) return { cancelled: true };

        if (focused.selected.length > 0) {
          const passed = focused.code === 0;
          gateResults['test-focused'] = {
            outcome: passed ? 'passed' : 'failed',
            ms: elapsed,
            summary: `${focused.selected.length} test(s) ${passed ? 'passed' : 'failed'}`,
          };
          if (!passed) {
            failingGates.push('test-focused');
            const extracted = extractFileDiagnostics('test-focused', focused.output, focused.selected);
            for (const [f, list] of Object.entries(extracted)) {
              fileDiagnostics[f] = [...(fileDiagnostics[f] ?? []), ...list];
            }
          } else if (prewarmLedger && snapshot?.worktreeTree && stillFresh()) {
            await recordRun(root, {
              gate: 'test-focused',
              kind: 'test-focused',
              cmd: focused.runs?.[0]?.command ?? 'focused',
              exit: 0,
              outcome: 'passed',
              ms: elapsed,
              output: `${focused.selected.length} focused pass`,
              worktreeTree: snapshot.worktreeTree,
              indexTree: snapshot.indexTree ?? snapshot.worktreeTree,
              phase: 'watch',
            });
          }
        }
      } catch (err) {
        if (!(err instanceof FocusedRunError)) throw err;
      }
    }

    if (!stillFresh()) return { cancelled: true };

    const diagDoc = await writeDiagnostics(root, {
      updatedAt: Date.now(),
      tree: snapshot?.worktreeTree ?? null,
      indexTree: snapshot?.indexTree ?? null,
      failingGates,
      gates: gateResults,
      files: fileDiagnostics,
    });

    const tickData = {
      seq: batch.seq,
      changed,
      deleted: batch.deleted ?? [],
      indexRefreshed,
      failingGates,
      ms: Date.now() - startedAt,
    };
    await appendEvent(root, { kind: 'watch.tick', subject: `${changed.length} changed`, data: tickData }).catch(() => {});
    await appendEvent(root, {
      kind: 'diagnostic.updated',
      subject: `${Object.keys(diagDoc.files).length} file(s)`,
      data: { failingGates, fileCount: Object.keys(diagDoc.files).length },
    }).catch(() => {});
    onEvent?.({ type: 'tick', ...tickData, diagnostics: diagDoc });
    return { cancelled: false, diagnostics: diagDoc, tick: tickData };
  }

  const watcher = createWatcher({
    root,
    debounceMs: effectiveDebounce,
    forcePoll,
    onBatch: (batch) => {
      if (closed) return;
      resetIdleTimer();
      cycleGeneration += 1;
      const gen = cycleGeneration;
      if (activeAbort) activeAbort.abort();
      const controller = new AbortController();
      activeAbort = controller;
      chain = chain
        .catch(() => {})
        .then(() => runCycle(batch, gen, controller.signal));
    },
  });

  async function stop(reason = 'stopped') {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    if (activeAbort) activeAbort.abort();
    watcher.close();
    await chain.catch(() => {});
    if (writePid) {
      await rm(join(root, WATCH_PID_FILE), { force: true }).catch(() => {});
    }
    await appendEvent(root, { kind: 'watch.stopped', subject: reason, data: { reason } }).catch(() => {});
    onEvent?.({ type: 'stopped', reason });
    onStop?.(reason);
  }

  if (writePid) {
    await writeWatchPid(root, {
      pid: process.pid,
      root,
      startedAt: Date.now(),
      debounceMs: effectiveDebounce,
      idleTimeoutMin: effectiveIdleMin,
    });
  }
  await watcher.start();
  resetIdleTimer();
  await appendEvent(root, {
    kind: 'watch.started',
    subject: root,
    data: { mode: watcher.mode, debounceMs: effectiveDebounce, idleTimeoutMin: effectiveIdleMin },
  }).catch(() => {});
  onEvent?.({ type: 'started', mode: watcher.mode, debounceMs: effectiveDebounce });

  return {
    stop,
    flush: () => watcher.flush(),
    waitIdle: () => chain,
    get mode() {
      return watcher.mode;
    },
    get closed() {
      return closed;
    },
  };
}
