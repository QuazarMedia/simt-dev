// What fine-tuning trains and evaluates on is what the index embeds (dev:ADR-318): the
// export is compared, byte for byte, with the inputs an index build sends its encoder.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { exportFinetuneDataset } from '../src/finetune/dataset.mjs';
import { embeddingQuery } from '../src/index/encoder.mjs';
import { reindex } from '../src/index/store.mjs';
import { git, tempDir } from './fixture.mjs';

const CUTOFF = '2026-03-15';
// Longer than one section, so only the first one may reach the model.
const long = (version) => `export function parseThing() { return ${version}; }\n${'// filler line about parsing\n'.repeat(400)}// tail-marker\n`;

async function stageRepo() {
  const root = await tempDir('simt-finetune-served-');
  await git(['init', '-q'], { cwd: root });
  const shas = {};
  const commit = async (name, month, files, message) => {
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), body);
    }
    await git(['add', '-A'], { cwd: root });
    const date = `2026-${month}-01T00:00:00+00:00`;
    await git(['commit', '-qm', message], { cwd: root, env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    shas[name] = (await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  };
  const manifest = JSON.stringify({ local: { embed: { url: 'http://127.0.0.1:11434/v1', model: 'stub' } } });
  await commit('initial', '01', { 'simt.json': manifest, 'src/a.mjs': long(1), 'src/b.mjs': 'export const b = 1;\n' }, 'add modules');
  await commit('first', '02', { 'src/a.mjs': long(2) }, 'fix: tune the parser\n\nThe body says why.');
  await commit('second', '03', { 'src/a.mjs': long(3), 'src/b.mjs': 'export const b = 2;\n' }, `rework parser and b\n\n${'x'.repeat(900)}`);
  await commit('held', '04', { 'src/a.mjs': long(4) }, 'harden the parser');
  await commit('later', '05', { 'src/b.mjs': 'export const b = 3;\n' }, 'harden module b');
  return { root, shas };
}

/** Every text an index build at `rev` sends the encoder. */
async function indexInputs(root, rev) {
  await git(['checkout', '-q', rev], { cwd: root });
  const inputs = [];
  await reindex(root, {
    embed: true,
    fetchImpl: async (_, { body }) => {
      const texts = [JSON.parse(body).input].flat();
      inputs.push(...texts);
      return Response.json({ model: 'stub', data: texts.map((text) => ({ embedding: [1, text.length] })) });
    },
  });
  return inputs;
}

const jsonl = async (dir, name) => (await readFile(join(dir, name), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));

test('the export holds the index input byte for byte, and no evaluation commit trains', async () => {
  const { root, shas } = await stageRepo();
  const out = await tempDir('simt-finetune-served-out-');
  const result = await exportFinetuneDataset({ root, cutoff: CUTOFF, apply: true, outDir: out });
  assert.equal(result.ok, true, result.error);
  const [train, evalRows, commits] = await Promise.all(['train.jsonl', 'eval.jsonl', 'commits.jsonl'].map((name) => jsonl(out, name)));

  const beforeSecond = await indexInputs(root, shas.first);
  const atHead = await indexInputs(root, shas.later);
  // The second build reuses the stored vectors of commits the first one embedded.
  const sent = [...beforeSecond, ...atHead];
  const message = (start) => sent.find((text) => text.startsWith(start));
  const file = (inputs, path) => inputs.find((text) => text.startsWith(`${path}\n`));

  const second = train.find((row) => row.sourceCommit === shas.second);
  assert.equal(second.query, embeddingQuery(message('rework parser and b\n')));
  assert.deepEqual([...second.positives].sort(), [
    message('fix: tune the parser\n'),
    file(beforeSecond, 'src/a.mjs'),
    file(beforeSecond, 'src/b.mjs'),
  ].sort(), 'the earlier message, and each file as the index held it before the commit');
  assert.ok(second.positives.every((text) => typeof text === 'string' && !text.includes('tail')));
  for (const row of commits) assert.ok(sent.includes(row.text), `the index never embedded ${row.text}`);

  const held = [shas.held, shas.later];
  assert.deepEqual(evalRows.map((row) => row.sourceCommit).sort(), [...held].sort());
  const trained = train.flatMap((row) => [row.sourceCommit, ...row.positiveCommits]);
  assert.deepEqual(trained.filter((sha) => held.includes(sha)), [], 'neither side of a pair is held out');
  const evalTexts = new Set(commits.filter((row) => held.includes(row.sha)).map((row) => row.text));
  const trainTexts = train.flatMap((row) => [row.query, ...row.positives]);
  assert.deepEqual(trainTexts.filter((text) => evalTexts.has(text)), []);
  assert.equal(result.leakage.leakFree, true);
});

test('a file is not read from a tree that already holds an evaluation commit', async () => {
  const { root } = await stageRepo();
  // Authored before the cutoff, committed on top of commits authored after it, as a rebase leaves it.
  await writeFile(join(root, 'src', 'b.mjs'), 'export const b = 4;\n');
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'rebased change to b'], { cwd: root, env: { GIT_AUTHOR_DATE: '2026-03-10T00:00:00+00:00' } });
  const rebased = (await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();

  const result = await exportFinetuneDataset({ root, cutoff: CUTOFF });
  const rows = result.trainText.trim().split('\n').map((line) => JSON.parse(line));
  const row = rows.find((candidate) => candidate.sourceCommit === rebased);
  assert.ok(row.positives.length > 0);
  assert.deepEqual(row.positives.filter((text) => text.startsWith('src/')), []);
});
