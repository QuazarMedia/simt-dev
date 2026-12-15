// Zero-dependency POSIX fs.watch coalescing engine (GH14, ADR-283).
//
// Uses recursive `fs.watch` on macOS, dynamic per-directory `fs.watch` on Linux
// (automatically watching newly created subdirectories and pruning deleted ones),
// and falls back to bounded stat polling on `EMFILE`/`ENOSPC` or `forcePoll`.

import { watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';

import { createIgnoreFilter } from './ignore.mjs';

const DEFAULT_DEBOUNCE_MS = 350;
const DEFAULT_POLL_MS = 500;

function toRel(root, absPath) {
  return relative(root, absPath).replaceAll('\\', '/');
}

function exists(absPath) {
  return stat(absPath).then(
    () => true,
    (error) => error.code !== 'ENOENT',
  );
}

function isResourceLimitError(err) {
  return err?.code === 'EMFILE' || err?.code === 'ENOSPC' || err?.code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
}

/**
 * Create a debounced, coalescing file watcher over `root`.
 *
 * @param {object} options
 * @param {string} options.root
 * @param {number} [options.debounceMs]
 * @param {number} [options.pollMs]
 * @param {boolean} [options.forcePoll]
 * @param {boolean} [options.forcePerDir]
 * @param {(batch: {changed: string[], deleted: string[], seq: number}) => void | Promise<void>} options.onBatch
 * @param {(err: Error) => void} [options.onError]
 * @param {string[]} [options.extraIgnores]
 */
export function createWatcher({
  root,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  pollMs = DEFAULT_POLL_MS,
  forcePoll = false,
  forcePerDir = false,
  onBatch,
  onError = null,
  extraIgnores = [],
} = {}) {
  const ignore = createIgnoreFilter(root, { extraIgnores });
  const dirWatchers = new Map();
  const statSnapshot = new Map();
  let recursiveWatcher = null;
  let pollTimer = null;
  let debounceTimer = null;
  let closed = false;
  let mode = 'idle';
  let seq = 0;
  let pruned = false;

  const pendingChanged = new Set();
  const pendingDeleted = new Set();
  // Children named after the directory that holds them, as seen to exist: see recordSelfNamed.
  const selfNamedChildren = new Set();

  function scheduleFlush() {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void flush();
    }, debounceMs);
    debounceTimer.unref?.();
  }

  async function flush() {
    if (closed) return null;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pruned) await sweepVanishedDirs();
    if (pendingChanged.size === 0 && pendingDeleted.size === 0) return null;
    const changed = [...pendingChanged].sort();
    const deleted = [...pendingDeleted].filter((p) => !pendingChanged.has(p)).sort();
    pendingChanged.clear();
    pendingDeleted.clear();
    if (changed.length === 0 && deleted.length === 0) return null;
    seq += 1;
    const batch = { changed, deleted, seq };
    await onBatch?.(batch);
    return batch;
  }

  async function recordPath(relPath, { scanNewDir = true } = {}) {
    const clean = String(relPath ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
    if (!clean || clean === '.' || ignore.isIgnored(clean)) return;
    const abs = join(root, clean);
    try {
      const info = await stat(abs);
      if (info.isDirectory()) {
        if (ignore.isIgnored(clean, true)) return;
        if (mode === 'per-dir' && scanNewDir && !dirWatchers.has(abs)) {
          await attachDirTree(abs, { recordFiles: true });
        }
        return;
      }
      pendingDeleted.delete(clean);
      pendingChanged.add(clean);
      scheduleFlush();
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (mode === 'per-dir') {
          for (const [dirAbs, w] of dirWatchers) {
            if (dirAbs === abs || dirAbs.startsWith(`${abs}/`)) {
              w.close();
              dirWatchers.delete(dirAbs);
              pruned = true;
            }
          }
        }
        for (const known of [...selfNamedChildren]) {
          if (known === clean || known.startsWith(`${clean}/`)) selfNamedChildren.delete(known);
        }
        pendingChanged.delete(clean);
        pendingDeleted.add(clean);
        scheduleFlush();
      }
    }
  }

  // Closing a watch rebuilds the one FSEvents stream a process shares on macOS, and an event
  // that lands meanwhile is dropped: under `rm -r`, closing the watch on deep/ for its own
  // deletion swallowed src/'s event for nested/ in 2 runs of 35, and nested/ stayed watched
  // after it was gone. So once a watch is pruned, the next flush prunes any other whose
  // directory went, and reports it deleted.
  async function sweepVanishedDirs() {
    pruned = false;
    for (const dirAbs of [...dirWatchers.keys()]) {
      if (dirWatchers.has(dirAbs) && !(await exists(dirAbs))) await recordPath(toRel(root, dirAbs));
    }
  }

  // A watch names the directory it watches by that directory's own basename when the
  // directory itself changes: macOS reports `change` with it for every entry added or
  // removed, in the recursive watch over a root and a per-directory one alike, and libuv on
  // Linux names a directory's own deletion or move the same way. Read as a child, the name is
  // a deletion that never happened (`src/src`), so it is a child only when one by that name
  // exists or was seen to exist, and the directory's own deletion when it is gone. The event
  // type cannot decide it: trusting `rename` to mean a child went still reported the phantom
  // on the macos-26 CI image for a directory mkdtemp had just made, where macOS 27 sent `change`.
  async function recordSelfNamed(dirAbs, { scanNewDir }) {
    const relDir = toRel(root, dirAbs);
    const childRel = relDir ? `${relDir}/${basename(dirAbs)}` : basename(dirAbs);
    if (await exists(join(dirAbs, basename(dirAbs)))) {
      selfNamedChildren.add(childRel);
      return recordPath(childRel, { scanNewDir });
    }
    if (!(await exists(dirAbs))) return recordPath(relDir);
    if (selfNamedChildren.has(childRel)) return recordPath(childRel, { scanNewDir });
    return undefined;
  }

  async function attachDirTree(dirAbs, { recordFiles = false } = {}) {
    if (closed || dirWatchers.has(dirAbs)) return;
    const relDir = toRel(root, dirAbs);
    if (relDir !== '' && ignore.isIgnored(relDir, true)) return;

    let watcher;
    try {
      watcher = watch(dirAbs, (event, filename) => {
        if (closed || typeof filename !== 'string' || filename === '') return;
        if (filename === basename(dirAbs)) {
          void recordSelfNamed(dirAbs, { scanNewDir: true });
          return;
        }
        const childRel = relDir ? `${relDir}/${filename}` : filename;
        void recordPath(childRel, { scanNewDir: true });
      });
    } catch (error) {
      if (isResourceLimitError(error)) {
        switchToPolling();
        return;
      }
      if (error.code !== 'ENOENT') onError?.(error);
      return;
    }

    watcher.on('error', (error) => {
      if (isResourceLimitError(error)) {
        switchToPolling();
        return;
      }
      watcher.close();
      dirWatchers.delete(dirAbs);
      if (error.code !== 'ENOENT') onError?.(error);
    });
    dirWatchers.set(dirAbs, watcher);

    let entries = [];
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.name === basename(dirAbs)) selfNamedChildren.add(childRel);
      if (entry.isDirectory()) {
        if (!ignore.isIgnored(childRel, true)) {
          await attachDirTree(join(dirAbs, entry.name), { recordFiles });
        }
      } else if (recordFiles && !ignore.isIgnored(childRel, false)) {
        pendingDeleted.delete(childRel);
        pendingChanged.add(childRel);
        scheduleFlush();
      }
    }
  }

  async function scanStatMap(dirAbs, out) {
    const relDir = toRel(root, dirAbs);
    if (relDir !== '' && ignore.isIgnored(relDir, true)) return;
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const childAbs = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (!ignore.isIgnored(childRel, true)) await scanStatMap(childAbs, out);
      } else if (!ignore.isIgnored(childRel, false)) {
        try {
          const info = await stat(childAbs);
          out.set(childRel, `${info.mtimeMs}:${info.size}`);
        } catch {
          // vanished mid-scan
        }
      }
    }
  }

  function closeNativeWatchers() {
    if (recursiveWatcher) {
      recursiveWatcher.close();
      recursiveWatcher = null;
    }
    for (const w of dirWatchers.values()) w.close();
    dirWatchers.clear();
  }

  function switchToPolling() {
    if (closed || mode === 'poll') return Promise.resolve();
    closeNativeWatchers();
    mode = 'poll';
    const tick = async () => {
      if (closed) return;
      const next = new Map();
      await scanStatMap(root, next);
      let dirty = false;
      for (const [path, sig] of next) {
        if (statSnapshot.get(path) !== sig) {
          pendingDeleted.delete(path);
          pendingChanged.add(path);
          dirty = true;
        }
      }
      for (const path of statSnapshot.keys()) {
        if (!next.has(path)) {
          pendingChanged.delete(path);
          pendingDeleted.add(path);
          dirty = true;
        }
      }
      statSnapshot.clear();
      for (const [k, v] of next) statSnapshot.set(k, v);
      if (dirty) scheduleFlush();
      if (!closed) {
        pollTimer = setTimeout(tick, pollMs);
        pollTimer.unref?.();
      }
    };
    return scanStatMap(root, statSnapshot).then(() => {
      if (!closed) {
        pollTimer = setTimeout(tick, pollMs);
        pollTimer.unref?.();
      }
    });
  }

  async function start() {
    if (closed) return;
    if (forcePoll) {
      await switchToPolling();
      return;
    }
    if (!forcePerDir && process.platform === 'darwin') {
      try {
        mode = 'recursive';
        if (await exists(join(root, basename(root)))) selfNamedChildren.add(basename(root));
        recursiveWatcher = watch(root, { recursive: true }, (event, filename) => {
          if (closed || typeof filename !== 'string' || filename === '') return;
          if (filename === basename(root)) {
            void recordSelfNamed(root, { scanNewDir: false });
            return;
          }
          void recordPath(filename, { scanNewDir: false });
        });
        recursiveWatcher.on('error', (error) => {
          if (isResourceLimitError(error)) switchToPolling();
          else onError?.(error);
        });
        return;
      } catch (error) {
        if (!isResourceLimitError(error)) {
          onError?.(error);
        }
      }
    }
    mode = 'per-dir';
    await attachDirTree(root, { recordFiles: false });
  }

  function close() {
    closed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (pollTimer) clearTimeout(pollTimer);
    debounceTimer = null;
    pollTimer = null;
    closeNativeWatchers();
  }

  return {
    start,
    close,
    flush,
    get mode() {
      return mode;
    },
    get watchedDirs() {
      return dirWatchers.size;
    },
  };
}
