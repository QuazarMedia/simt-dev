import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';

import { matchGlob } from '../index/govern.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { within } from '../trust/paths.mjs';
import { DEFAULT_ARCHIVE_DIRECTORY } from './config.mjs';

export function docNumber(name) {
  const digits = /^0*(\d+)(?:[-_.]|$)/.exec(String(name ?? ''));
  return digits ? Number(digits[1]) : null;
}

function isIgnored(ignore, relativePath, relInDir, name) {
  if (!Array.isArray(ignore) || ignore.length === 0) return false;
  for (const raw of ignore) {
    const pattern = String(raw ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
    if (pattern === '') continue;
    if (matchGlob(pattern, relativePath) || matchGlob(pattern, relInDir)) return true;
    if (!pattern.includes('/') && matchGlob(pattern, name)) return true;
  }
  return false;
}

export async function readDocuments(root, directories, limits = null, archiveDirectory = DEFAULT_ARCHIVE_DIRECTORY) {
  const maxFiles = limits?.maxFiles ?? Infinity;
  const maxFileBytes = limits?.maxFileBytes ?? Infinity;
  const maxTotalBytes = limits?.maxTotalBytes ?? Infinity;
  const ignore = limits?.ignore ?? [];

  const candidates = [];
  for (const dir of directories) {
    let names;
    try {
      names = (await readdir(join(root, dir.path), { recursive: true })).filter((name) => name.endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const rel of names) {
      const relInDir = rel.split(sep).join('/');
      const path = join(root, dir.path, rel);
      const name = basename(path);
      const relativePath = relative(root, path).split(sep).join('/');
      if (isIgnored(ignore, relativePath, relInDir, name)) continue;
      if (!within(root, path).ok) continue;
      let info;
      try {
        info = await stat(path);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      candidates.push({ dir, path, name, relativePath, size: info.size });
    }
  }

  if (candidates.length > maxFiles) {
    return {
      docs: [],
      error: `plan directories hold ${candidates.length} Markdown files, exceeding plans.limits.maxFiles (${maxFiles})`,
      remedy: `raise plans.limits.maxFiles or add patterns to plans.limits.ignore in ${MANIFEST_FILE}, or run: ${CLI} conf show plans.limits`,
    };
  }

  let totalBytes = 0;
  for (const item of candidates) {
    if (item.size > maxFileBytes) {
      return {
        docs: [],
        error: `${item.relativePath} (${item.size} bytes) exceeds plans.limits.maxFileBytes (${maxFileBytes})`,
        remedy: `raise plans.limits.maxFileBytes or ignore ${item.relativePath} under plans.limits.ignore in ${MANIFEST_FILE}`,
      };
    }
    totalBytes += item.size;
    if (totalBytes > maxTotalBytes) {
      return {
        docs: [],
        error: `plan Markdown files exceed plans.limits.maxTotalBytes (${maxTotalBytes})`,
        remedy: `raise plans.limits.maxTotalBytes or add patterns to plans.limits.ignore in ${MANIFEST_FILE}`,
      };
    }
  }

  const loaded = await Promise.all(candidates.map(async (item) => {
    try {
      const text = await readFile(item.path, 'utf8');
      const heading = text.split('\n').find((line) => /^#\s+/.test(line))?.trim() ?? '';
      return {
        kind: item.dir.kind,
        name: item.name,
        path: item.path,
        relativePath: item.relativePath,
        number: docNumber(item.name),
        heading,
        title: heading.replace(/^#\s+/, '') || null,
        // Directory segments only: a file whose own name equals the configured directory is
        // still a live document.
        archived: item.relativePath.split('/').slice(0, -1).includes(archiveDirectory),
        text,
      };
    } catch {
      return null;
    }
  }));

  return { docs: loaded.filter(Boolean) };
}
