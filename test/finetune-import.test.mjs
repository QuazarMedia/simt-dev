// The fine-tune import contract: a bundle lands in the repository's own model store only
// after it passes the trainer's declaration and the runtime, only under a name the
// declaration can carry (never a bundled model's name), and only as the inference
// contract's artefacts, with the name and its digest declared in the manifest
// (ADR-292, ADR-298).
//
// The adapter is injected through adapterLoader: these tests exercise the gate's
// decisions - name rules, declaration verification, runtime validation, digest
// immutability, copy semantics, rollback - and nothing about any real model. A real
// bundle's landing and selection is proved by the loop test, not here.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { DEFAULT_MODEL_OUT_DIR, REQUIRED_ARTEFACTS, TRAIN_RESULT_FILE } from '../src/finetune/train.mjs';
import { DEFAULT_MODEL_STORE } from '../src/finetune/store.mjs';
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

/** A fake adapter: the runtime the bundle must satisfy, with one bundled model name. */
function adapterLoader({ bundled = ['simt-embed-v1-int8'], hiddenDim = 8, failEmbed = null } = {}) {
  const models = Object.fromEntries(bundled.map((name) => [name, { dir: `/package/models/${name}` }]));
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

/** A repository with a manifest: the declaration has a file to land in. */
async function repoWithManifest() {
  const root = await tempDir('finetune-import-');
  await writeFile(join(root, 'simt.json'), `${JSON.stringify({ id: 'fixture', version: 1 }, null, 2)}\n`);
  return root;
}

const registryOf = async (root) => JSON.parse(await readFile(join(root, 'simt.json'), 'utf8')).models ?? null;

test('a validated bundle lands in the repo-local store and is declared', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, true);
  assert.equal(result.written, true);
  assert.equal(result.alreadyPresent, false);
  assert.equal(result.declared, 5, 'all five declared artefacts were verified');
  assert.equal(result.validation.dimensions, 8);
  assert.equal(result.targetDir, join(root, DEFAULT_MODEL_STORE, 'ft-model'), 'the store is the repository’s, not the package’s');
  // The inference contract lands; the fp32 export and the declaration stay behind.
  for (const rel of REQUIRED_ARTEFACTS) {
    const landed = await readFile(join(result.targetDir, rel), 'utf8');
    assert.equal(landed, BUNDLE_FILES[rel], `${rel} landed with the declared bytes`);
  }
  assert.equal(existsSync(join(result.targetDir, 'onnx', 'model.onnx')), false, 'the fp32 export is not part of the model directory');
  assert.equal(existsSync(join(result.targetDir, TRAIN_RESULT_FILE)), false, 'the declaration is not part of the model directory');
  assert.equal(existsSync(join(from, TRAIN_RESULT_FILE)), true, 'the source bundle is untouched');

  const declared = (await registryOf(root))['ft-model'];
  assert.equal(declared.path, `${DEFAULT_MODEL_STORE}/ft-model`, 'the declaration is repository-relative');
  assert.equal(declared.bundleSha256, result.bundleSha256, 'the declaration records the digest that was verified');
  assert.equal(declared.artefacts.length, REQUIRED_ARTEFACTS.length);
  assert.equal(declared.dimensions, 8);
  assert.equal(declared.sequenceLength, 128);
});

test('the default --from is where finetune train writes', async () => {
  const root = await repoWithManifest();
  const from = join(root, DEFAULT_MODEL_OUT_DIR);
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, true);
  assert.equal(result.fromDir, from);
  assert.equal(result.written, true);
});

test('a dry run validates and reports without writing', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', adapterLoader: adapterLoader() });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.written, false);
  assert.equal(result.bundleSha256.length, 64);
  assert.equal(existsSync(result.targetDir), false, 'a dry run lands nothing');
  assert.equal(await registryOf(root), null, 'a dry run declares nothing');
});

test('a bundle already landed is a no-op, not a rewrite', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);
  const first = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });
  assert.equal(first.ok, true);

  const again = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(again.ok, true);
  assert.equal(again.alreadyPresent, true);
  assert.equal(again.written, false);
  assert.equal(again.bundleSha256, first.bundleSha256);
});

test('a different bundle under a declared name is refused, the name is immutable', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);
  const first = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });
  assert.equal(first.ok, true);

  // A retrained bundle: same name, different bytes, both changed in the declaration.
  await writeFile(join(from, 'config.json'), '{"hidden_size": 16}');
  const declaration = JSON.parse(await readFile(join(from, TRAIN_RESULT_FILE), 'utf8'));
  const changed = await readFile(join(from, 'config.json'));
  declaration.artifacts = declaration.artifacts.map((art) => (art.path === 'config.json'
    ? { ...art, bytes: changed.length, sha256: sha256(changed.toString()) }
    : art));
  await writeFile(join(from, TRAIN_RESULT_FILE), `${JSON.stringify(declaration, null, 2)}\n`);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /"ft-model" is declared as bundle/);
  assert.match(result.error, /this bundle is/);
  assert.match(result.remedy, /import this bundle under a new name/);
  // The store still serves the bytes the declaration names.
  const stored = await readFile(join(root, DEFAULT_MODEL_STORE, 'ft-model', 'config.json'), 'utf8');
  assert.equal(stored, BUNDLE_FILES['config.json']);
});

