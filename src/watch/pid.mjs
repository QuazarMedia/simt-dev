// Watch daemon PID file lifecycle helpers (GH15, ADR-283).

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { localRel } from '../state.mjs';

export const WATCH_PID_FILE = localRel('watch.pid');

export function isPidAlive(pid) {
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

export async function writeWatchPid(root, data) {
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
