// Bounds the preindexed base cache. Every source change yields a new cache key and a full set of
// built bases (tens of GB), and nothing else ever removes the keys a change left behind.
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_CACHE_KEEP = 2;
const CACHE_KEY = /^[0-9a-f]{64}$/;

// Only a directory named like a cache key is ever removed: SIMT_CACHE_DIR may be a shared
// directory, and anything else in it belongs to someone else.
export async function pruneCacheKeys(cacheRoot, currentKey, keep = DEFAULT_CACHE_KEEP) {
  if (!CACHE_KEY.test(currentKey)) throw new Error(`not a cache key: ${currentKey}`);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--cache-keep must be an integer of at least 1');
  const current = join(cacheRoot, currentKey);
  // Touching is what makes "recently used" true for a key whose bases were all reused.
  await mkdir(current, { recursive: true });
  const now = new Date();
  await utimes(current, now, now);
  const others = [];
  for (const entry of await readdir(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !CACHE_KEY.test(entry.name) || entry.name === currentKey) continue;
    others.push({ name: entry.name, used: (await stat(join(cacheRoot, entry.name))).mtimeMs });
  }
  others.sort((a, b) => b.used - a.used || (a.name < b.name ? -1 : 1));
  const removed = others.slice(keep - 1).map(({ name }) => name);
  await Promise.all(removed.map((name) => rm(join(cacheRoot, name), { recursive: true, force: true })));
  return removed;
}
