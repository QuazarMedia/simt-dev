// Shared read-only watch status and cached diagnostics facts (GH17, ADR-283).
//
// Consumed by `watch status`, `hooks status`, `status`, MCP (`watch_status`,
// `gate_diagnostics`), and Studio (`/api/watch/status`, `/api/watch/diagnostics`)
// so every surface returns the exact same facts with zero repository writes.

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { readDiagnostics } from './diagnostics.mjs';
import { isPidAlive, readWatchPid } from './pid.mjs';
import { WATCH_SOCK_FILE } from './socket.mjs';

export async function watchStatusFacts(root) {
  const resolvedRoot = resolve(root);
  const [pidInfo, diagnostics] = await Promise.all([readWatchPid(resolvedRoot), readDiagnostics(resolvedRoot)]);
  const running = Boolean(pidInfo && isPidAlive(pidInfo.pid));
  const socket = running && existsSync(join(resolvedRoot, WATCH_SOCK_FILE));
  return {
    ok: true,
    root: resolvedRoot,
    running,
    pid: running ? pidInfo.pid : null,
    startedAt: running ? (pidInfo.startedAt ?? null) : null,
    socket,
    sockPath: socket ? WATCH_SOCK_FILE : null,
    failingGates: diagnostics?.failingGates ?? [],
    diagnosticFiles: Object.keys(diagnostics?.files ?? {}).length,
    updatedAt: diagnostics?.updatedAt ?? null,
  };
}

export async function gateDiagnosticsFacts(root) {
  const resolvedRoot = resolve(root);
  const [diagnostics, watch] = await Promise.all([readDiagnostics(resolvedRoot), watchStatusFacts(resolvedRoot)]);
  return {
    ok: true,
    root: resolvedRoot,
    available: diagnostics !== null,
    updatedAt: diagnostics?.updatedAt ?? null,
    tree: diagnostics?.tree ?? null,
    indexTree: diagnostics?.indexTree ?? null,
    failingGates: diagnostics?.failingGates ?? [],
    gates: diagnostics?.gates ?? {},
    files: diagnostics?.files ?? {},
    watchRunning: watch.running,
    socket: watch.socket,
  };
}
