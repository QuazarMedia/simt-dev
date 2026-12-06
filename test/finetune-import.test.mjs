// The fine-tune import contract: a bundle lands as a model only after it passes the
// trainer's declaration and the runtime, only at a name the adapter's registry already
// declares, and only as the inference contract's artefacts (ADR-292, ADR-296).
//
// The adapter is injected through adapterLoader: these tests exercise the gate's
// decisions - registry refusal, declaration verification, runtime validation, copy
// semantics, rollback - and nothing about any real model. A real bundle's landing is
// proved by the command run, not here.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { DEFAULT_MODEL_OUT_DIR, REQUIRED_ARTEFACTS, TRAIN_RESULT_FILE } from '../src/finetune/train.mjs';
import { importFinetuneBundle } from '../src/finetune/import.mjs';
import { tempDir } from './fixture.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const BUNDLE_FILES = {
  'config.json': '{"hidden_size": 8}',
  'tokenizer.json': '{"truncation": {"max_length": 128}}',
  'tokenizer_config.json': '{}',
  'onnx/model_int8.onnx': 'int8-bytes-for-the-test',
  'onnx/model.onnx': 'fp32-bytes-that-stay-behind',
};

/**
 * Write a bundle directory the declaration verifies: every file above is declared with
 * its true bytes, unless `omit` names a declaration entry to leave out or
 * `omitDeclaration` skips the declaration entirely. `tamper` corrupts one file after
 * the declaration is written, the way a truncated copy would.
 */
async function writeBundle(dir, { omit = [], omitDeclaration = false, tamper = null } = {}) {
  for (const [rel, content] of Object.entries(BUNDLE_FILES)) {
    if (omit.includes(rel)) continue;
    const path = join(dir, rel);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, content);
  }
  if (!omitDeclaration) {
    const artifacts = Object.entries(BUNDLE_FILES)
      .filter(([rel]) => !omit.includes(rel))
      .map(([path, content]) => ({ path, bytes: Buffer.byteLength(content), sha256: sha256(content) }));
    await writeFile(join(dir, TRAIN_RESULT_FILE), `${JSON.stringify({ schemaVersion: 1, artifacts }, null, 2)}\n`);
  }
  if (tamper) await writeFile(join(dir, tamper), `${await readFile(join(dir, tamper), 'utf8')}CORRUPTED`);
}

/** A fake adapter whose registry declares one model; the runtime answers a fixed vector. */
function adapterLoader({ models, hiddenDim = 8, failEmbed = null } = {}) {
  return async () => ({
    MODELS: models,
    describeModel: async () => ({ dimensions: 8, sequenceLength: 128 }),
    createTokenizer: () => ({ maxLength: 128 }),
    createEmbedder: async () => {
      if (failEmbed) throw new Error(failEmbed);
      return {
        hiddenDim,
        embed: async () => new Float32Array([0.5, 0.25, 0.125, 0.0625, 0.03, 0.02, 0.01, 0.005]),
        release: async () => {},
      };
    },
  });
}

const MODELS = { 'ft-model': null }; // dir filled per test below

test('a validated bundle lands as the registry-declared model', async () => {
  const root = await tempDir('finetune-import-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, true);
  assert.equal(result.written, true);
  assert.equal(result.alreadyPresent, false);
  assert.equal(result.declared, 5, 'all five declared artefacts were verified');
  assert.equal(result.validation.dimensions, 8);
  // The inference contract lands; the fp32 export and the declaration stay behind.
  for (const rel of REQUIRED_ARTEFACTS) {
    const landed = await readFile(join(target, rel), 'utf8');
    assert.equal(landed, BUNDLE_FILES[rel], `${rel} landed with the declared bytes`);
  }
  assert.equal(existsSync(join(target, 'onnx', 'model.onnx')), false, 'the fp32 export is not part of the model directory');
  assert.equal(existsSync(join(target, TRAIN_RESULT_FILE)), false, 'the declaration is not part of the model directory');
  assert.equal(existsSync(join(from, TRAIN_RESULT_FILE)), true, 'the source bundle is untouched');
});

test('the default --from is where finetune train writes', async () => {
  const root = await tempDir('finetune-import-default-');
  const from = join(root, DEFAULT_MODEL_OUT_DIR);
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, true);
  assert.equal(result.fromDir, from);
  assert.equal(result.written, true);
});

