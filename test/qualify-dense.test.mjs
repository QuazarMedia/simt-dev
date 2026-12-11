import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { checkoutQualificationBase, configureQualificationEmbedding } from '../scripts/qualify-dense.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

const status = async (root) => (await git(['-C', root, 'status', '--porcelain=v1', '--untracked-files=all'])).stdout.trim();
const head = async (root) => (await git(['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
const manifest = async (root) => JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));

test('RV37: the encoder setting leaves a tracked manifest out of git status, and the next base checks out', async () => {
  const root = await tempDir('qualify-dense-tracked-');
  await writeFile(join(root, 'simt.json'), '{"gates":{"test":"node --test"}}\n');
  await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
  await ensureGit(root);
  const first = await head(root);
  await writeFile(join(root, 'simt.json'), '{"gates":{"test":"node --test test/"}}\n');
  await git(['-C', root, 'commit', '-qam', 'second manifest']);
  const second = await head(root);

  await checkoutQualificationBase(root, first);
  await configureQualificationEmbedding(root, 'simt-embed-v1-int8');
  assert.equal((await manifest(root)).local.embed.model, 'simt-embed-v1-int8');
  assert.equal(await status(root), '', 'ranking would read the harness setting as an uncommitted edit');

  await checkoutQualificationBase(root, second);
  assert.deepEqual(await manifest(root), { gates: { test: 'node --test test/' } }, 'the next base carries its own manifest');
  assert.equal(await status(root), '');

  await configureQualificationEmbedding(root, 'simt-embed-v1-int8');
  assert.equal(await status(root), '');
});

test('RV37: the encoder setting leaves an untracked manifest out of git status', async () => {
  const root = await tempDir('qualify-dense-untracked-');
  await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
  await ensureGit(root);

  await configureQualificationEmbedding(root, 'simt-embed-v1-int8');
  assert.equal((await manifest(root)).local.embed.mode, 'builtin');
  assert.equal(await status(root), '');
});
