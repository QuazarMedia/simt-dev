// Keys the preindexed base cache on what can change a built index, read from the working tree.
// The old key was the evaluator's HEAD: a docs-only commit threw every index away, while an
// uncommitted edit to training code kept them, so a run reported learned state (calibration,
// ranker, CORD, conformal) that the code under test never produced.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { gitPaths } from '../src/sys/git.mjs';

const INDEX_INPUTS = ['src', 'package.json', 'scripts/qualify-index.mjs', 'scripts/qualify-dense.mjs'];
// Every index also reads the tool's own decisions, so they are index inputs: the working tree's when
// the run is live, and when a run freezes them at a commit the frozen digest stands in for them.
const PACKAGE_DECISION_INPUTS = ['docs/decisions', 'simt.json'];
// The model weights are covered by the encoder receipt; hashing 23 MB of them on every run would
// buy nothing, so only the code that tokenizes and runs them is read.
const DENSE_INPUTS = ['packages/embed/src', 'packages/embed/package.json'];

export async function indexContentDigest(root, { dense = false, frozenPackageDigest = null } = {}) {
  const pathspec = [
    ...INDEX_INPUTS, ...(dense ? DENSE_INPUTS : []), ...(frozenPackageDigest ? [] : PACKAGE_DECISION_INPUTS),
  ];
  const listed = await gitPaths(root, ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...pathspec]);
  const hash = createHash('sha256');
  for (const path of [...new Set(listed)].sort()) {
    let bytes;
    try {
      bytes = await readFile(join(root, path));
    } catch (error) {
      // Listed as tracked but deleted in the working tree: absent content is the content.
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    hash.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  if (frozenPackageDigest) hash.update(`package-decisions\0${frozenPackageDigest}\0`);
  return hash.digest('hex');
}

export const qualificationCacheKey = ({ evaluatorContent, encoder }) =>
  createHash('sha256').update(JSON.stringify({ evaluatorContent, fielded: true, encoder })).digest('hex');
