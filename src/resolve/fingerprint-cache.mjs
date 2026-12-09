import { randomUUID } from 'node:crypto';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { dirtyPaths } from '../commands/skills.mjs';
import { STATE_DIR } from '../name.mjs';
import { LOCAL_DIR, isRuntimePath } from '../state.mjs';
import { fingerprint } from './fingerprint.mjs';

export const FINGERPRINT_CACHE_FILE = join(LOCAL_DIR, 'fingerprint.json');
const CACHE_VERSION = 1;

async function statToken(path) {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return '-';
  }
}

async function rawGitIndexStamp(root) {
  const dotGit = join(root, '.git');
  let gitDir = null;
  try {
    const info = await stat(dotGit);
    if (info.isDirectory()) gitDir = dotGit;
    else if (info.isFile()) {
      const text = await readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (match) gitDir = resolve(root, match[1].trim());
    }
  } catch {
    return null;
  }
  if (!gitDir) return null;
  const stamp = await statToken(join(gitDir, 'index'));
  return stamp === '-' ? null : stamp;
}

async function computeCacheKey(root, { gitIndexStat = null, dirty = null } = {}) {
  const [idxStamp, rootStat, pkgStat, manifestStat, legacyManifestStat, rawDirty] = await Promise.all([
    gitIndexStat ? Promise.resolve(gitIndexStat) : rawGitIndexStamp(root),
    statToken(root),
    statToken(join(root, 'package.json')),
    statToken(join(root, 'simt.json')),
    statToken(join(root, STATE_DIR, 'manifest.json')),
    dirty !== null ? Promise.resolve(dirty) : dirtyPaths(root),
  ]);
  if (!idxStamp) return null;
  const cleanDirty = (rawDirty ?? [])
    .filter((p) => !isRuntimePath(p))
    .sort();
  return JSON.stringify({
    v: CACHE_VERSION,
    idx: idxStamp,
    root: rootStat,
    pkg: pkgStat,
    manifest: manifestStat,
    legacyManifest: legacyManifestStat,
    dirty: cleanDirty,
  });
}

/**
 * Return `fingerprint(root)` backed by `.simt/local/fingerprint.json`.
 * Invalidates immediately when `.git/index`, `package.json`, `simt.json`,
 * `.simt/manifest.json`, root directory entries, or dirty worktree paths change.
 */
export async function readCachedFingerprint(root, { trackedPaths = null, gitIndexStat = null, dirty = null } = {}) {
  if (trackedPaths !== null) return fingerprint(root, { trackedPaths });
  const key = await computeCacheKey(root, { gitIndexStat, dirty });
  const cachePath = join(root, FINGERPRINT_CACHE_FILE);
  if (key !== null) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8'));
      if (cached?.key === key && cached?.value && !cached.value.error) {
        return cached.value;
      }
    } catch {
      // Cache absent or unreadable: compute fresh fingerprint below.
    }
  }
  const value = await fingerprint(root);
  if (key !== null && !value?.error) {
    try {
      const localInfo = await stat(join(root, LOCAL_DIR));
      if (localInfo.isDirectory()) {
        const tmp = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmp, JSON.stringify({ key, value }), 'utf8');
        await rename(tmp, cachePath);
      }
    } catch {
      // Read-only or unindexed repository: skip persisting the optional cache.
    }
  }
  return value;
}
