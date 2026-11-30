// Deterministic watch ignore filter (GH14, ADR-283).
//
// Excludes VCS state, tool-local caches, dependency trees, and patterns from
// `.gitignore` / `.simtignore` so ledger writes and build outputs never loop.

import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  '.simt',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
]);

function globToRegExp(glob) {
  let re = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      continue;
    }
    re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  return new RegExp(re);
}

function parseIgnoreFile(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const patterns = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const dirOnly = trimmed.endsWith('/');
    const clean = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    patterns.push({
      dirOnly,
      hasSlash: clean.includes('/'),
      re: globToRegExp(clean),
    });
  }
  return patterns;
}

/**
 * Create a deterministic ignore predicate for repository-relative paths.
 */
export function createIgnoreFilter(root, { extraIgnores = [] } = {}) {
  const filePatterns = [
    ...parseIgnoreFile(join(root, '.gitignore')),
    ...parseIgnoreFile(join(root, '.simtignore')),
  ];
  const extra = (Array.isArray(extraIgnores) ? extraIgnores : [])
    .filter((p) => typeof p === 'string' && p.trim() !== '')
    .map((p) => {
      const clean = p.trim().replace(/^\/+/, '').replace(/\/+$/, '');
      return { dirOnly: false, hasSlash: clean.includes('/'), re: globToRegExp(clean) };
    });
  const patterns = [...filePatterns, ...extra];

  return {
    isIgnored(relPath, isDir = false) {
      const norm = String(relPath ?? '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
      if (!norm || norm === '.') return false;
      const parts = norm.split('/');
      if (parts.some((part) => DEFAULT_IGNORE_DIRS.has(part))) return true;
      const name = basename(norm);
      for (const pat of patterns) {
        if (pat.dirOnly && !isDir && !parts.slice(0, -1).some((part) => pat.re.test(part))) {
          continue;
        }
        if (pat.hasSlash) {
          if (pat.re.test(norm) || parts.some((_, idx) => pat.re.test(parts.slice(0, idx + 1).join('/')))) {
            return true;
          }
        } else if (pat.re.test(name) || parts.some((part) => pat.re.test(part))) {
          return true;
        }
      }
      return false;
    },
  };
}
