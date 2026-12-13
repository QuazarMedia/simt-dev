// A qualification run indexes every base with the tool's own decisions mixed in, so a package decision
// filed in this repository moved v3 on every base and the pinned v3 reference decayed. The run names
// the commit whose `docs/decisions` and `simt.json` it indexes with, and every process that indexes
// or ranks reads them from one materialized copy.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { freezePackageDecisions } from '../src/decisions/source.mjs';
import { git, gitPaths, gitText } from '../src/sys/git.mjs';

const PATHSPEC = ['docs/decisions', 'simt.json'];
const FROZEN_DIR = 'package-decisions';

export async function resolvePackageCommit(evaluatorRoot, commitish) {
  const sha = await gitText(evaluatorRoot, ['rev-parse', '--verify', '--quiet', `${commitish}^{commit}`], { allowFailure: true });
  if (!sha) throw new Error(`--package-decisions ${commitish} is not a commit in ${evaluatorRoot}`);
  return sha;
}

// One scheme for both sides, git blob ids over path-sorted entries, so a live run on a clean
// checkout of a commit digests the same as a run frozen at that commit.
const digestOf = (entries) => createHash('sha256')
  .update(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, id]) => `${path}\0${id}\n`).join(''))
  .digest('hex');

export async function frozenPackageDigest(evaluatorRoot, sha) {
  const listing = await git(evaluatorRoot, ['ls-tree', '-r', '-z', sha, '--', ...PATHSPEC]);
  const entries = listing.split('\0').filter(Boolean).map((line) => {
    const [meta, path] = line.split('\t');
    return [path, meta.split(' ')[2]];
  });
  return digestOf(entries);
}

export async function livePackageDigest(evaluatorRoot) {
  const listed = await gitPaths(evaluatorRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...PATHSPEC]);
  const present = [...new Set(listed)].filter((path) => existsSync(join(evaluatorRoot, path)));
  if (!present.length) return digestOf([]);
  const ids = (await git(evaluatorRoot, ['hash-object', '--stdin-paths'], { input: `${present.join('\n')}\n` })).split('\n').filter(Boolean);
  return digestOf(present.map((path, index) => [path, ids[index]]));
}

function untar(bytes, cwd) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn('tar', ['-x', '-C', cwd], { stdio: ['pipe', 'ignore', 'inherit'] });
    child.on('error', rejectDone);
    child.on('close', (code) => (code === 0 ? resolveDone() : rejectDone(new Error(`tar exited ${code}`))));
    child.stdin.end(bytes);
  });
}

/**
 * Extracts `docs/decisions` and `simt.json` at `sha` into `dest`. Staged beside `dest` and renamed
 * into place, so a concurrent process either finds the complete copy or builds an identical one.
 */
export async function materializePackageDecisions(evaluatorRoot, sha, dest) {
  if (existsSync(dest)) return dest;
  const listing = await git(evaluatorRoot, ['ls-tree', '-r', '--name-only', '-z', sha, '--', ...PATHSPEC]);
  const present = PATHSPEC.filter((spec) => listing.split('\0').some((path) => path === spec || path.startsWith(`${spec}/`)));
  await mkdir(dirname(dest), { recursive: true });
  const staging = await mkdtemp(join(dirname(dest), '.stage-'));
  try {
    if (present.length) {
      const archive = await new Promise((resolveDone, rejectDone) => {
        execFile('git', ['archive', '--format=tar', sha, '--', ...present],
          { cwd: evaluatorRoot, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
          (error, stdout) => (error ? rejectDone(error) : resolveDone(stdout)));
      });
      await untar(archive, staging);
    }
    try {
      await rename(staging, dest);
    } catch (error) {
      if (!existsSync(dest)) throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return dest;
}

export const frozenPackageRoot = (cacheRoot, sha) => join(cacheRoot, FROZEN_DIR, sha);

/**
 * Freezes this process's package decisions when `commitish` is given and answers what the receipt
 * records: the commit (null when live) and the digest of the decisions in force.
 */
export async function preparePackageDecisions({ evaluatorRoot, commitish, cacheRoot }) {
  if (!commitish) {
    freezePackageDecisions(null);
    return { commit: null, digest: await livePackageDigest(evaluatorRoot), root: null };
  }
  const commit = await resolvePackageCommit(evaluatorRoot, commitish);
  const root = await materializePackageDecisions(evaluatorRoot, commit, frozenPackageRoot(cacheRoot, commit));
  freezePackageDecisions(root);
  return { commit, digest: await frozenPackageDigest(evaluatorRoot, commit), root };
}
