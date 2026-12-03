// In-process embedding via a bundled ONNX model (builtin mode).
//
// This module is the only part of the index that loads a model file. It opens
// no socket: the model is read from disk once, held in a module-level singleton,
// and reused for every subsequent call. When the @simt-dev/embed adapter is not
// installed, every call returns null — the core tool works without it, the
// builtin embed feature is simply unavailable.
//
// The model directory (shipped by @simt-dev/embed) must contain:
//   config.json
//   tokenizer.json
//   tokenizer_config.json
//   onnx/model_int8.onnx   (pre-quantized INT8, ~23 MB)

let extractor = null;
let extractorError = null;
let loadedModelDir = null;

/**
 * Resolve the model directory by importing the @simt-dev/embed adapter package.
 * Returns the absolute path, or null if the adapter is not installed.
 */
async function resolveModelDir() {
  try {
    const adapter = await import('@simt-dev/embed');
    return adapter.MODEL_DIR;
  } catch {
    return null;
  }
}

/**
 * Load the ONNX model and tokenizer. Called once; subsequent calls return the
 * cached extractor. The dynamic import of `@huggingface/transformers` means the
 * package is only loaded when builtin mode is actually used.
 *
 * @param {string} modelDir Absolute path to the model directory.
 * @returns {Promise<{ok: boolean, extractor?: Function, error?: string}>}
 */
async function ensureExtractor(modelDir) {
  if (extractor && loadedModelDir === modelDir) return { ok: true, extractor };
  if (extractorError && loadedModelDir === modelDir) return { ok: false, error: extractorError };

  loadedModelDir = modelDir;
  try {
    const { pipeline } = await import('@huggingface/transformers');
    extractor = await pipeline('feature-extraction', modelDir, { dtype: 'int8' });
    extractorError = null;
    return { ok: true, extractor };
  } catch (err) {
    extractor = null;
    extractorError = err?.message ?? String(err);
    return { ok: false, error: extractorError };
  }
}

/**
 * Embed a single text string into a normalized Float32Array (384 dimensions for
 * MiniLM-L6). Returns `null` when the adapter is not installed or the text is empty.
 *
 * @param {string} model Model name (for metadata; path resolved from @simt-dev/embed).
 * @param {string} text The text to embed.
 * @returns {Promise<Float32Array|null>}
 */
export async function embedBuiltin(model, text) {
  const clean = String(text ?? '').trim();
  if (!clean) return null;
  const modelDir = await resolveModelDir();
  if (!modelDir) return null;
  const loaded = await ensureExtractor(modelDir);
  if (!loaded.ok) return null;
  const result = await loaded.extractor(clean.slice(0, 512), { pooling: 'mean', normalize: true });
  return Float32Array.from(result.data);
}

/**
 * Embed a batch of text strings. Processes in chunks to limit memory.
 *
 * @param {string} model Model name (for metadata; path resolved from @simt-dev/embed).
 * @param {string[]} texts Array of text strings to embed.
 * @returns {Promise<Float32Array[]>} Array of vectors, same order as input. Empty
 *   strings produce a zero vector.
 */
export async function embedBuiltinBatch(model, texts) {
  const clean = (t) => String(t ?? '').trim();
  const inputs = texts.map(clean);
  const modelDir = await resolveModelDir();
  if (!modelDir) return inputs.map(() => new Float32Array(384));
  const loaded = await ensureExtractor(modelDir);
  if (!loaded.ok) return inputs.map(() => new Float32Array(384));

  const results = new Array(inputs.length);
  const CHUNK = 16;
  for (let i = 0; i < inputs.length; i += CHUNK) {
    const batch = inputs.slice(i, i + CHUNK);
    const nonEmpty = batch.map((t, j) => ({ text: t, idx: i + j })).filter(({ text }) => text.length > 0);
    if (nonEmpty.length === 0) {
      for (let j = i; j < i + batch.length; j++) results[j] = new Float32Array(384);
      continue;
    }
    const res = await loaded.extractor(
      nonEmpty.map(({ text }) => text.slice(0, 512)),
      { pooling: 'mean', normalize: true },
    );
    // Batch input returns { ort_tensor: Tensor } with a flat data array (n×384).
    // Single input returns { data: Float32Array } (384).
    const DIMS = 384;
    if (res.ort_tensor) {
      const flat = res.ort_tensor.data; // Float32Array, length = n * DIMS
      for (let k = 0; k < nonEmpty.length; k++) {
        results[nonEmpty[k].idx] = Float32Array.from(flat.slice(k * DIMS, (k + 1) * DIMS));
      }
    } else {
      const items = Array.isArray(res) ? res : [res];
      for (let k = 0; k < nonEmpty.length; k++) {
        results[nonEmpty[k].idx] = Float32Array.from(items[k]?.data ?? new Float32Array(DIMS));
      }
    }
    // Fill empty-string slots with zero vectors.
    for (let j = i; j < i + batch.length; j++) {
      if (!results[j]) results[j] = new Float32Array(384);
    }
  }
  return results;
}

/**
 * Reset the cached extractor (for testing, or when the model file changes).
 */
export function resetBuiltinEmbedder() {
  extractor = null;
  extractorError = null;
  loadedModelDir = null;
}
