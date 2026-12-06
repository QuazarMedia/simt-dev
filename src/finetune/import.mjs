// `simt finetune import` — land a trained bundle as a selectable builtin model.
//
// Import is the gate between ".simt/local holds a bundle the trainer declared" and
// "this build serves the model by name". It proves the bundle twice before anything
// is written: once against the trainer's declaration (every artefact's bytes match
// the hash it was trained with — the same contract `train` enforces), and once
// through the runtime itself (the tokenizer and the INT8 session load from the
// bundle and answer a real query). Only then does it copy the inference contract's
// artefacts to the dir the adapter's registry names for that model, and re-hash
// what it copied.
//
// A model directory, once landed, is not overwritten: a different bundle under the
// same name is refused, because a name that means two bundles means nothing. The
// bundle's extra files (the fp32 export, the trainer's declaration) stay where the
// trainer wrote them — the model directory carries the inference contract and
// nothing else, the shape every bundled model shares.

import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { CLI } from '../name.mjs';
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
 * Validate a trained bundle and land it as the registry-declared model.
 *
 * @param {{root: string, fromDir?: string, name?: string, apply?: boolean, adapterLoader?: () => Promise<object>}} options
 *   `fromDir` defaults to where `finetune train` writes; `adapterLoader` is the seam
 *   the tests use to exercise the registry without touching node_modules.
 * @returns {Promise<object>} `{ok: true, ...}` on success, or
 *   `{ok: false, kind: 'usage'|'run', error, remedy}` - `usage` for a name, registry
 *   or target the reader must fix, `run` for a bundle that did not deliver.
 */
export async function importFinetuneBundle({ root, fromDir, name, apply = false, adapterLoader }) {
  const from = resolve(String(fromDir ?? join(root, DEFAULT_MODEL_OUT_DIR)));
  const modelName = String(name ?? '');

  // The registry is the build's answer to "what does this bundle": import lands a
  // bundle only at the dir a declared name already names, so a name that is not
  // declared is refused before anything is written.
  let adapter;
  try {
    adapter = await (adapterLoader ?? loadDefaultAdapter)();
  } catch (err) {
    return {
      ok: false,
      kind: 'usage',
      error: `cannot load the @simt-dev/embed adapter: ${err?.message ?? String(err)}`,
      remedy: 'install @simt-dev/embed beside simt-dev - it is what declares the bundled models',
    };
  }
  if (!modelName) {
    return {
      ok: false,
      kind: 'usage',
      error: 'no model name given',
      remedy: `pass: ${CLI} finetune import --name <model> - the name the bundle lands as`,
    };
  }
  const registry = adapter.MODELS ?? null;
  if (!registry) {
    return {
      ok: false,
      kind: 'usage',
      error: 'the installed @simt-dev/embed declares no model registry',
      remedy: "import needs an adapter whose MODELS registry names the model; the adapter this checkout ships declares one",
    };
  }
  const entry = registry[modelName];
  if (!entry) {
    const bundled = Object.keys(registry).map((bundledName) => `"${bundledName}"`).join(', ');
    return {
      ok: false,
      kind: 'usage',
      error: `unknown model name "${modelName}"; this build bundles ${bundled}`,
      remedy: "declare the model in the adapter's MODELS registry first, or import under a bundled name",
    };
  }
  const target = entry.dir;

  const verified = await verifyDeclaredArtifacts(from);
  if (!verified.ok) {
    return { ok: false, kind: 'run', error: verified.error, remedy: verified.remedy };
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

  const copySet = verified.artifacts.filter((art) => REQUIRED_ARTEFACTS.includes(art.path));

  // An existing target is compared, not overwritten: identical bytes mean the bundle
  // is already landed (a no-op), different bytes mean the name is taken.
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
      return {
        ok: true,
        root,
        fromDir: from,
        name: modelName,
        targetDir: target,
        written: false,
        dryRun: false,
        alreadyPresent: true,
        declared: verified.artifacts.length,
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
      declared: verified.artifacts.length,
      validation,
      artifacts: copySet,
    };
  }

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

  return {
    ok: true,
    root,
    fromDir: from,
    name: modelName,
    targetDir: target,
    written: true,
    dryRun: false,
    alreadyPresent: false,
    declared: verified.artifacts.length,
    validation,
    artifacts: copied,
  };
}