test('a bundled model name is refused: an import may not shadow the package', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({
    root,
    fromDir: from,
    name: 'simt-embed-v1-int8',
    apply: true,
    adapterLoader: adapterLoader(),
  });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /is a bundled model/);
  assert.match(result.remedy, /"simt-embed-v1-int8"/, 'the refusal names the bundled set');
  assert.equal(existsSync(join(root, DEFAULT_MODEL_STORE, 'simt-embed-v1-int8')), false);
});

test('a name that is not a usable identifier is refused', async () => {
  const root = await repoWithManifest();
  const result = await importFinetuneBundle({ root, name: '../escape', apply: true, adapterLoader: adapterLoader() });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /not a usable model name/);
});

test('bytes that disagree with the declaration fail before anything lands', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from, { tamper: 'tokenizer.json' });

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /tokenizer\.json does not match its declaration/);
  assert.match(result.remedy, /finetune train/);
  assert.equal(existsSync(join(root, DEFAULT_MODEL_STORE, 'ft-model')), false);
});

test('a bundle with no declaration cannot be verified', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from, { omitDeclaration: true });

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, new RegExp(`no ${TRAIN_RESULT_FILE.replace('.', '\\.')}`));
  assert.equal(existsSync(join(root, DEFAULT_MODEL_STORE, 'ft-model')), false);
});

test('a declaration missing a required artefact is refused', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from, { omit: ['tokenizer.json'] });

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /declared no tokenizer\.json/);
  assert.equal(existsSync(join(root, DEFAULT_MODEL_STORE, 'ft-model')), false);
});

test('an adapter without a registry still imports: the store is the repository’s', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({
    root,
    fromDir: from,
    name: 'ft-model',
    apply: true,
    adapterLoader: async () => ({
      describeModel: async () => ({ dimensions: 8, sequenceLength: 128 }),
      createTokenizer: () => ({ maxLength: 128 }),
      createEmbedder: async () => ({
        hiddenDim: 8,
        embed: async () => new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
        release: async () => {},
      }),
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.written, true);
});

test('a missing name is a usage error', async () => {
  const root = await repoWithManifest();
  const result = await importFinetuneBundle({ root, apply: true, adapterLoader: adapterLoader() });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'usage');
  assert.match(result.error, /no model name given/);
});

test('a bundle that fails runtime validation never lands', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({
    root,
    fromDir: from,
    name: 'ft-model',
    apply: true,
    adapterLoader: adapterLoader({ failEmbed: 'session broken' }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /failed runtime validation/);
  assert.match(result.error, /session broken/);
  assert.equal(existsSync(join(root, DEFAULT_MODEL_STORE, 'ft-model')), false);
});

test('a session that disagrees with the declaration fails validation', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({
    root,
    fromDir: from,
    name: 'ft-model',
    apply: true,
    adapterLoader: adapterLoader({ hiddenDim: 4 }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /produces 4 dimensions, the bundle declares 8/);
  assert.equal(existsSync(join(root, DEFAULT_MODEL_STORE, 'ft-model')), false);
});

test('a copy that fails mid-way rolls the half-landed directory back', async () => {
  const root = await repoWithManifest();
  const from = join(root, 'bundle');
  await writeBundle(from);
  // The store root is a file: the first mkdir fails, and the rollback must leave
  // nothing behind at the target.
  await mkdir(join(root, '.simt', 'local'), { recursive: true });
  await writeFile(join(root, '.simt', 'local', 'models'), 'not a directory');

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /the copy failed/);
  assert.match(result.remedy, /rolled back/);
  assert.equal(await registryOf(root), null, 'a failed copy declares nothing');
});

test('a repository with no manifest cannot declare, and the copy is rolled back', async () => {
  const root = await tempDir('finetune-import-nomanifest-');
  const from = join(root, 'bundle');
  await writeBundle(from);

  const result = await importFinetuneBundle({ root, fromDir: from, name: 'ft-model', apply: true, adapterLoader: adapterLoader() });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'run');
  assert.match(result.error, /the declaration failed: no simt\.json/);
  assert.match(result.remedy, /simt init --yes/);
  assert.equal(existsSync(join(root, DEFAULT_MODEL_STORE, 'ft-model')), false, 'simt.json and the store agree: nothing landed');
});
