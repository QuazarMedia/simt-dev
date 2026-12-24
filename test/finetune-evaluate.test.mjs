// The holdout evaluator (plan 0018 FT06).
//
// The claim the command reports is a paired, temporal delta so
// the tests pin the three things that make the number readable: the pairing drops a task
// neither arm measured rather than scoring it as zero, the bootstrap interval is
// deterministic, and the receipt carries the cutoff and the export's leakage report.
// The embedding runtime is the seam: a fake encoder answers fixed vectors, so the tests
// exercise ranking, counting and reporting without loading a model.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { bootstrapCi, evaluateHoldout, pairedDeltas } from '../src/finetune/evaluate.mjs';
import { FINETUNE_SCHEMA_VERSION } from '../src/finetune/dataset.mjs';
import { git, tempDir } from './fixture.mjs';

test('pairedDeltas pairs task by task and drops a task either arm left unmeasured', () => {
  const paired = pairedDeltas([0.5, null, 0.25, 1], [1, 0.5, null, 0.75]);
  assert.deepEqual(paired.deltas, [0.5, -0.25], 'only the tasks both arms measured contribute');
  assert.equal(paired.tasks, 2);
  assert.equal(paired.baseline, 0.75);
  assert.equal(paired.candidate, 0.875);
  assert.equal(paired.delta, 0.125);
  assert.equal(pairedDeltas([null], [null]).delta, null);
});

test('the bootstrap interval is deterministic and brackets the mean', () => {
  const deltas = [0.2, 0.1, 0, 0.3, -0.1, 0.15];
  const first = bootstrapCi(deltas, { iterations: 500, seed: 7 });
  const second = bootstrapCi(deltas, { iterations: 500, seed: 7 });
  assert.deepEqual(first, second, 'same seed, same interval');
  const mean = deltas.reduce((sum, value) => sum + value, 0) / deltas.length;
  assert.ok(first.low <= mean && mean <= first.high, `interval ${first.low}..${first.high} must bracket ${mean}`);
  assert.equal(bootstrapCi([]), null, 'an interval over no tasks is not a measurement');
});

/** Three commits: two modules added, then a change to the first, which is the holdout task. */
async function stageRepo() {
  const root = await tempDir('simt-finetune-eval-');
  await git(['init', '-q'], { cwd: root });
  const write = async (rel, body, subject) => {
    const path = join(root, rel);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, body);
    await git(['add', '-A'], { cwd: root });
    await git(['commit', '-qm', subject], { cwd: root });
    return (await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  };
  const a = await write('src/a.mjs', 'export const a = 1;\n', 'add module a');
  const b = await write('src/b.mjs', 'export const b = 1;\n', 'add module b');
  const task = await write('src/a.mjs', 'export const a = 2;\n', 'fix module a');
  const commits = [
    { sha: task, age: 0, fileCount: 1, files: ['src/a.mjs'], text: 'fix module a\n' },
    { sha: b, age: 1, fileCount: 1, files: ['src/b.mjs'], text: 'add module b\n' },
    { sha: a, age: 2, fileCount: 1, files: ['src/a.mjs'], text: 'add module a\n' },
  ];
  return { root, commits, task };
}

const taskRow = (sha, over) => ({ query: 'fix module a\n', positives: ['src/a.mjs'], sourceCommit: sha, authorDate: 2, ...over });

