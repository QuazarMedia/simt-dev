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
let loadedModelDir = null;
let loading = null;
let generation = 0;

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
  resetBuiltinEmbedder();
}

async function resolveModelDir(model) {
  try {
    const adapter = await loadAdapter();
    const declared = adapter?.MODEL_NAME;
    // The index records this name and re-embeds when it changes, so loading a different
    // model than the manifest names would stamp the wrong identity on real vectors.
    if (declared && model && declared !== model) {
      loadError = `unknown builtin model "${model}"; this build bundles "${declared}"`;
      loadCause = 'unknown-model';
      return null;
    }
    return adapter?.MODEL_DIR ?? null;
  } catch (err) {
    loadError = err?.message ?? String(err);
    loadCause = 'adapter';
    return null;
  }
}

async function loadSession(modelDir, generationAtStart) {
  let next;
  try {
    const { createTokenizer, createEmbedder } = await loadAdapter();
    const tokenizer = createTokenizer(modelDir);
    const embedder = await createEmbedder(modelDir, tokenizer.maxLength);
    next = { tokenizer, ...embedder };
  } catch (err) {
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
  return ready;
}

async function ensureReady(modelDir) {
  if (ready && loadedModelDir === modelDir) return ready;
  if (loadError && loadedModelDir === modelDir) return null;
  // Two callers can race the first load (a brief and a map in one process); sharing the
  // in-flight promise keeps one native session instead of two and one leaked.
  if (loading) return loading;

  loadedModelDir = modelDir;
  const generationAtStart = generation;
  loading = loadSession(modelDir, generationAtStart)
    .finally(() => { if (generationAtStart === generation) loading = null; });
  return loading;
}

/**
 * @param {string} model Model name; it must be the one the adapter bundles, or the call
 *   is refused rather than stamped onto vectors that came from a different model.
 * @param {string} text Text to embed.
 * @returns {Promise<Float32Array|null>} Normalized vector, or null if unavailable.
 */
export async function embedBuiltin(model, text) {
  const clean = String(text ?? '').trim();
  if (!clean) return null;
  const modelDir = await resolveModelDir(model);
  if (!modelDir) return null;
  const r = await ensureReady(modelDir);
  if (!r) return null;
  return r.embed(clean, r.tokenizer);
}

/**
 * @param {string} model Model name; compared with the adapter's MODEL_NAME.
 * @param {string[]} texts Array of texts to embed.
 * @returns {Promise<Float32Array[]|null>} Vectors in input order (empty strings yield
 *   zero vectors), or null when the adapter or model is unavailable.
 */
export async function embedBuiltinBatch(model, texts) {
  const inputs = texts.map((t) => String(t ?? '').trim());
  const modelDir = await resolveModelDir(model);
  if (!modelDir) return null;
  const r = await ensureReady(modelDir);
  if (!r) return null;
  return r.embedBatch(inputs, r.tokenizer);
}

/**
 * Whether the builtin channel can answer, and why not when it cannot. Runs one
 * real inference so an adapter that loads but cannot run is not reported ready.
 *
 * @param {string} model Model name; compared with the adapter's MODEL_NAME.
 * @returns {Promise<{ok: boolean, model: string, dimensions: number|null, error: string|null, cause: string|null}>}
 */
export async function probeBuiltinEmbed(model) {
  const vector = await embedBuiltin(model, 'ping');
  if (!vector) {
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
  loadedModelDir = null;
  loading = null;
  if (typeof previous?.release !== 'function') return Promise.resolve();
  return previous.release().catch(() => {});
}
