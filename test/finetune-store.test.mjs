// The repo-local model store and its declaration (plan 0018 FT04).
//
// A fine-tuned model must survive the checkout and be selectable by name in any
// repository, so the store lives under the consuming repository's own ignored local
// state and the manifest declares which name serves which bytes. These tests pin the
// parts a reader depends on: the digest that makes re-import reproducible, the
// boundary that refuses a declaration no reader could serve, absence reported by name
// with the command that restores it, and the encoder resolving the declaration before
// the package's bundled registry.

import assert from 'node:assert/strict';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { bundleSha256, declaredModels, resolveDeclaredModel, DEFAULT_MODEL_STORE } from '../src/finetune/store.mjs';
import { probeBuiltinEmbed, setBuiltinAdapterLoader } from '../src/index/embed-builtin.mjs';
import { describeEncoder } from '../src/index/encoder.mjs';
import { manifestProblems } from '../src/manifest/schema.mjs';
import { tempDir } from './fixture.mjs';

const DIGEST = 'a'.repeat(64);

async function repoWith(models, extra = {}) {
  const root = await tempDir('finetune-store-');
  await writeFile(join(root, 'simt.json'), `${JSON.stringify({ id: 'fixture', version: 1, models, ...extra }, null, 2)}\n`);
  return root;
}

test('the bundle digest is order-independent and changes with the bytes', () => {
  const artifacts = [
    { path: 'tokenizer.json', bytes: 2, sha256: 'b'.repeat(64) },
    { path: 'config.json', bytes: 1, sha256: 'c'.repeat(64) },
  ];
  const reversed = [...artifacts].reverse();
  assert.equal(bundleSha256(artifacts), bundleSha256(reversed));
  const changed = [{ ...artifacts[1], sha256: 'd'.repeat(64) }, artifacts[0]];
  assert.notEqual(bundleSha256(artifacts), bundleSha256(changed));
});

test('declaredModels drops entries no reader could serve', () => {
  assert.deepEqual(declaredModels({ models: { good: { path: '.simt/local/models/good' }, bad: { path: '' }, junk: 3 } }), {
    good: { path: '.simt/local/models/good' },
  });
  assert.deepEqual(declaredModels(null), {});
  assert.deepEqual(declaredModels({ models: [] }), {});
});

test('the schema accepts a declaration and refuses one that escapes the repository', () => {
  const valid = {
    models: {
      'ft-model': {
        path: `${DEFAULT_MODEL_STORE}/ft-model`,
        bundleSha256: DIGEST,
        dimensions: 384,
        sequenceLength: 256,
        artefacts: [{ path: 'config.json', bytes: 10, sha256: DIGEST }],
      },
    },
  };
  assert.deepEqual(manifestProblems(valid), []);
  assert.match(manifestProblems({ models: ['nope'] }).join('\n'), /models must be an object/);
  assert.match(manifestProblems({ models: { 'ft-model': { path: '/tmp/model' } } }).join('\n'), /must stay inside the repository/);
  assert.match(manifestProblems({ models: { 'ft-model': { path: '../model' } } }).join('\n'), /must stay inside the repository/);
  assert.match(manifestProblems({ models: { 'ft model': { path: 'x' } } }).join('\n'), /not a usable model name/);
  assert.match(manifestProblems({ models: { 'ft-model': { path: 'x', bundleSha256: 'short' } } }).join('\n'), /sha256/);
});

test('resolveDeclaredModel answers none, local, then absent by name', async () => {
  const root = await repoWith({
    'ft-model': { path: `${DEFAULT_MODEL_STORE}/ft-model`, bundleSha256: DIGEST },
  });

  assert.equal((await resolveDeclaredModel(root, 'not-declared')).kind, 'none', 'an undeclared name falls through to the package');

  await mkdir(join(root, DEFAULT_MODEL_STORE, 'ft-model'), { recursive: true });
  const local = await resolveDeclaredModel(root, 'ft-model');
  assert.equal(local.kind, 'local');
  assert.equal(local.dir, join(root, DEFAULT_MODEL_STORE, 'ft-model'));
  assert.equal(local.sha256, DIGEST);

  await rm(join(root, DEFAULT_MODEL_STORE, 'ft-model'), { recursive: true });
  const absent = await resolveDeclaredModel(root, 'ft-model');
  assert.equal(absent.kind, 'absent');
  assert.match(absent.error, /declared in simt\.json but absent/);
  assert.match(absent.error, /simt finetune import --name ft-model --yes/, 'the error names the command that restores it');
});