async function writeDataset({ root, commits }, rows) {
  const dir = join(root, '.simt', 'local', 'finetune');
  await mkdir(dir, { recursive: true });
  const manifest = {
    schemaVersion: FINETUNE_SCHEMA_VERSION,
    cutoff: { value: '2026-01-01', kind: 'date', timestamp: 1767225600, source: 'flag' },
    counts: { commits: 3, pairs: rows.length, deduped: rows.length, train: 1, eval: rows.length },
    dedupe: { rule: 'test', removed: 0 },
    leakage: { leakFree: true, evalSourceShasInTrain: [], duplicatePairsAcrossSplit: [], panel: { available: false, total: 0, leaked: [], clean: [], unresolved: [] } },
    corpus: { files: 2 },
  };
  const jsonl = (lines) => `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  await writeFile(join(dir, 'eval.jsonl'), jsonl(rows));
  await writeFile(join(dir, 'commits.jsonl'), jsonl(commits));
  return dir;
}

/**
 * A fake runtime: both arms embed the commits alike, the fine-tuned arm answers a query near
 * the commit that changed the gold file and the baseline one near the other commit.
 */
const fakeLoader = async (name) => ({
  name,
  source: name === 'ft-model' ? 'local' : 'bundled',
  sha256: name === 'ft-model' ? 'f'.repeat(64) : null,
  dimensions: 2,
  embedBatch: async (texts) => texts.map((text) => (text.includes('module a') ? [1, 0] : [0, 1])),
  embedOne: async () => (name === 'ft-model' ? [1, 0] : [0, 1]),
});

test('the evaluator reports the paired delta and the CI as a finding', async () => {
  const staged = await stageRepo();
  const { root } = staged;
  const rows = [
    taskRow(staged.task),
    // The gold file is not in the task's parent tree: counted unmeasured, never scored as a
    // zero that would make the delta look better than it is.
    taskRow(staged.task, { positives: ['src/gone.mjs'] }),
  ];
  const dir = await writeDataset(staged, rows);

  const result = await evaluateHoldout({ root, datasetDir: dir, model: 'ft-model', loadEncoder: fakeLoader });

  assert.equal(result.ok, true, result.error);
  const receipt = result.receipt;
  assert.equal(receipt.model.name, 'ft-model');
  assert.equal(receipt.model.source, 'local');
  assert.equal(receipt.baseline.name, 'simt-embed-v1-int8');
  assert.equal(receipt.tasks.total, 2);
  assert.equal(receipt.tasks.evaluated, 1);
  assert.equal(receipt.tasks.unmeasured, 1);
  assert.equal(receipt.recall.baseline, 0);
  assert.equal(receipt.recall.model, 1);
  assert.equal(receipt.recall.delta, 1);
  assert.ok(receipt.ci.low <= 1 && receipt.ci.high >= 1, 'a one-task interval is the point, not an accident');
  assert.equal(receipt.dataset.leakage.leakFree, true, 'the export’s leakage report travels with the number');
  assert.equal(receipt.dataset.cutoff.value, '2026-01-01');
  assert.match(result.text, /delta      \+1\.0000/);
});

test('the receipt is deterministic: two runs serialise identically', async () => {
  const staged = await stageRepo();
  const { root } = staged;
  const dir = await writeDataset(staged, [taskRow(staged.task)]);

  const first = await evaluateHoldout({ root, datasetDir: dir, model: 'ft-model', loadEncoder: fakeLoader });
  const second = await evaluateHoldout({ root, datasetDir: dir, model: 'ft-model', loadEncoder: fakeLoader });

  assert.equal(JSON.stringify(first.receipt), JSON.stringify(second.receipt));
  assert.equal(first.text, second.text);
});

test('a zero delta is reported, not treated as a failure', async () => {
  const staged = await stageRepo();
  const { root } = staged;
  const dir = await writeDataset(staged, [taskRow(staged.task)]);

  // Both arms answer the same vector: the delta is zero and the command still returns a
  // receipt (report-only).
  const flat = async (name) => ({
    name,
    dimensions: 2,
    embedBatch: async (texts) => texts.map((text) => (text.includes('module a') ? [1, 0] : [0, 1])),
    embedOne: async () => [1, 0],
  });
  const result = await evaluateHoldout({ root, datasetDir: dir, model: 'ft-model', loadEncoder: flat });

  assert.equal(result.ok, true);
  assert.equal(result.receipt.recall.delta, 0);
});

test('a missing export is a usage-shaped failure with the command that writes it', async () => {
  const { root } = await stageRepo();
  const result = await evaluateHoldout({ root, model: 'ft-model', loadEncoder: fakeLoader });
  assert.equal(result.ok, false);
  assert.match(result.error, /cannot read the export/);
  assert.match(result.remedy, /simt finetune export --yes/);
});
