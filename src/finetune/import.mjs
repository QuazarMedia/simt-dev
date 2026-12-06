// `simt finetune import` — land a trained bundle in the repository's own model store.
//
// Import is the gate between ".simt/local holds a bundle the trainer declared" and
// "this repository serves the model by name". It proves the bundle twice before anything
// is written: once against the trainer's declaration (every artefact's bytes match the
// hash it was trained with — the same contract `train` enforces), and once through the
// runtime itself (the tokenizer and the INT8 session load from the bundle and answer a
// real query). Only then does it copy the inference contract's artefacts into
// `.simt/local/models/<name>/` and record the name in the manifest's `models` registry.
//
// The store is the repository's, not the package's (plan 0018 FT04): a checkout-relative
// model directory dies with the checkout and exists in no repository that installed the
// package. The declaration is the durable half — it is committed, and it names the digest
// of the bytes it serves, so a clone restores the store by importing the same bundle and
// is refused one whose bytes differ.
//
// A name is immutable once declared, and may not shadow a bundled model: a name that
// means two bundles means nothing, and answering one from the other is the substitution
// ADR-292 forbids. The bundle's extra files (the fp32 export, the trainer's declaration)
// stay where the trainer wrote them — the model directory carries the inference contract
// and nothing else, the shape every bundled model shares.

import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { CLI, MANIFEST_FILE } from '../name.mjs';
import { ensureLocalIgnored } from './env.mjs';
import {
  DEFAULT_MODEL_STORE,
  MODEL_NAME_PATTERN,
  bundleSha256,
  declareModel,
  readModelRegistry,
  resolveDeclaredModel,
} from './store.mjs';
import { DEFAULT_MODEL_OUT_DIR, REQUIRED_ARTEFACTS, sha256File, verifyDeclaredArtifacts } from './train.mjs';

const VALIDATION_QUERY = 'simt finetune import validation query';

async function loadDefaultAdapter() {
  return import('@simt-dev/embed');
}

/**
 * The runtime is the last word: the bundle must load and answer, not merely exist.
 * Mirrors the checks the index runtime makes when it opens a session, so a bundle
 * that passes here cannot fail differently there.
 */
async function validateThroughRuntime(adapter, dir) {
  const policy = await adapter.describeModel(dir);
  const tokenizer = adapter.createTokenizer(dir);
  const embedder = await adapter.createEmbedder(dir, tokenizer.maxLength);
  try {
    if (tokenizer.maxLength !== policy.sequenceLength) {
      throw new Error(`the tokenizer allows ${tokenizer.maxLength} tokens, the bundle declares ${policy.sequenceLength}`);
    }
    if (embedder.hiddenDim != null && embedder.hiddenDim !== policy.dimensions) {
      throw new Error(`the session produces ${embedder.hiddenDim} dimensions, the bundle declares ${policy.dimensions}`);
    }
    const vector = await embedder.embed(VALIDATION_QUERY, tokenizer);
    if (!vector?.some((value) => value !== 0) || !vector.every(Number.isFinite)) {
      throw new Error('the bundle loaded but answered with no usable vector');
    }
    return { dimensions: policy.dimensions, sequenceLength: policy.sequenceLength, vectorDimensions: vector.length };
  } finally {
    if (typeof embedder.release === 'function') await embedder.release();
  }
}

/**
 * Validate a trained bundle and land it as a declared repository model.
 *
 * @param {{root: string, fromDir?: string, name?: string, apply?: boolean, adapterLoader?: () => Promise<object>}} options
 *   `fromDir` defaults to where `finetune train` writes; `adapterLoader` is the seam
 *   the tests use to exercise the contract without touching node_modules.
 * @returns {Promise<object>} `{ok: true, ...}` on success, or
 *   `{ok: false, kind: 'usage'|'run', error, remedy}` - `usage` for a name or a
 *   declaration the reader must fix, `run` for a bundle that did not deliver.
 */