test('a dry run validates and reports without writing', async () => {
  const root = await tempDir('finetune-import-dry-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.written, false);
  assert.equal(existsSync(target), false, 'a dry run lands nothing');
});

test('a bundle already landed is a no-op, not a rewrite', async () => {
  const root = await tempDir('finetune-import-present-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from);
  for (const rel of REQUIRED_ARTEFACTS) {
    const path = join(target, rel);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, BUNDLE_FILES[rel]);
  }

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, true);
  assert.equal(result.alreadyPresent, true);
  assert.equal(result.written, false);
});

test('a different bundle at the same name is refused, the name is immutable', async () => {
  const root = await tempDir('finetune-import-divergent-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from);
  // The target holds the same bundle except one file: the refusal must name exactly
  // that file, proving the comparison is byte-per-artefact, not "directory differs".
  for (const rel of REQUIRED_ARTEFACTS) {
    const path = join(target, rel);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, BUNDLE_FILES[rel]);
  }
  await writeFile(join(target, 'config.json'), '{"hidden_size": 999}');

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /already holds a different bundle/);
  assert.match(result.error, /\(config\.json differ\)/);
  assert.doesNotMatch(result.error, /tokenizer\.json differ/, 'identical artefacts are not mismatches');
  assert.match(result.remedy, /immutable/);
});

test('bytes that disagree with the declaration fail before anything lands', async () => {
  const root = await tempDir('finetune-import-tampered-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from, { tamper: 'tokenizer.json' });

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /tokenizer\.json does not match its declaration/);
  assert.match(result.remedy, /finetune train/);
  assert.equal(existsSync(target), false);
});

test('a bundle with no declaration cannot be verified', async () => {
  const root = await tempDir('finetune-import-nodecl-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from, { omitDeclaration: true });

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, new RegExp(`no ${TRAIN_RESULT_FILE.replace('.', '\\.')}`));
  assert.equal(existsSync(target), false);
});

test('a declaration missing a required artefact is refused', async () => {
  const root = await tempDir('finetune-import-undeclared-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from, { omit: ['tokenizer.json'] });

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /declared no tokenizer\.json/);
  assert.equal(existsSync(target), false);
});

test('a name the registry does not carry is refused by name', async () => {
  const root = await tempDir('finetune-import-unknown-');
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'other-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /unknown model name "other-model"/);
  assert.match(result.error, /"ft-model"/, 'the refusal lists what the build does bundle');
  assert.match(result.remedy, /MODELS registry/);
});

test('a missing name is a usage error', async () => {
  const root = await tempDir('finetune-import-noname-');
  const result = await importFinetuneBundle({ root, apply: true, adapterLoader: adapterLoader({ models: MODELS }) });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /no model name given/);
});

test('an adapter without a registry is refused', async () => {
  const root = await tempDir('finetune-import-noreg-');
  const result = await importFinetuneBundle({
    root,
    name: 'ft-model',
    apply: true,
    adapterLoader: async () => ({ MODEL_NAME: 'simt-embed-v1-int8' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /declares no model registry/);
});

test('a bundle that fails runtime validation never lands', async () => {
  const root = await tempDir('finetune-import-badrt-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS, failEmbed: 'session broken' }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /failed runtime validation/);
  assert.match(result.error, /session broken/);
  assert.equal(existsSync(target), false);
});

test('a session that disagrees with the declaration fails validation', async () => {
  const root = await tempDir('finetune-import-dims-');
  const from = join(root, 'bundle');
  const target = join(root, 'models', 'ft-model');
  MODELS['ft-model'] = { dir: target };
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS, hiddenDim: 4 }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /produces 4 dimensions, the bundle declares 8/);
  assert.equal(existsSync(target), false);
});

test('a copy that fails mid-way rolls the half-landed directory back', async () => {
  const root = await tempDir('finetune-import-rollback-');
  const from = join(root, 'bundle');
  await writeBundle(from);
  // The registry names a directory under a path occupied by a file: the first mkdir
  // fails, and the rollback must leave nothing behind at the target.
  const blocker = join(root, 'blocked');
  await writeFile(blocker, 'not a directory');
  const target = join(blocker, 'ft-model');
  MODELS['ft-model'] = { dir: target };

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader({ models: MODELS }) });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /the copy failed/);
  assert.match(result.remedy, /rolled back/);
  assert.equal(existsSync(target), false);
});