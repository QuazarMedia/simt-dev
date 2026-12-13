import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { resolveDecisionSources, freezePackageDecisions } from '../src/decisions/source.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex } from '../src/index/store.mjs';
import {
  frozenPackageDigest, livePackageDigest, materializePackageDecisions, preparePackageDecisions, resolvePackageCommit,
} from '../scripts/qualify-package-decisions.mjs';
import { git, tempDir } from './fixture.mjs';

after(() => freezePackageDecisions(null));

const record = (n, title) => `# ADR-${n} — ${title}\n\nStatus: **accepted** · 2026-10-05 · affects all repos\n\n## Decision\n\n${title} is the ruling.\n`;

async function evaluator() {
  const root = await tempDir('pkg-dec-');
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await writeFile(join(root, 'docs', 'decisions', 'ADR-001-first.md'), record('001', 'First'));
  await writeFile(join(root, 'docs', 'decisions', 'ADR-002-second.md'), record('002', 'Second'));
  await writeFile(join(root, 'simt.json'), '{"id":"evaluator"}\n');
  await writeFile(join(root, 'other.txt'), 'not a decision\n');
  await git(['init', '-q', root]);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'first']);
  const first = (await git(['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  return { root, first };
}

test('the digest is stable, changes with a decision file, and a clean live tree digests as its commit', async () => {
  const { root, first } = await evaluator();
  const frozen = await frozenPackageDigest(root, first);
  assert.equal(await frozenPackageDigest(root, first), frozen);
  assert.equal(await livePackageDigest(root), frozen);
  await writeFile(join(root, 'docs', 'decisions', 'ADR-002-second.md'), record('002', 'Second, amended'));
  assert.notEqual(await livePackageDigest(root), frozen);
  await git(['-C', root, 'commit', '-qam', 'amend']);
  const second = await resolvePackageCommit(root, 'HEAD');
  assert.notEqual(await frozenPackageDigest(root, second), frozen);
  assert.equal(await frozenPackageDigest(root, first), frozen);
  await assert.rejects(resolvePackageCommit(root, 'no-such-ref'), /not a commit/);
});

test('materializing extracts exactly that commit\'s decisions and manifest, and is idempotent', async () => {
  const { root, first } = await evaluator();
  await writeFile(join(root, 'docs', 'decisions', 'ADR-003-third.md'), record('003', 'Third'));
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'third']);
  const dest = join(await tempDir('pkg-dec-dest-'), 'frozen', first);
  await materializePackageDecisions(root, first, dest);
  assert.deepEqual((await readdir(join(dest, 'docs', 'decisions'))).sort(), ['ADR-001-first.md', 'ADR-002-second.md']);
  assert.equal(await readFile(join(dest, 'simt.json'), 'utf8'), '{"id":"evaluator"}\n');
  assert.deepEqual((await readdir(dest)).sort(), ['docs', 'simt.json']);
  await Promise.all([materializePackageDecisions(root, first, dest), materializePackageDecisions(root, first, dest)]);
  assert.deepEqual((await readdir(join(dest, '..'))), [first]);
});

test('a frozen package source reports the frozen path, and null restores the default', async () => {
  const { root, first } = await evaluator();
  const cache = await tempDir('pkg-dec-cache-');
  const target = await tempDir('pkg-dec-target-');
  const prepared = await preparePackageDecisions({ evaluatorRoot: root, commitish: first, cacheRoot: cache });
  assert.equal(prepared.commit, first);
  const [frozen] = (await resolveDecisionSources(target)).sources;
  assert.equal(frozen.path, join(prepared.root, 'docs', 'decisions'));
  assert.equal(frozen.root, prepared.root);
  freezePackageDecisions(null);
  const [live] = (await resolveDecisionSources(target)).sources;
  assert.notEqual(live.path, frozen.path);
});

test('a reindex stores the frozen package decisions and none from the live docs/decisions', async () => {
  const { root, first } = await evaluator();
  const cache = await tempDir('pkg-dec-cache-');
  const target = await tempDir('pkg-dec-index-');
  await mkdir(join(target, 'src'), { recursive: true });
  await writeFile(join(target, 'src', 'a.mjs'), 'export const a = 1;\n');
  await git(['init', '-q', target]);
  await git(['-C', target, 'add', '-A']);
  await git(['-C', target, 'commit', '-qm', 'base']);
  await preparePackageDecisions({ evaluatorRoot: root, commitish: first, cacheRoot: cache });
  try {
    await reindex(target, { fielded: true });
  } finally {
    freezePackageDecisions(null);
  }
  const db = new DatabaseSync(join(target, SQLITE_FILE), { readOnly: true });
  try {
    const keys = db.prepare('select key from decision_records').all().map((row) => row.key).filter((key) => key.startsWith('simt:'));
    assert.deepEqual(keys.sort(), ['simt:ADR-001', 'simt:ADR-002']);
  } finally {
    db.close();
  }
});
