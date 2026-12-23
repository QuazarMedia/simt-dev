import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { indexCommand } from '../src/commands/repoindex.mjs';
import { commitEmbeddingInput, readCommitVectors } from '../src/index/commit-vectors.mjs';
import { reindex, SQLITE_FILE } from '../src/index/store.mjs';
import { rankByCosine } from '../src/index/vectors.mjs';
import { capture, ensureGit, git, tempDir } from './fixture.mjs';

async function stageRepo() {
  const root = await tempDir('index-commit-vectors-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'simt.json'), manifest('one'));
  await writeFile(join(root, 'src', 'alpha.mjs'), 'export const alpha = 1;\n');
  await ensureGit(root);
  await git(['commit', '--amend', '-m', 'commit: add alpha\n\nIt starts the history.'], { cwd: root });
  await commit(root, 'beta', 'commit: add beta');
  return root;
}

function manifest(revision) {
  return JSON.stringify({ local: { embed: { url: 'http://127.0.0.1:11434/v1', model: 'stub', revision } } });
}

async function commit(root, name, message) {
  await writeFile(join(root, 'src', `${name}.mjs`), `export const ${name.replaceAll('-', '_')} = 1;\n`);
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', message], { cwd: root });
}

/** An embedding endpoint that records which commit texts it was asked to encode. */
function stubEncoder() {
  const commits = [];
  const fetchImpl = async (_, { body }) => {
    const { input } = JSON.parse(body);
    const texts = [input].flat();
    commits.push(...texts.filter((text) => text.startsWith('commit:')));
    return Response.json({ model: 'stub', data: texts.map((text) => ({ embedding: [1, text.length] })) });
  };
  return { commits, fetchImpl, take: () => commits.splice(0) };
}

function query(root, sql) {
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

const hasTable = (root) => query(root, "select 1 from sqlite_master where name = 'commit_vectors'").length === 1;
const shas = (rows) => rows.map((row) => row.sha).sort();
const indexed = (root) => shas(query(root, 'select sha from commit_fts'));
const stored = (root) => shas(query(root, 'select sha from commit_vectors'));

test('a commit is embedded once, under --embed or into a stored generation', async () => {
  const root = await stageRepo();
  const stub = stubEncoder();
  const build = (opts = {}) => reindex(root, { fetchImpl: stub.fetchImpl, ...opts });

  const plain = await build();
  assert.deepEqual(stub.take(), []);
  assert.equal(plain.commitEmbedCoverage, null);
  assert.equal(hasTable(root), false);

  const first = await build({ embed: true });
  assert.deepEqual(stub.take().sort(), [
    commitEmbeddingInput({ subject: 'commit: add alpha', body: 'It starts the history.\n' }),
    commitEmbeddingInput({ subject: 'commit: add beta' }),
  ]);
  assert.deepEqual(first.commitEmbedCoverage, { vectors: 2, commits: 2, ratio: 1 });
  assert.deepEqual(stored(root), indexed(root));

  assert.equal((await build({ embed: true })).embedState, 'cached');
  await build();
  assert.deepEqual(stub.take(), []);

  await commit(root, 'gamma', 'commit: add gamma');
  const added = await build();
  assert.equal(stub.take().length, 1);
  assert.equal(added.embedState, 'embedded');
  assert.deepEqual(added.commitEmbedCoverage, { vectors: 3, commits: 3, ratio: 1 });

  // Staged and indexed before the commit, so the next build has a new commit and no changed file.
  await writeFile(join(root, 'src', 'delta.mjs'), 'export const delta = 1;\n');
  await git(['add', '-A'], { cwd: root });
  await build();
  await git(['commit', '-qm', 'commit: add delta'], { cwd: root });
  const late = await build();
  assert.equal(late.updated, 0);
  assert.equal(stub.take().length, 1);
  assert.deepEqual(stored(root), indexed(root));
});

test('a history rewrite leaves no orphan and embeds only the rewritten commit', async () => {
  const root = await stageRepo();
  const stub = stubEncoder();
  await reindex(root, { embed: true, fetchImpl: stub.fetchImpl });
  stub.take();

  await git(['commit', '--amend', '-qm', 'commit: add beta, reworded'], { cwd: root });
  await reindex(root, { fetchImpl: stub.fetchImpl });
  assert.deepEqual(stub.take(), ['commit: add beta, reworded\n']);
  assert.deepEqual(stored(root), indexed(root));

  await git(['reset', '-q', '--hard', 'HEAD~1'], { cwd: root });
  await reindex(root, { fetchImpl: stub.fetchImpl });
  assert.deepEqual(stub.take(), []);
  assert.equal(stored(root).length, 1);
  assert.deepEqual(stored(root), indexed(root));
});

test('changing the encoder replaces the whole generation', async () => {
  const root = await stageRepo();
  const stub = stubEncoder();
  const build = (opts) => reindex(root, { fetchImpl: stub.fetchImpl, ...opts });
  await build({ embed: true });
  const before = await readCommitVectors(root, { embed: true });
  stub.take();

  await writeFile(join(root, 'simt.json'), manifest('two'));
  await build();
  assert.deepEqual(stub.take(), [], 'a build without --embed does not move the generation');

  await build({ embed: true });
  assert.equal(stub.take().length, 2);
  const after = await readCommitVectors(root, { embed: true });
  assert.equal(after.length, 2);
  assert.notEqual(after[0].encoder, before[0].encoder);
  assert.ok(after.every((row) => row.encoder === after[0].encoder));
});

test('the reader answers only when asked, and ranks by sha', async () => {
  const root = await stageRepo();
  const stub = stubEncoder();
  await reindex(root, { embed: true, fetchImpl: stub.fetchImpl });

  assert.deepEqual(await readCommitVectors(root), []);
  const rows = await readCommitVectors(root, { embed: true });
  assert.deepEqual(rows.map(({ age, fileCount, files, subject }) => ({ age, fileCount, files, subject })), [
    { age: 0, fileCount: 1, files: ['src/beta.mjs'], subject: 'commit add beta' },
    { age: 1, fileCount: 2, files: ['simt.json', 'src/alpha.mjs'], subject: 'commit add alpha' },
  ]);
  const ranked = rankByCosine(rows, { vec: rows[0].vec, encoder: rows[0].encoder });
  assert.equal(ranked[0].sha, rows[0].sha);
  assert.equal(ranked.stats.scanned, 2);
});

test('index reports commit coverage beside file coverage', async () => {
  const root = await stageRepo();
  const stub = stubEncoder();
  await reindex(root, { embed: true, fetchImpl: stub.fetchImpl });

  const text = await capture(() => indexCommand([], { root }));
  assert.match(text.stdout, /vectors {2}\d+\/\d+ files \(100%\)\nvectors {2}2\/2 commits \(100%\)/);
  const json = await capture(() => indexCommand([], { root, json: true }));
  assert.deepEqual(JSON.parse(json.stdout).commitEmbedCoverage, { vectors: 2, commits: 2, ratio: 1 });
});
