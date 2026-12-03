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
let loadedModelDir = null;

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
      return null;
    }
    return adapter?.MODEL_DIR ?? null;
  } catch (err) {
    loadError = err?.message ?? String(err);
    return null;
  }
}

async function ensureReady(modelDir) {
  if (ready && loadedModelDir === modelDir) return ready;
  if (loadError && loadedModelDir === modelDir) return null;

  loadedModelDir = modelDir;
  try {
    const { createTokenizer, createEmbedder } = await loadAdapter();
    const tokenizer = createTokenizer(modelDir);
    const embedder = await createEmbedder(modelDir, tokenizer.maxLength);
    ready = { tokenizer, ...embedder };
    loadError = null;
    return ready;
  } catch (err) {
    ready = null;
    loadError = err?.message ?? String(err);
    return null;
  }
}

/**
 * @param {string} model Model name (metadata).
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
 * @param {string} model Model name (metadata).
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
 * @param {string} model Model name (metadata).
 * @returns {Promise<{ok: boolean, model: string, dimensions: number|null, error: string|null}>}
 */
export async function probeBuiltinEmbed(model) {
  const vector = await embedBuiltin(model, 'ping');
  if (!vector) {
    return {
      ok: false,
      model,
      dimensions: null,
      error: loadError ?? 'the @simt-dev/embed adapter is not installed',
    };
  }
  return { ok: true, model, dimensions: vector.length, error: null };
}

export function resetBuiltinEmbedder() {
  ready = null;
  loadError = null;
  loadedModelDir = null;
}
