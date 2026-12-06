// The fine-tune train contract: the command validates the dataset, spawns the trainer with
// a fixed argument shape, and accepts the bundle only when every declared artefact matches
// its sha256 and byte size on disk (ADR-296). The default trainer resolves through the
// installed @simt-dev/embed, not a checkout path (ADR-297), and the invocation boundary -
// training code is spawned, never imported - is asserted by a static scan, not a promise.
//
// The trainer is a stub, not Python: these tests assert the orchestration contract -
// argument shape, artefact paths, exit handling, declaration verification - and nothing
// about the model. A stub run through `--python <node> --trainer <stub.mjs>` is the
// narrowest layer that proves the boundary; real training needs torch and a GPU, and is
// not this file's subject.

import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { DEFAULT_OUT_DIR, FINETUNE_SCHEMA_VERSION } from '../src/finetune/dataset.mjs';
import { DEFAULT_MODEL_OUT_DIR, defaultTrainerPath } from '../src/finetune/train.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// The stub trainer: writes a bundle that mirrors the inference contract's artefacts,
// declares each one's hash, and records the argv it was spawned with so the test can
// assert the command handed it exactly the contract's arguments. SIMT_STUB_MODE picks
// the failure each test exercises.
const STUB_TRAINER = `
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const get = (flag) => argv[argv.indexOf(flag) + 1];
const out = get('--out');
const mode = process.env.SIMT_STUB_MODE ?? 'good';

if (mode === 'crash') {
  console.error('stub: training failed');
  process.exit(7);
}
if (mode === 'silent') process.exit(0);

const files = {
  'config.json': JSON.stringify({ model_type: 'bert', hidden_size: 384 }),
  'tokenizer.json': '{"version":"1.0"}',
  'tokenizer_config.json': '{"model_max_length":512}',
  'onnx/model.onnx': Buffer.from([0x08, 0x01]),
  'onnx/model_int8.onnx': Buffer.from([0x08, 0x02]),
};
mkdirSync(join(out, 'onnx'), { recursive: true });
for (const [rel, content] of Object.entries(files)) {
  writeFileSync(join(out, rel), content);
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const artifacts = Object.entries(files).map(([path, content]) => ({
  path,
  bytes: content.length,
  sha256: sha256(content),
}));
if (mode === 'lie') {
  artifacts.find((a) => a.path === 'onnx/model_int8.onnx').sha256 = 'f'.repeat(64);
}
if (mode === 'undeclared') {
  artifacts.splice(artifacts.findIndex((a) => a.path === 'onnx/model_int8.onnx'), 1);
}
writeFileSync(
  join(out, 'train-result.json'),
  JSON.stringify({ schemaVersion: 1, argv, dataset: get('--dataset'), artifacts }, null, 2),
);
`;

const ENV = { SIMT_DEV_WORKSPACE: 'off' };

/** A staged repo with a hand-written dataset at the default location and a stub trainer
 *  outside it, so the repo carries exactly what export would have written. */
async function setup(over = {}) {
  const root = await tempDir('simt-finetune-train-');
  await git(['init', '-q'], { cwd: root });
  const datasetDir = join(root, DEFAULT_OUT_DIR);
  await mkdir(datasetDir, { recursive: true });
  const schemaVersion = over.schemaVersion ?? FINETUNE_SCHEMA_VERSION;
  const trainLines = over.emptyTrain ? '' : '{"query":"tune module a","positives":["src/a.mjs"]}\n';
  await writeFile(join(datasetDir, 'train.jsonl'), trainLines);
  await writeFile(join(datasetDir, 'eval.jsonl'), '{"query":"rework module a","positives":["src/a.mjs"]}\n');
  await writeFile(
    join(datasetDir, 'manifest.json'),
    JSON.stringify({ schemaVersion, cutoff: { value: '2026-03-15', kind: 'date', timestamp: 0, source: 'flag' } }),
  );
  const trainerDir = await tempDir('simt-finetune-stub-');
  const trainer = join(trainerDir, 'train.mjs');
  await writeFile(trainer, STUB_TRAINER);
  return { root, datasetDir, trainer, defaultOut: join(root, DEFAULT_MODEL_OUT_DIR) };
}

