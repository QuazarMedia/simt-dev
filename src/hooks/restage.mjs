// Staged/unstaged index inspection and NUL-safe restaging for mutating staged gates.

import { git, gitPaths } from '../sys/git.mjs';

/** Staged paths (Added, Copied, Modified, Renamed), or [] when git cannot answer. */
export async function stagedFiles(root) {
  try {
    return await gitPaths(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  } catch {
    return [];
  }
}

/**
 * Paths whose working-tree copy differs from the index (partial stages).
 * Deleted staged paths are excluded because the index and tree agree they are gone.
 */
export async function unstagedFiles(root) {
  try {
    return new Set(await gitPaths(root, ['diff', '--name-only']));
  } catch {
    return new Set();
  }
}

/**
 * Read staged blob OIDs using `-z` so paths containing spaces, quotes, or non-ASCII
 * characters are never mangled by git's C-quoting.
 */
export async function stagedBlobs(root, files) {
  if (files.length === 0) return new Map();
  try {
    const stdout = await git(root, ['ls-files', '-s', '-z', '--', ...files]);
    const blobs = new Map();
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab === -1) continue;
      const meta = record.slice(0, tab);
      const path = record.slice(tab + 1);
      const [, sha] = meta.trim().split(/\s+/);
      blobs.set(path, sha ?? null);
    }
    return blobs;
  } catch {
    return new Map();
  }
}

/**
 * Stage rewritten files after a mutating staged gate and report only paths whose
 * staged blob OID actually changed.
 */
export async function restage(root, files) {
  if (files.length === 0) return { restaged: [], error: null };
  const before = await stagedBlobs(root, files);
  try {
    await git(root, ['add', '--', ...files]);
  } catch (error) {
    return { restaged: [], error: String(error.stderr ?? error.message ?? error).trim() };
  }
  const after = await stagedBlobs(root, files);
  const restaged = files.filter((f) => before.get(f) !== after.get(f));
  return { restaged, error: null };
}
