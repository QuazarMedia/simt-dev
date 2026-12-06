// In-process embedding via a bundled ONNX model (builtin mode).
//
// Opens no socket: the model is read from disk once, held in a module-level
// singleton, and reused for every subsequent call. When the @simt-dev/embed
// adapter is not installed, every call returns null and the caller reports the
// channel unavailable. It must not substitute zero vectors: the cache cannot tell
// one from a real embedding, so they were stored as if they were answers and
// never retried.

import { resolveDeclaredModel } from '../finetune/store.mjs';

let ready = null;
let loadError = null;
// Why the load failed, so a caller can choose the remedy the cause needs instead of
// telling a manifest with a model-name typo to install an adapter it already has.
let loadCause = null;
let loadedKey = null;
let loading = null;
let generation = 0;
let exitHookRegistered = false;

function registerExitRelease() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  // Release the native ONNX session while the event loop is still alive; leaving it open
  // until process exit races with C++ static destructors on macOS (libc++abi EINVAL).
  process.on('beforeExit', () => {
    if (ready) void resetBuiltinEmbedder();
  });
}

async function defaultAdapter() {
  return import('@simt-dev/embed');
}

let loadAdapter = defaultAdapter;

/**
 * The seam the tests use to exercise "adapter absent" without touching
 * node_modules. Passing null restores the real dynamic import.
 */
export function setBuiltinAdapterLoader(loader) {
  loadAdapter = typeof loader === 'function' ? loader : defaultAdapter;
  return resetBuiltinEmbedder();
}

export async function describeBuiltinEncoder(model, { root } = {}) {
  let adapter;
  try {
    adapter = await loadAdapter();
  } catch (err) {
    loadError = err?.message ?? String(err);
    loadCause = 'adapter';
    return null;
  }
  let dir = adapter.MODEL_DIR;
  // The repository's declaration answers first (ADR-298): an imported model is served
  // from the consuming repository's store, and a declared name whose bytes are gone is
  // reported absent by name rather than resolved to a bundled model that happens to
  // share nothing but the spelling.
  let source = 'bundled';
  let sha256 = null;
  let declaredPath = null;
  if (model && root) {
    const resolved = await resolveDeclaredModel(root, model);
    if (resolved.kind === 'absent') {
      loadError = resolved.error;
      loadCause = 'absent-model';
      return null;
    }
    if (resolved.kind === 'local') {
      dir = resolved.dir;
      source = 'local';
      sha256 = resolved.sha256 ?? null;
      declaredPath = resolved.entry.path;
    }
  }
  if (model && source === 'bundled') {
    // The registry is the build's answer to "what does this bundle": a name it does
    // not carry is refused by name, never answered with the default model's vectors.
    // An adapter without a registry keeps the single-model comparison.
    const registry = adapter.MODELS ?? null;
    if (registry) {
      const entry = registry[model];
      if (!entry) {
        const bundled = Object.keys(registry).map((name) => `"${name}"`).join(', ');
        loadError = `unknown builtin model "${model}"; this build bundles ${bundled}`;
        loadCause = 'unknown-model';
        return null;
      }
      dir = entry.dir;
    } else if (adapter.MODEL_NAME && adapter.MODEL_NAME !== model) {
      loadError = `unknown builtin model "${model}"; this build bundles "${adapter.MODEL_NAME}"`;
      loadCause = 'unknown-model';
      return null;
    }
  }
  try {
    const policy = await adapter.describeModel(dir);
    return {
      adapter,
      dir,
      policy,
      source,
      sha256,
      declaredPath,
      // The digest is part of the key: a declared model re-imported with different bytes
      // is a different encoder generation, and its vectors must not be reused (ADR-295).
      key: JSON.stringify([dir, policy, sha256]),
    };
  } catch (err) {
    loadError = err?.message ?? String(err);
    loadCause = 'load-failed';
    return null;
  }
}

async function loadSession({ adapter, dir, key, policy, sha256 }, generationAtStart) {
  let next;
  try {
    const tokenizer = adapter.createTokenizer(dir);
    const embedder = await adapter.createEmbedder(dir, tokenizer.maxLength);
    next = { tokenizer, ...embedder, inFlight: new Set() };
    if (tokenizer.maxLength !== policy.sequenceLength
        || (embedder.hiddenDim != null && embedder.hiddenDim !== policy.dimensions)
        || JSON.stringify([dir, await adapter.describeModel(dir), sha256]) !== key) {
      throw new Error('the builtin encoder changed while its inference session loaded');
    }
  } catch (err) {
    if (typeof next?.release === 'function') await next.release().catch(() => {});
    if (generationAtStart === generation) {
      ready = null;
      loadError = err?.message ?? String(err);
      loadCause = 'load-failed';
    }
    return null;
  }
  // A reset while the load ran must win: publish nothing, and do not leave the native
  // session behind for a cache entry nobody owns.
  if (generationAtStart !== generation) {
    if (typeof next.release === 'function') await next.release().catch(() => {});
    return null;
  }
  ready = next;
  loadError = null;
  loadCause = null;
  registerExitRelease();
  return ready;
}