test('a dry run prints the plan and spawns nothing', async () => {
  const { root, datasetDir, trainer, defaultOut } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--json'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.written, false);
  assert.equal(doc.dryRun, true);
  assert.deepEqual(doc.argv, [trainer, '--dataset', datasetDir, '--out', defaultOut]);
  assert.equal(existsSync(defaultOut), false, 'a dry run writes nothing');
});

test('the applied run validates the declared bundle and hands the trainer the contract argv', async () => {
  const { root, datasetDir, trainer, defaultOut } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--yes', '--json'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.written, true);
  assert.equal(doc.dryRun, false);
  assert.deepEqual(doc.argv, [trainer, '--dataset', datasetDir, '--out', defaultOut]);
  assert.deepEqual(doc.counts, { train: 1, eval: 1 });
  const declared = doc.artifacts.map((a) => a.path);
  assert.deepEqual(declared, [
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model.onnx',
    'onnx/model_int8.onnx',
  ]);
  // The bundle is on disk and the declaration the stub wrote records the argv it got.
  const result = JSON.parse(await readFile(join(defaultOut, 'train-result.json'), 'utf8'));
  assert.deepEqual(result.argv, ['--dataset', datasetDir, '--out', defaultOut]);
  assert.ok(existsSync(join(defaultOut, 'onnx', 'model_int8.onnx')));
});

test('--dataset and --out name directories the command honours over the defaults', async () => {
  const { root, trainer } = await setup();
  const datasetDir = join(root, 'custom-dataset');
  const outDir = join(root, 'custom-bundle');
  await mkdir(datasetDir, { recursive: true });
  await writeFile(join(datasetDir, 'train.jsonl'), '{"query":"q","positives":["src/a.mjs"]}\n');
  await writeFile(join(datasetDir, 'eval.jsonl'), '{"query":"q2","positives":["src/b.mjs"]}\n');
  await writeFile(
    join(datasetDir, 'manifest.json'),
    JSON.stringify({ schemaVersion: FINETUNE_SCHEMA_VERSION }),
  );
  const run = await simt(
    [
      'finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer,
      '--dataset', datasetDir, '--out', outDir, '--yes', '--json',
    ],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.datasetDir, datasetDir);
  assert.equal(doc.outDir, outDir);
  assert.deepEqual(doc.counts, { train: 1, eval: 1 }, 'the counts come from the named dataset');
  assert.ok(existsSync(join(outDir, 'train-result.json')), 'the bundle lands where --out said');
});

test('a missing dataset is a usage error, not a run', async () => {
  const { root, trainer } = await setup();
  const bare = await tempDir('simt-finetune-bare-');
  await git(['init', '-q'], { cwd: bare });
  const run = await simt(
    ['finetune', 'train', '--root', bare, '--python', process.execPath, '--trainer', trainer, '--yes'],
    { cwd: bare, env: ENV },
  );
  assert.equal(run.code, 2, run.stderr);
  assert.match(run.stderr, /no train\.jsonl in the dataset/);
  assert.match(run.stderr, /finetune export/);
});

test('a dataset from another schema version is refused, not interpreted', async () => {
  const { root, trainer } = await setup({ schemaVersion: FINETUNE_SCHEMA_VERSION + 99 });
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--yes'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 2, run.stderr);
  assert.match(run.stderr, /schemaVersion/);
});

test('a dataset with no training pairs is refused before the trainer starts', async () => {
  const { root, trainer } = await setup({ emptyTrain: true });
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--yes'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 2, run.stderr);
  assert.match(run.stderr, /no training pairs/);
});

