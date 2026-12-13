// Keeping the references to a moved document true.
//
// Moving a document breaks two kinds of reference: those other files hold to it, and those it
// holds to everything else, because its relative links were written for the directory it left.
// Both are rewritten here from one rule, and the rule is deliberately narrow, since a rewrite
// that guesses is worse than a link that stays broken and is reported:
//
//   - A Markdown link target is rewritten only when it resolves to the moved document, or, in
//     the moved document itself, to a file that exists. A link that was already broken is not
//     "repaired" into something else.
//   - An exact repository-relative path written in prose or in a code span is rewritten, but
//     only as a whole path: `docs/plans/a.md` inside `old/docs/plans/a.md`, or followed by
//     `.bak`, is another file.
//   - Fenced code, a generated region and every file that is not Markdown are never edited.
//     A reference found there is reported instead, with the reason it was left.
//
// Only git-tracked files are read, in path order, so the result depends on the repository and
// on nothing else.

import { existsSync, readFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

import { regionSpans } from '../projection/markers.mjs';
import { gitPaths } from '../sys/git.mjs';
import { escapeRegExp } from './parser.mjs';

/** Extensions read for a stray reference, whatever the stack. */
const COMMON_EXTENSIONS = new Set(['.md', '.txt']);
/** Further extensions, keyed by the stack name in simt.json. */
const STACK_EXTENSIONS = {
  node: ['.mjs', '.js', '.ts', '.json'],
  python: ['.py', '.toml'],
};
/** The only extension whose content is rewritten: links in it are links, not code. */
const REWRITABLE = '.md';

const SCHEME_OR_ANCHOR = /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i;
const CODE_SPAN = /(`+)[^`\n]*?\1/g;
const INLINE_LINK = /(\]\()([ \t]*)(<[^<>\n]*>|[^()\s<>]+)/g;
const LINK_DEFINITION = /^(\s{0,3}\[[^\]\n]+\]:[ \t]*)(<[^<>\n]*>|\S+)/;

function extname(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function scanExtensions(root) {
  const extensions = new Set(COMMON_EXTENSIONS);
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'simt.json'), 'utf8'));
    for (const stack of Array.isArray(manifest.stack) ? manifest.stack : []) {
      for (const extension of STACK_EXTENSIONS[stack] ?? []) extensions.add(extension);
    }
  } catch {
    // no simt.json, or one that does not parse: the common extensions only
  }
  return extensions;
}

/**
 * Where a link target would point after the move, or null when it should be left alone.
 *
 * `dir` is where the file holding the link was, `newDir` where it will be; they differ only
 * for the moved document. A relative target is re-expressed from `newDir`, keeping the way it
 * was written: a leading `./`, a trailing `/`, `<...>`, percent-escapes, a fragment or a query.
 */
function retarget(raw, { dir, newDir, from, to, exists }) {
  const wrapped = raw.startsWith('<');
  const value = wrapped ? raw.slice(1, -1) : raw;
  if (value === '' || SCHEME_OR_ANCHOR.test(value)) return null;
  const cut = value.search(/[?#]/);
  const written = cut < 0 ? value : value.slice(0, cut);
  if (written === '') return null;
  const suffix = cut < 0 ? '' : value.slice(cut);
  let decoded;
  try {
    decoded = decodeURI(written);
  } catch {
    return null;
  }
  const absolute = decoded.startsWith('/');
  const path = posix.normalize(absolute ? decoded.slice(1) : posix.join(dir, decoded)).replace(/\/$/, '');
  if (path === '' || path === '..' || path.startsWith('../')) return null;

  const target = path === from ? to : path;
  if (target === path && (absolute || dir === newDir || !exists(path))) return null;

  let next = absolute ? `/${target}` : posix.relative(newDir, target) || '.';
  if (!absolute && written.startsWith('./') && !next.startsWith('../')) next = `./${next}`;
  if (decoded.endsWith('/') && !next.endsWith('/')) next += '/';
  if (decoded !== written) next = encodeURI(next);
  const result = wrapped ? `<${next}${suffix}>` : `${next}${suffix}`;
  return result === raw ? null : result;
}

/**
 * Every edit one line of Markdown calls for, ordered by position.
 *
 * A link target is judged by where it resolves, so the exact-path rule never reaches inside
 * one: `](docs/a.md)` written in `docs/` points at `docs/docs/a.md`, and finding the string
 * `docs/a.md` in it is no reason to decide it meant the other file.
 */
function lineEdits(line, context) {
  const masked = line.replace(CODE_SPAN, (span) => ' '.repeat(span.length));
  const targets = [];
  for (const match of masked.matchAll(INLINE_LINK)) {
    targets.push({ start: match.index + match[1].length + match[2].length, raw: match[3] });
  }
  const definition = LINK_DEFINITION.exec(masked);
  if (definition) targets.push({ start: definition[1].length, raw: definition[2] });

  const edits = [];
  for (const { start, raw } of targets) {
    const after = retarget(raw, context);
    if (after !== null) edits.push({ start, end: start + raw.length, kind: 'link', before: raw, after });
  }
  for (const match of line.matchAll(context.mention)) {
    const start = match.index;
    const end = start + match[0].length;
    if (targets.some((target) => start < target.start + target.raw.length && target.start < end)) continue;
    edits.push({ start, end, kind: 'path', before: match[0], after: context.to });
  }
  return edits.sort((a, b) => a.start - b.start);
}

/** Line indexes that must not be edited, with the reason. */
function protectedLines(text, lines) {
  const reasons = new Map();
  let fence = null;
  lines.forEach((line, index) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      reasons.set(index, 'inside a code block');
      if (marker && marker[1][0] === fence.char && marker[1].length >= fence.length && line.slice(marker[0].length).trim() === '') fence = null;
    } else if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      reasons.set(index, 'inside a code block');
    }
  });
  for (const { start, end } of regionSpans(text).spans) {
    for (let line = start; line <= end; line += 1) if (!reasons.has(line - 1)) reasons.set(line - 1, 'inside a generated region');
  }
  return reasons;
}

