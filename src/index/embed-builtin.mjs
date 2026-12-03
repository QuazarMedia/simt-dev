// In-process embedding via a bundled ONNX model (builtin mode).
//
// Opens no socket: the model is read from disk once, held in a module-level
// singleton, and reused for every subsequent call. When the @simt-dev/embed
// adapter is not installed, every call returns null — the core tool works
// without it, the builtin embed feature is simply unavailable.

let ready = null;
let loadError = null;
let loadedModelDir = null;

async function resolveModelDir() {
  try {
    const adapter = await import('@simt-dev/embed');
    return adapter.MODEL_DIR;
  } catch {
    return null;
  }
}

async function ensureReady(modelDir) {
  if (ready && loadedModelDir === modelDir) return ready;
  if (loadError && loadedModelDir === modelDir) return null;

  loadedModelDir = modelDir;
  try {
    const { createTokenizer, createEmbedder } = await import('@simt-dev/embed');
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
  const modelDir = await resolveModelDir();
  if (!modelDir) return null;
  const r = await ensureReady(modelDir);
  if (!r) return null;
  return r.embed(clean, r.tokenizer);
}

/**
 * @param {string} model Model name (metadata).
 * @param {string[]} texts Array of texts to embed.
 * @returns {Promise<Float32Array[]>} Vectors in input order; empty strings yield zero vectors.
 */
export async function embedBuiltinBatch(model, texts) {
  const inputs = texts.map((t) => String(t ?? '').trim());
  const modelDir = await resolveModelDir();
  if (!modelDir) return inputs.map(() => new Float32Array(384));
  const r = await ensureReady(modelDir);
  if (!r) return inputs.map(() => new Float32Array(r?.hiddenDim ?? 384));
  return r.embedBatch(inputs, r.tokenizer);
}

export function resetBuiltinEmbedder() {
  ready = null;
  loadError = null;
  loadedModelDir = null;
}