export async function importFinetuneBundle({ root, fromDir, name, apply = false, adapterLoader }) {
  const from = resolve(String(fromDir ?? join(root, DEFAULT_MODEL_OUT_DIR)));
  const modelName = String(name ?? '');

  // The adapter supplies the runtime the bundle must satisfy. It is not the registry any
  // more (plan 0018 FT04): an imported model is this repository's, not the package's.
  let adapter;
  try {
    adapter = await (adapterLoader ?? loadDefaultAdapter)();
  } catch (err) {
    return {
      ok: false,
      kind: 'usage',
      error: `cannot load the @simt-dev/embed adapter: ${err?.message ?? String(err)}`,
      remedy: 'install @simt-dev/embed beside simt-dev - it is the runtime the bundle must satisfy',
    };
  }
  if (!modelName) {
    return {
      ok: false,
      kind: 'usage',
      error: 'no model name given',
      remedy: `pass: ${CLI} finetune import --name <model> - the name the bundle is declared as`,
    };
  }
  if (!MODEL_NAME_PATTERN.test(modelName)) {
    return {
      ok: false,
      kind: 'usage',
      error: `"${modelName}" is not a usable model name`,
      remedy: 'a model name starts with a letter or digit and carries only letters, digits, dot, dash or underscore (at most 64 characters)',
    };
  }
  // A bundled name is the package's answer. Importing over it would make one name serve
  // two bundles depending on which directory the reader looked in.
  const bundled = adapter.MODELS ?? null;
  if (bundled !== null && Object.hasOwn(bundled, modelName)) {
    const names = Object.keys(bundled).map((entry) => `"${entry}"`).join(', ');
    return {
      ok: false,
      kind: 'usage',
      error: `"${modelName}" is a bundled model; this build serves it from @simt-dev/embed`,
      remedy: `import the bundle under a name the package does not carry (bundled: ${names}); an imported model is declared in this repository, a bundled one is not`,
    };
  }

  const verified = await verifyDeclaredArtifacts(from);
  if (!verified.ok) {
    return { ok: false, kind: 'run', error: verified.error, remedy: verified.remedy };
  }

  const copySet = verified.artifacts.filter((art) => REQUIRED_ARTEFACTS.includes(art.path));
  const digest = bundleSha256(copySet);

  // The declaration decides the target when the name already has one. A different digest
  // under a declared name is refused before anything is written: the recorded digest is
  // what a clone re-imports against, so a silent replacement would break reproducibility
  // and make the SHA in the manifest a lie.
  const registry = await readModelRegistry(root);
  if (registry.error !== null) {
    return {
      ok: false,
      kind: 'usage',
      error: `the model registry is unreadable: ${registry.error}`,
      remedy: `fix the ${MANIFEST_FILE} bytes, then re-run: ${CLI} finetune import --yes`,
    };
  }
  const declared = registry.models[modelName];
  if (declared !== undefined && typeof declared.bundleSha256 === 'string' && declared.bundleSha256 !== digest) {
    return {
      ok: false,
      kind: 'usage',
      error: `"${modelName}" is declared as bundle ${declared.bundleSha256.slice(0, 12)}, this bundle is ${digest.slice(0, 12)}`,
      remedy: 'a declared name is immutable; import this bundle under a new name, and the declaration will record which bytes it serves',
    };
  }

  let validation;
  try {
    validation = await validateThroughRuntime(adapter, from);
  } catch (err) {
    return {
      ok: false,
      kind: 'run',
      error: `the bundle failed runtime validation: ${err?.message ?? String(err)}`,
      remedy: `a bundle that does not load is not importable; re-run: ${CLI} finetune train --yes`,
    };
  }

  const target = declared !== undefined && typeof declared.path === 'string'
    ? resolve(root, declared.path)
    : join(root, DEFAULT_MODEL_STORE, modelName);
  const entry = {
    path: declared !== undefined && typeof declared.path === 'string'
      ? declared.path
      : `${DEFAULT_MODEL_STORE}/${modelName}`,
    bundleSha256: digest,
    dimensions: validation.dimensions,
    sequenceLength: validation.sequenceLength,
    artefacts: copySet.map((art) => ({ path: art.path, bytes: art.bytes, sha256: art.sha256 })),
  };

  // An existing target is compared, not overwritten: identical bytes mean the bundle is
  // already landed (a no-op), different bytes mean the store disagrees with the
  // declaration and the reader has a second problem to see.
  let targetExists = false;
  try {
    await stat(target);
    targetExists = true;
  } catch {
    targetExists = false;
  }
  if (targetExists) {
    const mismatches = [];
    for (const art of copySet) {
      let actual = null;
      try {
        actual = await sha256File(join(target, art.path));
      } catch {
        actual = null;
      }
      if (!actual || actual.sha256 !== art.sha256 || actual.bytes !== art.bytes) mismatches.push(art.path);
    }
    if (mismatches.length === 0) {
      const declaredNow = declared !== undefined;
      if (!declaredNow && apply) {
        const written = await declareModel(root, { name: modelName, entry });
        if (!written.ok) {
          return { ok: false, kind: 'run', error: written.error, remedy: written.remedy };
        }
      }
      return {
        ok: true,
        root,
        fromDir: from,
        name: modelName,
        targetDir: target,
        written: !declaredNow && apply,
        dryRun: !apply,
        alreadyPresent: true,
        bundleSha256: digest,
        declared: verified.artifacts.length,
        registry: { declared: declaredNow || apply, path: entry.path, sha256: digest },
        validation,
        artifacts: copySet,
      };
    }
    return {
      ok: false,
      kind: 'usage',
      error: `${target} already holds a different bundle (${mismatches.join(', ')} differ)`,
      remedy: 'a model directory is immutable once landed; import the bundle under a new name',
    };
  }

  if (!apply) {
    return {
      ok: true,
      root,
      fromDir: from,
      name: modelName,
      targetDir: target,
      written: false,
      dryRun: true,
      alreadyPresent: false,
      bundleSha256: digest,
      declared: verified.artifacts.length,
      registry: { declared: false, path: entry.path, sha256: digest },
      validation,
      artifacts: copySet,
    };
  }

  const gitignoreUpdated = await ensureLocalIgnored(root);
  const copied = [];
  try {
    for (const art of copySet) {
      const dest = join(target, art.path);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(join(from, art.path), dest);
      const actual = await sha256File(dest);
      if (actual.sha256 !== art.sha256 || actual.bytes !== art.bytes) {
        throw new Error(`${art.path} changed on the way in: copied ${actual.sha256}, declared ${art.sha256}`);
      }
      copied.push({ path: art.path, ...actual });
    }
  } catch (err) {
    // A failed import lands nothing: the target did not exist before this run, so
    // everything under it is what this run wrote, and a half-imported bundle left
    // behind is a model the doctor would report broken.
    await rm(target, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      kind: 'run',
      error: `the copy failed: ${err?.message ?? String(err)}`,
      remedy: `the model directory was rolled back; fix the cause and re-run: ${CLI} finetune import --yes`,
    };
  }

  // The declaration follows the bytes: a manifest entry that names a directory the copy
  // never finished is the "declared but absent" state, and it is reported as a broken
  // model rather than a missing one.
  const written = await declareModel(root, { name: modelName, entry });
  if (!written.ok) {
    await rm(target, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      kind: 'run',
      error: `the bundle landed but the declaration failed: ${written.error}`,
      remedy: `${written.remedy}; the model directory was rolled back so simt.json and the store agree`,
    };
  }

  return {
    ok: true,
    root,
    fromDir: from,
    name: modelName,
    targetDir: target,
    written: true,
    dryRun: false,
    alreadyPresent: false,
    bundleSha256: digest,
    declared: verified.artifacts.length,
    registry: { declared: true, path: entry.path, sha256: digest },
    gitignoreUpdated,
    validation,
    artifacts: copied,
  };
}

/** Re-exported so a command or test can resolve a declared model without importing the
 *  store module directly; the two must answer identically. */
export { resolveDeclaredModel };
