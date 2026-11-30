// Safe {files} argv tokenization, POSIX ARG_MAX chunking, and gate path/extension filtering.

import { extname } from 'node:path';

import { matchesGlob } from '../resolve/resolve.mjs';

export const DEFAULT_MAX_ARG_BYTES = 64 * 1024;

/**
 * Parse a command string into direct argv tokens without invoking a shell.
 * Refuses unquoted shell operators (`;`, `|`, `&`, `>`, `<`, backtick, `$()`) and
 * unclosed quotes so `{files}` templates can never trigger shell interpolation.
 */
export function tokenizeArgv(cmd) {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '"' || next === '\\' || next === '$') {
          cur += next;
          i += 1;
        } else {
          cur += ch;
        }
      } else {
        cur += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += cmd[i + 1];
      i += 1;
      inToken = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '`' || (ch === '$' && cmd[i + 1] === '(')) {
      return { ok: false, reason: 'shell operators are not allowed in {files} templates; specify a direct executable and flags' };
    }
    cur += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, reason: 'unclosed quote in command template' };
  }
  if (inToken) tokens.push(cur);
  if (tokens.length === 0) {
    return { ok: false, reason: 'empty command template' };
  }
  return { ok: true, tokens };
}

export function hasFilesPlaceholder(cmd) {
  return typeof cmd === 'string' && /(?:^|\s)\{files\}(?:\s|$)/.test(cmd);
}

/**
 * Expand `{files}` in `baseTokens` into one or more direct argv arrays bounded by `maxBytes`.
 */
export function chunkFilesForArgv(baseTokens, files, { maxBytes = DEFAULT_MAX_ARG_BYTES } = {}) {
  const slot = baseTokens.indexOf('{files}');
  if (slot === -1) return [baseTokens];
  if (files.length === 0) return [];

  const before = baseTokens.slice(0, slot);
  const after = baseTokens.slice(slot + 1);
  let fixedBytes = 0;
  for (const tok of before) fixedBytes += Buffer.byteLength(tok, 'utf8') + 1;
  for (const tok of after) fixedBytes += Buffer.byteLength(tok, 'utf8') + 1;

  const chunks = [];
  let current = [];
  let currentBytes = fixedBytes;

  for (const file of files) {
    const cost = Buffer.byteLength(file, 'utf8') + 1;
    if (current.length > 0 && currentBytes + cost > maxBytes) {
      chunks.push([...before, ...current, ...after]);
      current = [];
      currentBytes = fixedBytes;
    }
    current.push(file);
    currentBytes += cost;
  }
  if (current.length > 0) {
    chunks.push([...before, ...current, ...after]);
  }
  return chunks;
}

export function matchesGateFilter(filePath, filter) {
  if (!filter) return true;
  const hasPaths = Array.isArray(filter.paths) && filter.paths.length > 0;
  const hasExts = Array.isArray(filter.extensions) && filter.extensions.length > 0;
  if (!hasPaths && !hasExts) return true;

  if (hasPaths && !filter.paths.some((glob) => matchesGlob(filePath, glob))) {
    return false;
  }
  if (hasExts) {
    const ext = extname(filePath).toLowerCase();
    const allowed = new Set(filter.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)));
    if (!allowed.has(ext)) return false;
  }
  return true;
}

export function mergeGateFilters(manifestFilter, cmdSpec) {
  const paths = cmdSpec?.paths ?? manifestFilter?.paths ?? null;
  const extensions = cmdSpec?.extensions ?? manifestFilter?.extensions ?? null;
  if (!paths && !extensions) return null;
  return { paths, extensions };
}
