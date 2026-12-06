// In-process embedding via a bundled ONNX model (builtin mode).
//
// Opens no socket: the model is read from disk once, held in a module-level
// singleton, and reused for every subsequent call. When the @simt-dev/embed
// adapter is not installed, every call returns null and the caller reports the
// channel unavailable. It must not substitute zero vectors: the cache cannot tell
// one from a real embedding, so they were stored as if they were answers and
// never retried.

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

export async function describeBuiltinEncoder(model) {
  let adapter;
  try {
    adapter = await loadAdapter();
  } catch (err) {
    loadError = err?.message ?? String(err);
    loadCause = 'adapter';
    return null;
  }
  let dir = adapter.MODEL_DIR;
  if (model) {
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
    return { adapter, dir, policy, key: JSON.stringify([dir, policy]) };
  } catch (err) {
    loadError = err?.message ?? String(err);
    loadCause = 'load-failed';
    return null;
  }
}

async function loadSession({ adapter, dir, key, policy }, generationAtStart) {
  let next;
  try {
    const tokenizer = adapter.createTokenizer(dir);
    const embedder = await adapter.createEmbedder(dir, tokenizer.maxLength);
    next = { tokenizer, ...embedder, inFlight: new Set() };
    if (tokenizer.maxLength !== policy.sequenceLength
        || (embedder.hiddenDim != null && embedder.hiddenDim !== policy.dimensions)
        || JSON.stringify([dir, await adapter.describeModel(dir)]) !== key) {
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
export async function embedBuiltin(model, text, descriptor = undefined) {
  const clean = String(text ?? '').trim();
  if (!clean) return null;
  return runWithBuiltin(descriptor ?? await describeBuiltinEncoder(model), (r) => r.embed(clean, r.tokenizer));
}

/**
 * @param {string} model Model name; resolved through the adapter's model registry.
 * @param {string[]} texts Array of texts to embed.
 * @returns {Promise<Float32Array[]|null>} Vectors in input order (empty strings yield
 *   zero vectors), or null when the adapter or model is unavailable.
 */
export async function embedBuiltinBatch(model, texts, descriptor = undefined) {
  const inputs = texts.map((t) => String(t ?? '').trim());
  return runWithBuiltin(descriptor ?? await describeBuiltinEncoder(model), (r) => r.embedBatch(inputs, r.tokenizer));
}

/**
 * Whether the builtin channel can answer, and why not when it cannot. Runs one
 * real inference so an adapter that loads but cannot run is not reported ready.
 *
 * @param {string} model Model name; resolved through the adapter's model registry.
 * @returns {Promise<{ok: boolean, model: string, dimensions: number|null, error: string|null, cause: string|null}>}
 */
export async function probeBuiltinEmbed(model) {
  const vector = await embedBuiltin(model, 'ping');
  if (!vector?.some((value) => value !== 0) || !vector.every(Number.isFinite)) {
    return {
      ok: false,
      model,
      dimensions: null,
      error: loadError ?? 'the @simt-dev/embed adapter is not installed',
      cause: loadCause,
    };
  }
  return { ok: true, model, dimensions: vector.length, error: null, cause: null };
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
