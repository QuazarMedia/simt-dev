// The tree a pre-push gate runs in.
//
// A pre-push gate runs against the COMMITTED tree, not the working one. Uncommitted work
// must not block the push of previous commits: a gate that fails on WIP the author has not
// committed is blocking a push it does not own. When HEAD is clean and matches the pushed
// revision, running directly in the checkout avoids worktree overhead altogether.

import { lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { git, gitText } from '../sys/git.mjs';

const WORKSPACE_SKIP_DIRS = new Set(['.git', 'node_modules', '.simt', '.venv', 'venv', '.gradle', 'dist', 'build', 'target']);
const MAX_NESTED_DEPTH = 3;

async function pathExists(p) {
  return stat(p).then(
    () => true,
    () => false,
  );
}

async function linkExists(p) {
  return lstat(p).then(
    () => true,
    () => false,
  );
}

async function linkIfMissing(src, dest) {
  if (!(await pathExists(src))) return false;
  if (await linkExists(dest)) return false;
  await mkdir(dirname(dest), { recursive: true }).catch(() => {});
  return symlink(src, dest).then(
    () => true,
    () => false,
  );
}

async function findNestedNodeModules(root, dir = root, depth = 0, found = []) {
  if (depth >= MAX_NESTED_DEPTH) return found;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (WORKSPACE_SKIP_DIRS.has(entry.name)) continue;
    const sub = join(dir, entry.name);
    const nm = join(sub, 'node_modules');
    if (await pathExists(nm)) {
      found.push(relative(root, nm));
    }
    await findNestedNodeModules(root, sub, depth + 1, found);
  }
  return found;
}

function isContainedRelative(rootReal, targetReal, rawRel) {
  if (typeof rawRel !== 'string' || rawRel.trim() === '' || isAbsolute(rawRel)) return false;
  const rel = relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function linkEcosystemCaches(root, worktreePath, declaredSymlinks = []) {
  const candidates = new Set(['node_modules', '.venv', 'venv', '.gradle']);
  for (const nested of await findNestedNodeModules(root)) {
    candidates.add(nested);
  }
  for (const rel of candidates) {
    // Only link nested node_modules if that package directory exists in the target revision.
    if (rel.includes('/') && rel.endsWith('/node_modules')) {
      const parentInTree = join(worktreePath, dirname(rel));
      if (!(await pathExists(parentInTree))) continue;
    }
    await linkIfMissing(join(root, rel), join(worktreePath, rel));
  }
  if (!Array.isArray(declaredSymlinks) || declaredSymlinks.length === 0) return;
  const rootReal = await realpath(root).catch(() => resolve(root));
  for (const raw of declaredSymlinks) {
    if (typeof raw !== 'string' || raw.trim() === '' || isAbsolute(raw)) continue;
    const src = resolve(root, raw);
    const relLexical = relative(resolve(root), src);
    if (relLexical === '' || relLexical.startsWith('..') || isAbsolute(relLexical)) continue;
    const srcReal = await realpath(src).catch(() => null);
    if (srcReal === null || !isContainedRelative(rootReal, srcReal, raw)) continue;
    await linkIfMissing(src, join(worktreePath, relLexical));
  }
}

/**
 * Read `simt.json` (or legacy `simt-dev.json`) directly from a git revision without
 * materializing a full worktree.
 */
export async function readManifestAtRevision(root, revision) {
  for (const file of [MANIFEST_FILE, MANIFEST_LEGACY]) {
    let text;
    try {
      text = await git(root, ['show', `${revision}:${file}`]);
    } catch (error) {
      const msg = String(error?.stderr ?? error?.message ?? '');
      if (/does not exist in|exists on disk, but not in/i.test(msg)) continue;
      return { manifest: null, exists: false, error: msg.trim(), unreadableRevision: true };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { manifest: null, exists: true, error: `unparseable: ${error.message}` };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { manifest: null, exists: true, error: 'manifest must be a JSON object' };
    }
    return { manifest: parsed, exists: true, error: null };
  }
  return { manifest: null, exists: false, error: null };
}

/**
 * True when `revision` is the current `HEAD` commit AND the working tree has no tracked,
 * staged, or untracked changes, so gates can run directly in `root` with zero worktree.
 */
export async function isCleanHead(root, revision) {
  const head = await gitText(root, ['rev-parse', 'HEAD']).catch(() => null);
  if (head === null) return false;
  if (revision !== head && revision !== 'HEAD') return false;
  try {
    const status = await git(root, ['status', '--porcelain']);
    return String(status) === '';
  } catch {
    return false;
  }
}

/**
 * Materialize a detached worktree at one revision so a gate runs against the tree being
 * pushed, not the working one. Ecosystem directories (`node_modules`, nested workspace
 * `node_modules`, `.venv`, `venv`, `.gradle`, and declared `gates.worktreeSymlinks`) are
 * symlinked in when present in `root`.
 */
async function materializeHeadWorktree(root, revision, { symlinks = [] } = {}) {
  const path = await mkdtemp(join(tmpdir(), 'head-gate-'));
  try {
    await git(root, ['worktree', 'add', '--detach', path, revision]);
  } catch (error) {
    await rm(path, { recursive: true, force: true }).catch(() => {});
    return { path: null, error: `git worktree add failed for ${revision}: ${String(error.stderr ?? error.message).trim()}` };
  }
  await linkEcosystemCaches(root, path, symlinks);
  return { path };
}

async function removeHeadWorktree(root, path) {
  await git(root, ['worktree', 'remove', '--force', path]).catch(async () => {
    await rm(path, { recursive: true, force: true }).catch(() => {});
    await git(root, ['worktree', 'prune']).catch(() => {});
  });
}

/**
 * Open the tree a pre-push run executes in, and the way to close it.
 *
 * Uses the clean-HEAD fast path when `allowCleanHead` is enabled, `revision === HEAD`,
 * and `git status --porcelain` is empty; otherwise materializes a detached worktree.
 */
export async function preparePushTree(root, revision = 'HEAD', { allowCleanHead = true, symlinks = [] } = {}) {
  if (allowCleanHead && (await isCleanHead(root, revision))) {
    return {
      path: root,
      cleanHead: true,
      done: async () => {},
    };
  }
  const materialized = await materializeHeadWorktree(root, revision, { symlinks });
  if (materialized.path === null) {
    return {
      path: null,
      error: materialized.error,
      gate: {
        name: 'head',
        status: 'failed',
        detail: materialized.error,
        remedy: `make sure ${revision} is a commit this repository can check out, then push again`,
        adr: null,
      },
    };
  }
  return {
    path: materialized.path,
    cleanHead: false,
    done: () => removeHeadWorktree(root, materialized.path),
  };
}