test('resolveDeclaredModel never serves a path outside the repository', async () => {
  const root = await repoWith({ 'ft-model': { path: '../outside', bundleSha256: DIGEST } });
  const resolved = await resolveDeclaredModel(root, 'ft-model');
  assert.equal(resolved.kind, 'absent');
  assert.match(resolved.error, /resolves outside this repository/);
});

test('a declared model reached through a link out of the repository is absent', async () => {
  const root = await repoWith({ 'ft-model': { path: 'linked-model', bundleSha256: DIGEST } });
  const outside = await tempDir('finetune-store-outside-');
  await symlink(outside, join(root, 'linked-model'), 'dir');
  const resolved = await resolveDeclaredModel(root, 'ft-model');
  assert.equal(resolved.kind, 'absent');
  assert.match(resolved.error, /resolves outside this repository/);
});

test('a declared model is the encoder’s answer before the bundle registry', async () => {
  const root = await repoWith({
    'ft-model': { path: `${DEFAULT_MODEL_STORE}/ft-model`, bundleSha256: DIGEST },
  });
  await mkdir(join(root, DEFAULT_MODEL_STORE, 'ft-model'), { recursive: true });

  const fake = {
    MODELS: { 'simt-embed-v1-int8': { dir: join(root, 'package-model') } },
    MODEL_NAME: 'simt-embed-v1-int8',
    MODEL_DIR: join(root, 'package-model'),
    describeModel: async () => ({ dimensions: 8, sequenceLength: 128 }),
    createTokenizer: () => ({ maxLength: 128 }),
    createEmbedder: async () => ({
      hiddenDim: 8,
      embed: async () => new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
      release: async () => {},
    }),
  };
  await setBuiltinAdapterLoader(async () => fake);
  try {
    const probe = await probeBuiltinEmbed('ft-model', { root });
    assert.equal(probe.ok, true);
    assert.equal(probe.source, 'local', 'the declaration answers before the package');
    assert.equal(probe.store, `${DEFAULT_MODEL_STORE}/ft-model`);
    assert.equal(probe.sha256, DIGEST);
    assert.equal(probe.dimensions, 8);

    const encoder = await describeEncoder({ mode: 'builtin', model: 'ft-model' }, { root });
    assert.equal(encoder.source, 'local');
    assert.equal(encoder.sha256, DIGEST);
    assert.equal(encoder.dimensions, 8);
    assert.equal(encoder.session.dir, join(root, DEFAULT_MODEL_STORE, 'ft-model'));
    // The identity carries the declared bytes: re-importing different ones is a new
    // encoder generation and must not reuse the old vectors.
    const rebound = await describeEncoder({ mode: 'builtin', model: 'ft-model' }, { root });
    assert.equal(rebound.key, encoder.key);
    const bundled = await describeEncoder({ mode: 'builtin', model: 'simt-embed-v1-int8' }, { root });
    assert.equal(bundled.source, 'bundled');
    assert.notEqual(bundled.key, encoder.key);
  } finally {
    await setBuiltinAdapterLoader(null);
  }
});

test('a declared model whose bytes are gone is reported absent, never substituted', async () => {
  const root = await repoWith({
    'ft-model': { path: `${DEFAULT_MODEL_STORE}/ft-model`, bundleSha256: DIGEST },
  });
  const fake = {
    MODELS: { 'simt-embed-v1-int8': { dir: join(root, 'package-model') } },
    MODEL_NAME: 'simt-embed-v1-int8',
    MODEL_DIR: join(root, 'package-model'),
    describeModel: async () => ({ dimensions: 8, sequenceLength: 128 }),
    createTokenizer: () => ({ maxLength: 128 }),
    createEmbedder: async () => ({
      hiddenDim: 8,
      embed: async () => new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
      release: async () => {},
    }),
  };
  await setBuiltinAdapterLoader(async () => fake);
  try {
    const probe = await probeBuiltinEmbed('ft-model', { root });
    assert.equal(probe.ok, false);
    assert.equal(probe.cause, 'absent-model');
    assert.match(probe.error, /declared in simt\.json but absent/);
    assert.match(probe.error, /simt finetune import --name ft-model/);
  } finally {
    await setBuiltinAdapterLoader(null);
  }
});