async function ensureReady(descriptor) {
  if (ready && loadedKey === descriptor.key) return ready;
  // Two callers can race the first load (a brief and a map in one process); sharing the
  // in-flight promise keeps one native session instead of two and one leaked.
  if (loading) {
    if (loadedKey === descriptor.key) return loading;
    await loading;
    return ensureReady(descriptor);
  }
  if (ready) {
    await resetBuiltinEmbedder();
    return ensureReady(descriptor);
  }
  loadedKey = descriptor.key;
  const generationAtStart = generation;
  loading = loadSession(descriptor, generationAtStart)
    .finally(() => { if (generationAtStart === generation) loading = null; });
  return loading;
}

async function runWithBuiltin(descriptor, run) {
  if (!descriptor) return null;
  const current = await ensureReady(descriptor);
  if (!current || current !== ready) return null;
  const operation = run(current);
  current.inFlight.add(operation);
  try {
    return await operation;
  } finally {
    current.inFlight.delete(operation);
  }
}

/**
 * @param {string} model Model name; resolved through the adapter's model registry, and
 *   refused by name when the registry does not carry it, rather than stamped onto
 *   vectors that came from a different model.
 * @param {string} text Text to embed.
 * @returns {Promise<Float32Array|null>} Normalized vector, or null if unavailable.
 */
export async function embedBuiltin(model, text, descriptor = undefined, { root } = {}) {
  const clean = String(text ?? '').trim();
  if (!clean) return null;
  return runWithBuiltin(descriptor ?? await describeBuiltinEncoder(model, { root }), (r) => r.embed(clean, r.tokenizer));
}

/**
 * @param {string} model Model name; resolved through the adapter's model registry.
 * @param {string[]} texts Array of texts to embed.
 * @returns {Promise<Float32Array[]|null>} Vectors in input order (empty strings yield
 *   zero vectors), or null when the adapter or model is unavailable.
 */
export async function embedBuiltinBatch(model, texts, descriptor = undefined, { root } = {}) {
  const inputs = texts.map((t) => String(t ?? '').trim());
  return runWithBuiltin(descriptor ?? await describeBuiltinEncoder(model, { root }), (r) => r.embedBatch(inputs, r.tokenizer));
}

/**
 * Whether the builtin channel can answer, and why not when it cannot. Runs one
 * real inference so an adapter that loads but cannot run is not reported ready.
 *
 * @param {string} model Model name; resolved through the adapter's model registry.
 * @returns {Promise<{ok: boolean, model: string, dimensions: number|null, error: string|null, cause: string|null}>}
 */
export async function probeBuiltinEmbed(model, { root } = {}) {
  const descriptor = await describeBuiltinEncoder(model, { root });
  // A descriptor that never resolved already says why (absent declaration, unknown
  // name, adapter missing). Re-describing without the repository would answer a
  // different question and overwrite the cause with the bundled registry's refusal.
  if (!descriptor) {
    return {
      ok: false,
      model,
      dimensions: null,
      error: loadError ?? 'the @simt-dev/embed adapter is not installed',
      cause: loadCause,
      source: null,
      sha256: null,
      store: null,
    };
  }
  const vector = await embedBuiltin(model, 'ping', descriptor);
  if (!vector?.some((value) => value !== 0) || !vector.every(Number.isFinite)) {
    return {
      ok: false,
      model,
      dimensions: null,
      error: loadError ?? 'the @simt-dev/embed adapter is not installed',
      cause: loadCause,
      source: descriptor?.source ?? null,
      sha256: descriptor?.sha256 ?? null,
      store: descriptor?.declaredPath ?? null,
    };
  }
  return {
    ok: true,
    model,
    dimensions: vector.length,
    error: null,
    cause: null,
    source: descriptor?.source ?? null,
    sha256: descriptor?.sha256 ?? null,
    store: descriptor?.declaredPath ?? null,
  };
}

/** Why the last load failed and what kind of failure it was, for the index and doctor. */
export function builtinEmbedFailure() {
  return { error: loadError, cause: loadCause };
}

/**
 * Drop the cached session. Answers the release promise so a caller that wants the native
 * memory back before continuing can await it; an ignored promise still releases.
 */
export function resetBuiltinEmbedder() {
  const previous = ready;
  generation += 1;
  ready = null;
  loadError = null;
  loadCause = null;
  loadedKey = null;
  loading = null;
  if (typeof previous?.release !== 'function') return Promise.resolve();
  return Promise.allSettled([...previous.inFlight]).then(() => previous.release()).catch(() => {});
}
