// The uncommitted changes in a work tree, read once.
//
// The diff checkers used to parse the text of `git diff` with a pattern that needs `a/` and
// `b/` prefixes, once per marker. A `diff.noprefix` setting made every file vanish from the
// parse, a diff over the buffer threw and the salvage of its partial stdout never worked, an
// unborn HEAD made `git diff HEAD` fail, a rename recorded only the new path, and an added
// line that began `++` was read as a header. Each of those turned a finding into silence.
//
// So the file list comes from `--raw -z`, which has no prefixes and names both ends of a
// rename, and the added lines are read from a patch whose prefixes are passed explicitly and
// whose size is bounded. A file whose lines cannot be read within the bound says so
// (`overflow`) instead of reading as unchanged.

import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { git, gitPaths } from '../sys/git.mjs';

/** The most added text read for one file. Past it the file is reported, not skipped. */
export const ADDED_TEXT_BOUND = 8 * 1024 * 1024;

const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged' };
const GITLINK = '160000';
const NUMSTAT = /^(\d+|-)\t(\d+|-)\t(.*)$/su;

// `--src-prefix` and `--dst-prefix` override `diff.noprefix` and `diff.mnemonicPrefix`;
// `--no-textconv` and `--no-ext-diff` keep a configured converter out of the bytes read.
const PATCH_FLAGS = [
  'diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv',
  '--src-prefix=a/', '--dst-prefix=b/', '--relative', '--find-renames',
];
const LIST_FLAGS = [
  'diff', '--raw', '--numstat', '-z', '--no-color', '--no-ext-diff', '--no-textconv',
  '--relative', '--find-renames',
];
// `git diff` may refresh the index opportunistically, which takes a lock a concurrent
// commit would then find held.
const quiet = () => ({ env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });

/**
 * @typedef {{lines: string[], overflow: boolean}} AddedLines
 * @typedef {{path: string, oldPath: string|null, status: string, binary: boolean,
 *            addedLines: () => Promise<AddedLines>}} Change
 */

/**
 * The changes between HEAD (or the empty tree, when there is no commit) and the work tree,
 * untracked files included. Paths are relative to `root`.
 *
 * @param {string} root
 * @param {{bound?: number}} [options]
 * @returns {Promise<{files: Change[]}>}
 */
export async function readChangeSet(root, { bound = ADDED_TEXT_BOUND } = {}) {
  const base = await baseTree(root);
  const listing = parseListing(await git(root, [...LIST_FLAGS, base, '--'], quiet()));
  const patch = patchReader(root, base, listing, bound);
  const files = listing.map((entry) => ({
    path: entry.path,
    oldPath: entry.oldPath,
    status: entry.status,
    binary: entry.binary,
    addedLines: () => patch.linesOf(entry),
  }));
  for (const path of await gitPaths(root, ['ls-files', '--others', '--exclude-standard'])) {
    if (path.endsWith('/')) continue;
    files.push({
      path, oldPath: null, status: 'untracked', binary: false, addedLines: () => readUntracked(root, path, bound),
    });
  }
  return { files };
}

