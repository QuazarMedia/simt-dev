// The whole fine-tune loop from a repository that is not this checkout (plan 0018 FT05).
//
// FT01-FT04 made each stage reachable; this test is the acceptance that they compose:
// export the split, provision a repository-local trainer environment, drive a trainer,
// import its bundle into the repository's own store, select it by name, and evaluate it
// against the bundled baseline — every artefact on disk where the slices say it is.
//
// The trainer here is a stand-in, and honestly so: no test can train a sentence
// transformer, so the fixture trainer copies the bundled model into the bundle shape and
// declares it. That is enough to prove the *path* — the argument contract, the artefact
// declaration, the runtime validation, the store, the declaration, name selection and the
// receipt — while the number it produces is meaningless by construction and the test says
// so. The real runtime is used throughout: the imported bundle is loaded by the same ONNX
// session that serves the index, and `local doctor` answers from it.

import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { DEFAULT_ENV_DIR } from '../src/finetune/env.mjs';
import { DEFAULT_MODEL_OUT_DIR } from '../src/finetune/train.mjs';
import { DEFAULT_MODEL_STORE } from '../src/finetune/store.mjs';
import { DEFAULT_OUT_DIR } from '../src/finetune/dataset.mjs';
import { DEFAULT_RECEIPT_DIR } from '../src/finetune/evaluate.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BUNDLED = join(ROOT, 'packages', 'embed', 'models', 'simt-embed-v1-int8');
const MODEL = 'simt-embed-ft-v1-int8';
const ENV = { SIMT_DEV_WORKSPACE: 'off' };

/** A repository with a small history and a manifest, the shape a foreign repository has
 *  when it adopts the tool. */