/** Does `line` write `from` anywhere an edit did not take care of? */
function hasStray(line, edits, from) {
  for (let at = line.indexOf(from); at >= 0; at = line.indexOf(from, at + 1)) {
    if (!edits.some((edit) => edit.start <= at && at < edit.end)) return true;
  }
  return false;
}

/**
 * Rewrite the references in one file's text.
 *
 * @param {string} text
 * @param {{rewrite: boolean, from: string, to: string, dir: string, newDir: string, exists: (path: string) => boolean, mention: RegExp}} context
 * @returns {{text: string, changes: Array<{line: number, kind: string, before: string, after: string}>, left: Array<{line: number, reason: string}>}}
 */
export function relinkText(text, context) {
  const lines = text.split('\n');
  const held = context.rewrite ? protectedLines(text, lines) : null;
  const changes = [];
  const left = [];
  const out = lines.map((line, index) => {
    const edits = context.rewrite ? lineEdits(line, context) : [];
    const reason = !context.rewrite ? 'not a Markdown file' : (held.get(index) ?? null);
    if (reason !== null) {
      if (edits.length > 0 || line.includes(context.from)) left.push({ line: index + 1, reason });
      return line;
    }
    if (hasStray(line, edits, context.from)) left.push({ line: index + 1, reason: 'not a whole path or a link' });
    if (edits.length === 0) return line;
    let next = line;
    for (const edit of [...edits].reverse()) next = next.slice(0, edit.start) + edit.after + next.slice(edit.end);
    for (const edit of edits) changes.push({ line: index + 1, kind: edit.kind, before: edit.before, after: edit.after });
    return next;
  });
  return { text: out.join('\n'), changes, left };
}

function contextFor(base, file, rewrite) {
  const dir = dirname(file);
  return { ...base, rewrite, dir, newDir: dir };
}

/**
 * Plan every reference rewrite a move from `from` to `to` (repository-relative, `/`-separated)
 * calls for. Nothing is written.
 *
 * @param {string} root
 * @param {{from: string, to: string, movedText: string}} move `movedText` is the document as
 *   it will be written at `to`
 * @returns {Promise<{checked: boolean, scanned: number, moved: {file: string, text: string, changes: object[]}, files: Array<{file: string, text: string, changes: object[]}>, left: Array<{file: string, line: number, reason: string}>}>}
 */
export async function planRelinks(root, { from, to, movedText }) {
  const known = new Map();
  const exists = (path) => {
    if (!known.has(path)) known.set(path, existsSync(join(root, path)));
    return known.get(path);
  };
  const base = {
    from,
    to,
    exists,
    mention: new RegExp(`(?<![\\w./\\\\-])${escapeRegExp(from)}(?![\\w/\\\\-]|\\.\\w)`, 'g'),
  };

  const movedResult = relinkText(movedText, { ...base, rewrite: true, dir: dirname(from), newDir: dirname(to) });
  const result = {
    checked: false,
    scanned: 0,
    moved: { file: to, text: movedResult.text, changes: movedResult.changes },
    files: [],
    left: movedResult.left.map((entry) => ({ file: to, ...entry })),
  };

  const tracked = await gitPaths(root, ['ls-files'], { allowFailure: true });
  if (tracked === null) return result;
  result.checked = true;

  const extensions = scanExtensions(root);
  const needle = posix.basename(from);
  for (const file of tracked.sort()) {
    if (file === from || !extensions.has(extname(file))) continue;
    result.scanned += 1;
    const absolute = join(root, file);
    let text;
    try {
      if (!(await lstat(absolute)).isFile()) continue;
      text = await readFile(absolute, 'utf8');
    } catch {
      continue;
    }
    if (!text.includes(needle)) continue;
    const outcome = relinkText(text, contextFor(base, file, extname(file) === REWRITABLE));
    if (outcome.changes.length > 0) result.files.push({ file, text: outcome.text, changes: outcome.changes });
    result.left.push(...outcome.left.map((entry) => ({ file, ...entry })));
  }
  return result;
}

/** The part of a relink plan a result and a report carry: what changes, without the new text. */
export function describeRelinks(plan) {
  const files = [plan.moved, ...plan.files].filter((entry) => entry.changes.length > 0);
  return {
    checked: plan.checked,
    scanned: plan.scanned,
    changes: files.reduce((total, entry) => total + entry.changes.length, 0),
    files: files.map(({ file, changes }) => ({ file, changes })),
    left: plan.left,
  };
}

/** The report lines for the reference part of an archive, before and after it is applied. */
export function relinkLines(links, applied) {
  if (!links.checked) return ['links    not checked: this is not a git repository, so there is no list of files to read'];
  const verb = applied ? 'updated' : 'to update';
  const lines = [
    links.changes === 0
      ? `links    nothing to update  (${links.scanned} file(s) read)`
      : `links    ${links.changes} ${verb} in ${links.files.length} file(s)  (${links.scanned} file(s) read)`,
  ];
  for (const { file, changes } of links.files) {
    lines.push(`  ${file}`);
    for (const change of changes) lines.push(`    line ${String(change.line).padEnd(4)} ${change.kind.padEnd(5)} ${change.before} -> ${change.after}`);
  }
  if (links.left.length > 0) {
    lines.push(`left     ${links.left.length} reference(s) not changed; update them by hand if they should follow the move`);
    for (const entry of links.left) lines.push(`  ${entry.file}:${entry.line}  ${entry.reason}`);
  }
  return lines;
}
