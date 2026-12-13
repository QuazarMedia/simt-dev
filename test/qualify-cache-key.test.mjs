import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { indexContentDigest, qualificationCacheKey } from '../scripts/qualify-cache-key.mjs';
import { commitFixture, fixtureCommit } from '../scripts/qualify-fixture.mjs';
import { git, tempDir } from './fixture.mjs';

async function evaluatorRepo() {
  const root = await tempDir('cache-key-');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"name":"x"}\n');
  await writeFile(join(root, 'src', 'train.mjs'), 'export const rate = 1;\n');
  await writeFile(join(root, 'docs', 'note.md'), 'one\n');
  await git(['init', '-q', root]);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'base']);
  return root;
}

test('the content digest is the same for a docs-only commit and for a rerun', async () => {
  const root = await evaluatorRepo();
  const before = await indexContentDigest(root);
  assert.equal(await indexContentDigest(root), before);
  await writeFile(join(root, 'docs', 'note.md'), 'two\n');
  await git(['-C', root, 'commit', '-qam', 'docs only']);
  assert.equal(await indexContentDigest(root), before);
});

test('the content digest changes for an uncommitted source edit and for an untracked source file', async () => {
  const root = await evaluatorRepo();
  const committed = await indexContentDigest(root);
  await writeFile(join(root, 'src', 'train.mjs'), 'export const rate = 2;\n');
  const edited = await indexContentDigest(root);
  assert.notEqual(edited, committed);
  await writeFile(join(root, 'src', 'extra.mjs'), 'export const extra = 1;\n');
  assert.notEqual(await indexContentDigest(root), edited);
  await git(['-C', root, 'checkout', '--', 'src/train.mjs']);
  await writeFile(join(root, 'package.json'), '{"name":"y"}\n');
  assert.notEqual(await indexContentDigest(root), committed);
});

test('the dense encoder code joins the digest only when dense is on', async () => {
  const root = await evaluatorRepo();
  await mkdir(join(root, 'packages', 'embed', 'src'), { recursive: true });
  await writeFile(join(root, 'packages', 'embed', 'src', 'index.mjs'), 'export default 1;\n');
  const lexical = await indexContentDigest(root);
  const dense = await indexContentDigest(root, { dense: true });
  assert.notEqual(dense, lexical);
  await writeFile(join(root, 'packages', 'embed', 'src', 'index.mjs'), 'export default 2;\n');
  assert.equal(await indexContentDigest(root), lexical);
  assert.notEqual(await indexContentDigest(root, { dense: true }), dense);
});

test('live, the digest covers the working tree decisions and manifest; frozen, it ignores them and follows the frozen digest', async () => {
  const root = await evaluatorRepo();
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await writeFile(join(root, 'docs', 'decisions', '0001-a.md'), 'one\n');
  await writeFile(join(root, 'simt.json'), '{"id":"x"}\n');
  const live = await indexContentDigest(root);
  const frozen = await indexContentDigest(root, { frozenPackageDigest: 'f'.repeat(64) });
  await writeFile(join(root, 'docs', 'decisions', '0001-a.md'), 'two\n');
  assert.notEqual(await indexContentDigest(root), live);
  await writeFile(join(root, 'simt.json'), '{"id":"y"}\n');
  await writeFile(join(root, 'docs', 'decisions', '0002-b.md'), 'new\n');
  assert.equal(await indexContentDigest(root, { frozenPackageDigest: 'f'.repeat(64) }), frozen);
  assert.notEqual(await indexContentDigest(root, { frozenPackageDigest: 'e'.repeat(64) }), frozen);
  assert.notEqual(frozen, live);
});

test('the cache key follows the content digest and the encoder, not the evaluator commit', () => {
  const key = qualificationCacheKey({ evaluatorContent: 'a', encoder: null });
  assert.equal(key, qualificationCacheKey({ evaluatorContent: 'a', encoder: null }));
  assert.notEqual(key, qualificationCacheKey({ evaluatorContent: 'b', encoder: null }));
  assert.notEqual(key, qualificationCacheKey({ evaluatorContent: 'a', encoder: 'e' }));
});

test('a fixture commit does not start background maintenance that rewrites the object store', async () => {
  const root = await evaluatorRepo();
  const trace = join(await tempDir('trace-'), 'trace2');
  const before = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    await writeFile(join(root, 'src', 'train.mjs'), 'export const rate = 3;\n');
    await git(['-C', root, 'add', '-A']);
    await commitFixture(root, 'fixture commit');
  } finally {
    if (before === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = before;
  }
  assert.ok(fixtureCommit.includes('maintenance.auto=false'));
  assert.doesNotMatch(await readFile(trace, 'utf8'), /"maintenance"/);
});