/** HEAD, or the empty tree of this repository's hash function when HEAD is unborn. */
async function baseTree(root) {
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true });
  if (head !== null) return 'HEAD';
  return (await git(root, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
}

/**
 * `--raw -z` records, then the `--numstat -z` records for the same files. A record is one
 * NUL-terminated field of metadata and one path, or two for a rename; the numstat of a
 * rename carries an empty path and the two names after it.
 */
function parseListing(text) {
  const fields = text.split('\0');
  if (fields.at(-1) === '') fields.pop();
  const entries = [];
  let at = 0;
  while (at < fields.length && fields[at].startsWith(':')) {
    const meta = fields[at].slice(1).split(' ');
    const code = meta.at(-1)[0];
    const moved = code === 'R' || code === 'C';
    const entry = {
      status: STATUS[code] ?? 'modified',
      newMode: meta[1],
      oldPath: moved ? fields[at + 1] : null,
      path: moved ? fields[at + 2] : fields[at + 1],
      added: 0,
      binary: false,
    };
    entries.push(entry);
    at += moved ? 3 : 2;
  }
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  while (at < fields.length) {
    const record = NUMSTAT.exec(fields[at]);
    if (!record) {
      at += 1;
      continue;
    }
    const entry = byPath.get(record[3] === '' ? fields[at + 2] : record[3]);
    at += record[3] === '' ? 3 : 1;
    if (!entry) continue;
    entry.binary = record[1] === '-';
    entry.added = entry.binary ? 0 : Number(record[1]);
  }
  return entries;
}

const readsLines = (entry) => entry.added > 0 && !entry.binary && entry.status !== 'deleted' && entry.newMode !== GITLINK;

/**
 * Added lines per tracked file. One patch is read for the whole change set; if that patch is
 * over the bound, each file is read alone so one large file does not blind the others.
 */
function patchReader(root, base, listing, bound) {
  const wanted = listing.filter(readsLines);
  let all;
  const readAll = () => {
    all ??= wanted.length === 0 ? Promise.resolve(new Map()) : readWholePatch(root, base, listing, wanted, bound);
    return all;
  };
  return {
    async linesOf(entry) {
      if (!readsLines(entry)) return { lines: [], overflow: false };
      const whole = await readAll();
      return whole.get(entry) ?? readOnePatch(root, base, entry, bound);
    },
  };
}

async function readWholePatch(root, base, listing, wanted, bound) {
  let text;
  try {
    text = await git(root, [...PATCH_FLAGS, base, '--'], { ...quiet(), maxBuffer: bound });
  } catch (error) {
    if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    return new Map();
  }
  const sections = splitSections(text);
  // The patch and the listing are one diff, so the n-th header is the n-th record. A count
  // that disagrees means they are not, and each file is read alone instead.
  if (sections.length !== listing.length) return new Map();
  const bySection = new Map(listing.map((entry, index) => [entry, sections[index]]));
  return new Map(wanted.map((entry) => [entry, { lines: bySection.get(entry), overflow: false }]));
}

async function readOnePatch(root, base, entry, bound) {
  const paths = [entry.oldPath, entry.path].filter((path) => path !== null).map((path) => `:(literal)${path}`);
  try {
    const text = await git(root, [...PATCH_FLAGS, base, '--', ...paths], { ...quiet(), maxBuffer: bound });
    return { lines: splitSections(text).flat(), overflow: false };
  } catch (error) {
    if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    return { lines: [], overflow: true };
  }
}

/**
 * The added lines of each `diff --git` section, in order. Content lines always begin with
 * `+`, `-`, a space or a backslash, so a line that begins `diff --git` is a header; and a
 * `+++` line is a file header only before the section's first hunk, so `++i;` added to a
 * file is still a line.
 */
function splitSections(text) {
  const sections = [];
  let added = null;
  let inHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      added = [];
      sections.push(added);
      inHunk = false;
    } else if (added !== null && line.startsWith('@@ ')) {
      inHunk = true;
    } else if (inHunk && line.startsWith('+')) {
      added.push(line.endsWith('\r') ? line.slice(1, -1) : line.slice(1));
    }
  }
  return sections;
}

async function readUntracked(root, path, bound) {
  const full = resolve(root, path);
  const none = { lines: [], overflow: false };
  let info;
  try {
    info = await lstat(full);
  } catch {
    return none;
  }
  // A symlink is tracked as its target text; following it would read outside the repository.
  if (!info.isFile()) return none;
  if (info.size > bound) return { lines: [], overflow: true };
  let raw;
  try {
    raw = await readFile(full);
  } catch {
    return none;
  }
  if (raw.includes(0)) return none;
  const lines = raw.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return { lines: lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line)), overflow: false };
}