test('a trainer that exits non-zero fails the command as a run failure', async () => {
  const { root, trainer } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--yes'],
    { cwd: root, env: { ...ENV, SIMT_STUB_MODE: 'crash' } },
  );
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /exited with code 7/);
});

test('a trainer that delivers no declaration cannot be verified', async () => {
  const { root, trainer } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--yes'],
    { cwd: root, env: { ...ENV, SIMT_STUB_MODE: 'silent' } },
  );
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /no train-result\.json/);
});

test('a declaration that disagrees with the bytes on disk fails the command', async () => {
  const { root, trainer } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--yes'],
    { cwd: root, env: { ...ENV, SIMT_STUB_MODE: 'lie' } },
  );
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /does not match its declaration/);
  assert.match(run.stderr, /model_int8\.onnx/);
});

test('a bundle missing a required inference artefact is refused', async () => {
  const { root, trainer } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', trainer, '--yes'],
    { cwd: root, env: { ...ENV, SIMT_STUB_MODE: 'undeclared' } },
  );
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /declared no onnx\/model_int8\.onnx/);
});

test('a trainer script that does not exist is a usage error naming --trainer', async () => {
  const { root } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--trainer', join(root, 'nope.mjs'), '--yes'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 2, run.stderr);
  assert.match(run.stderr, /trainer script not found/);
  assert.match(run.stderr, /--trainer/);
});

// ADR-297: the default is the trainer beside the installed @simt-dev/embed, found by
// the same bare-specifier resolution the adapter import uses. Asserted as a suffix,
// not against this checkout's own path: from a nested worktree the installed entry
// resolves through the parent checkout's node_modules, so the resolved bytes belong
// to whichever checkout holds the link - the layout a test runs from must not decide
// the assertion (ADR-031). What is under test is that the default is the trainer
// beside the installed adapter entry.
test('the default trainer resolves through the installed @simt-dev/embed', () => {
  const trainer = defaultTrainerPath();
  assert.ok(trainer, 'a checkout links @simt-dev/embed, so the default must resolve');
  assert.ok(
    realpathSync(trainer).endsWith(join('packages', 'embed', 'train', 'train.py')),
    'the default trainer is the one beside the installed adapter entry',
  );
});

test('a dry run without --trainer uses the default and spawns nothing', async () => {
  const { root, datasetDir, defaultOut } = await setup();
  const run = await simt(
    ['finetune', 'train', '--root', root, '--python', process.execPath, '--json'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.dryRun, true);
  assert.deepEqual(doc.argv, [doc.trainer, '--dataset', datasetDir, '--out', defaultOut]);
  assert.ok(
    realpathSync(doc.trainer).endsWith(join('packages', 'embed', 'train', 'train.py')),
    `the default trainer is the installed package's train.py: ${doc.trainer}`,
  );
  assert.equal(existsSync(defaultOut), false, 'a dry run writes nothing');
});

/** Every .mjs file under `dir`, recursively. */
async function mjsFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await mjsFiles(abs)));
    else if (entry.name.endsWith('.mjs')) out.push(abs);
  }
  return out;
}

// The invocation boundary (ADR-296 ruling 1, re-affirmed unchanged by ADR-297) is the
// one thing the resolution change could have broken by accident: a `from '...py'`
// somewhere in the Node runtime would make training a load-time dependency. The scan
// is the assertion - static, whole-tree, and it names the file that crossed.
test('no Node module imports a Python trainer: the boundary is invoked, never imported', async () => {
  const roots = [join(ROOT, 'src'), join(ROOT, 'bin'), join(ROOT, 'packages', 'embed', 'src')];
  const offenders = [];
  for (const dir of roots) {
    for (const file of await mjsFiles(dir)) {
      const source = (await readFile(file, 'utf8')).replace(/\/\/[^\n]*/g, '');
      if (/(?:from|import|require)\s*\(?\s*['"][^'"]*\.py['"]/.test(source)) offenders.push(file);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'training code is spawned, never imported: no from/import/require of a .py path',
  );
});