async function stageRepo() {
  const root = await tempDir('simt-finetune-loop-');
  await git(['init', '-q'], { cwd: root });
  const write = async (rel, body, date, subject) => {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    await git(['add', '-A'], { cwd: root });
    await git(['commit', '-qm', subject], { cwd: root, env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  };
  await write('src/a.mjs', 'export const a = 1;\n', '2026-01-01T00:00:00+00:00', 'initial modules');
  await write('src/b.mjs', 'export const b = 1;\n', '2026-01-02T00:00:00+00:00', 'add module b');
  await write('src/a.mjs', 'export const a = 2;\n', '2026-02-01T00:00:00+00:00', 'tune module a');
  await write('src/b.mjs', 'export const b = 2;\n', '2026-03-01T00:00:00+00:00', 'tune module b');
  await write('src/a.mjs', 'export const a = 3;\n', '2026-04-01T00:00:00+00:00', 'rework module a');
  await writeFile(
    join(root, 'simt.json'),
    `${JSON.stringify({ id: 'fixture', version: 1, local: { embed: { model: 'simt-embed-v1-int8' } } }, null, 2)}\n`,
  );
  return root;
}

/** The stand-in trainer: copy the bundled model into the bundle shape, declare its bytes. */
async function writeTrainer(root) {
  const path = join(root, 'trainer.py');
  const script = `import argparse, hashlib, json, os

SOURCE = ${JSON.stringify(BUNDLED)}
REQUIRED = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_int8.onnx']

parser = argparse.ArgumentParser()
parser.add_argument('--dataset', required=True)
parser.add_argument('--out', required=True)
args = parser.parse_args()

artifacts = []
for rel in REQUIRED:
    src = os.path.join(SOURCE, rel)
    dst = os.path.join(args.out, rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    with open(src, 'rb') as handle:
        data = handle.read()
    with open(dst, 'wb') as handle:
        handle.write(data)
    artifacts.append({'path': rel, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})

with open(os.path.join(args.out, 'train-result.json'), 'w') as handle:
    json.dump({'schemaVersion': 1, 'artifacts': artifacts}, handle, indent=2)
`;
  await writeFile(path, script);
  return path;
}

// Each step runs with --json, which reports a failure on stdout, so a failing step's message
// is in stdout when stderr is empty.
test('the whole loop runs from a fixture repository', { timeout: 300000 }, async () => {
  const root = await stageRepo();
  const trainer = await writeTrainer(root);
  const env = ENV;

  // 1. export — the split, the leakage report and the manifest.
  const exported = await simt(
    ['finetune', 'export', '--root', root, '--cutoff', '2026-03-15', '--yes', '--json'],
    { cwd: root, env },
  );
  assert.equal(exported.code, 0, exported.stderr || exported.stdout);
  assert.equal(JSON.parse(exported.stdout).written, true);
  const dataset = join(root, DEFAULT_OUT_DIR);
  assert.ok(existsSync(join(dataset, 'manifest.json')), 'the export is the dataset the trainer reads');
  assert.equal(JSON.parse(await readFile(join(dataset, 'manifest.json'), 'utf8')).leakage.leakFree, true);

  // 2. provision — an environment inside the repository, with the pins the package ships.
  //    The fixture's pins are empty on purpose: no network, no torch, and the point is the
  //    per-repository environment, not the wheel.
  const pins = join(root, 'pins.txt');
  await writeFile(pins, '# the fixture installs nothing: the trainer below is a stand-in\n');
  const provisioned = await simt(
    ['finetune', 'env', '--root', root, '--requirements', pins, '--python', 'python3', '--yes', '--json'],
    { cwd: root, env },
  );
  assert.equal(provisioned.code, 0, provisioned.stderr || provisioned.stdout);
  const provision = JSON.parse(provisioned.stdout);
  assert.equal(provision.written, true);
  assert.ok(provision.envDir.startsWith(join(root, DEFAULT_ENV_DIR)), 'the environment is repository-local');
  assert.ok(existsSync(provision.envPython), 'the environment has an interpreter');
  const ignore = await readFile(join(root, '.gitignore'), 'utf8');
  assert.match(ignore, /\.simt\/local\//, 'the environment and the store are gitignored');

  // 3. train — the trainer is spawned, and the bundle it declares is verified byte for byte.
  const trained = await simt(
    ['finetune', 'train', '--root', root, '--python', provision.envPython, '--trainer', trainer, '--yes', '--json'],
    { cwd: root, env },
  );
  assert.equal(trained.code, 0, trained.stderr || trained.stdout);
  const train = JSON.parse(trained.stdout);
  assert.equal(train.written, true);
  assert.equal(train.artifacts.length, 4, 'every declared inference artefact was verified');
  assert.equal(train.outDir, join(root, DEFAULT_MODEL_OUT_DIR));

  // 4. import — into the repository's store, declared in the repository's manifest.
  const imported = await simt(
    ['finetune', 'import', '--root', root, '--name', MODEL, '--yes', '--json'],
    { cwd: root, env },
  );
  assert.equal(imported.code, 0, imported.stderr || imported.stdout);
  const importedDoc = JSON.parse(imported.stdout);
  assert.equal(importedDoc.written, true);
  assert.equal(importedDoc.name, MODEL);
  assert.equal(importedDoc.targetDir, join(root, DEFAULT_MODEL_STORE, MODEL));
  const manifest = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));
  assert.equal(manifest.models[MODEL].path, `${DEFAULT_MODEL_STORE}/${MODEL}`, 'the declaration is committed with the repository');
  assert.equal(manifest.models[MODEL].bundleSha256, importedDoc.bundleSha256);
  assert.equal(manifest.models[MODEL].artefacts.length, 4);

  // The store is gitignored; the declaration is not. That split is what makes the store
  // reproducible from a clone rather than carried in it.
  const ignored = await git(['check-ignore', join(DEFAULT_MODEL_STORE, MODEL, 'config.json')], { cwd: root });
  assert.match(ignored.stdout, /config\.json/, 'the store must not be committable');

  // 5. select by name: the manifest's local.embed.model is the only switch.
  manifest.local = { embed: { model: MODEL } };
  await writeFile(join(root, 'simt.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const doctor = await simt(['local', 'doctor', '--root', root, '--json'], { cwd: root, env });
  assert.equal(doctor.code, 0, doctor.stderr || doctor.stdout);
  const probe = JSON.parse(doctor.stdout);
  assert.equal(probe.embed.ok, true, probe.embed.error);
  assert.equal(probe.embed.model, MODEL);
  assert.equal(probe.embed.source, 'local', 'the repository declaration answers before the package');
  assert.equal(probe.embed.store, `${DEFAULT_MODEL_STORE}/${MODEL}`);
  assert.equal(probe.embed.sha256, importedDoc.bundleSha256, 'the doctor names the bytes the declaration records');
  assert.equal(probe.embed.dimensions, 384);

  // 6. evaluate — the receipt carries the delta, the interval, the cutoff and leakage.
  const evaluated = await simt(
    ['finetune', 'evaluate', '--root', root, '--model', MODEL, '--yes', '--json'],
    { cwd: root, env },
  );
  assert.equal(evaluated.code, 0, evaluated.stderr || evaluated.stdout);
  const evaluation = JSON.parse(evaluated.stdout);
  assert.equal(evaluation.written, true);
  const receiptPath = join(root, DEFAULT_RECEIPT_DIR, `${MODEL}.json`);
  assert.equal(evaluation.receiptPath, receiptPath);
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  assert.equal(receipt.model.name, MODEL);
  assert.equal(receipt.model.source, 'local');
  assert.equal(receipt.baseline.name, 'simt-embed-v1-int8');
  assert.equal(typeof receipt.recall.delta, 'number');
  assert.equal(receipt.bar.verdict, 'below', 'the stand-in trainer copied the baseline, so the honest delta is zero');
  assert.equal(receipt.dataset.leakage.leakFree, true);
  assert.equal(receipt.tasks.evaluated, 1, 'the April task is the holdout');

  // Every stage's artefact, in one assertion list, so a missing one names itself.
  for (const [label, path] of [
    ['dataset manifest', join(dataset, 'manifest.json')],
    ['dataset train side', join(dataset, 'train.jsonl')],
    ['dataset eval side', join(dataset, 'eval.jsonl')],
    ['trainer environment', provision.envPython],
    ['trainer declaration', join(train.outDir, 'train-result.json')],
    ['model store', join(importedDoc.targetDir, 'onnx', 'model_int8.onnx')],
    ['evaluation receipt', receiptPath],
  ]) {
    assert.ok(await stat(path).then(() => true, () => false), `${label} is missing at ${path}`);
  }
});
