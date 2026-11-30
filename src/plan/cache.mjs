import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

import { MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { within } from '../trust/paths.mjs';

const MAX_CACHE_ENTRIES = 64;
const entries = new Map();
const stats = { hits: 0, misses: 0 };

async function digestFile(path) {
  try {
    const bytes = await readFile(path);
    return createHash('sha256').update(bytes).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    return `err:${error.code ?? error.message}`;
  }
}

async function scanDirectoryEntries(root, directories) {
  const files = [];
  for (const dir of directories) {
    let names;
    try {
      names = (await readdir(join(root, dir.path), { recursive: true })).filter((n) => n.endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const rel of names) {
      const full = join(root, dir.path, rel);
      if (!within(root, full).ok) continue;
      let info;
      try {
        info = await stat(full);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      files.push({
        path: relative(root, full).split(sep).join('/'),
        mtimeMs: info.mtimeMs,
        size: info.size,
      });
    }
  }
  return files;
}

export async function computePlanBasis(root, directories, config = null) {
  const resolvedRoot = resolve(root);
  const manifestPath = join(resolvedRoot, MANIFEST_FILE);
  const legacyPath = join(resolvedRoot, MANIFEST_LEGACY);
  const manifestDigest = (await digestFile(manifestPath)) ?? (await digestFile(legacyPath));
  const templateRef = typeof config?.template === 'string' && config.template.endsWith('.json')
    ? join(resolvedRoot, config.template)
    : null;
  const templateDigest = templateRef && within(resolvedRoot, templateRef).ok ? await digestFile(templateRef) : null;
  const files = await scanDirectoryEntries(resolvedRoot, directories);
  const basis = JSON.stringify({ manifestDigest, templateDigest, files });
  return createHash('sha256').update(basis).digest('hex');
}

export async function getOrLoadPlanState(root, { loadFormat, compute, useCache = true } = {}) {
  const resolvedRoot = resolve(root);
  const loaded = await loadFormat(resolvedRoot);
  if (loaded.error) return { root, error: loaded.error, remedy: loaded.remedy };

  if (!useCache) {
    stats.misses += 1;
    return compute(loaded);
  }

  const basisKey = await computePlanBasis(resolvedRoot, loaded.format.directories, loaded.config);
  const cacheKey = `${resolvedRoot}\0${basisKey}`;
  if (entries.has(cacheKey)) {
    const cached = entries.get(cacheKey);
    // Refresh LRU order.
    entries.delete(cacheKey);
    entries.set(cacheKey, cached);
    stats.hits += 1;
    return cached;
  }

  stats.misses += 1;
  const result = await compute(loaded);
  if (!result.error) {
    entries.set(cacheKey, result);
    if (entries.size > MAX_CACHE_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
  }
  return result;
}

export function invalidatePlanCache(root = null) {
  if (root == null) {
    entries.clear();
    return;
  }
  const prefix = `${resolve(root)}\0`;
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
}

export function getPlanCacheStats() {
  return { ...stats, size: entries.size };
}

export function resetPlanCacheStats() {
  stats.hits = 0;
  stats.misses = 0;
}
