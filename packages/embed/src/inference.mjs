// Direct ONNX inference. Loads a session, runs it with raw tensors,
// mean-pools over the attention mask, L2-normalizes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ort from 'onnxruntime-node';

export const MODEL_FILE = 'onnx/model_int8.onnx';
// Names how inputs reach the session. Any change to padding or batching changes vectors,
// so it is part of the encoder identity and must be bumped with it.
export const INPUT_POLICY = 'single-exact-v1';

/**
 * @param {string} modelDir Path to a directory containing onnx/model_int8.onnx and config.json.
 * @param {number} seqLen Sequence length (from the tokenizer's maxLength).
 * @returns {Promise<{embed(text, tokenizer): Float32Array, embedBatch(texts, tokenizer): Float32Array[], hiddenDim: number}>}
 */
export async function createEmbedder(modelDir, seqLen) {
  const modelPath = join(modelDir, MODEL_FILE);
  const session = await ort.InferenceSession.create(modelPath);
  const config = JSON.parse(readFileSync(join(modelDir, 'config.json'), 'utf8'));
  const hiddenDim = config.hidden_size;

  function poolNormalize(logits, length) {
    const sum = new Float32Array(hiddenDim);
    for (let t = 0; t < length; t++) {
      const off = t * hiddenDim;
      for (let d = 0; d < hiddenDim; d++) sum[d] += logits[off + d];
    }
    const inv = 1 / length;
    for (let d = 0; d < hiddenDim; d++) sum[d] *= inv;
    let norm = 0;
    for (let d = 0; d < hiddenDim; d++) norm += sum[d] * sum[d];
    norm = Math.sqrt(norm);
    if (norm > 0) for (let d = 0; d < hiddenDim; d++) sum[d] /= norm;
    return sum;
  }

  // The tokenizer pads to seqLen; the real tokens are the attention-mask prefix.
  async function run(text, tokenizer) {
    const { input_ids, attention_mask, token_type_ids } = tokenizer.tokenize(text);
    let length = 0;
    while (length < seqLen && attention_mask[length]) length++;
    const toBig64 = (arr) => BigInt64Array.from(arr.subarray(0, length), (v) => BigInt(v));
    const feeds = {
      input_ids: new ort.Tensor('int64', toBig64(input_ids), [1, length]),
      attention_mask: new ort.Tensor('int64', toBig64(attention_mask), [1, length]),
      token_type_ids: new ort.Tensor('int64', toBig64(token_type_ids), [1, length]),
    };
    const out = await session.run(feeds);
    return poolNormalize(out.last_hidden_state.data, length);
  }

  async function embed(text, tokenizer) {
    if (!text) return new Float32Array(hiddenDim);
    return run(text, tokenizer);
  }

  // One session run per input: the INT8 model's DynamicQuantizeLinear nodes take one
  // scale over the whole tensor, so padding or batch neighbours would change a vector.
  async function embedBatch(texts, tokenizer) {
    const results = [];
    for (const text of texts) results.push(await embed(text, tokenizer));
    return results;
  }

  // The native session holds the model and its arena for the process lifetime until it
  // is released; a caller that swaps models (or a test that resets) must not leak one.
  async function release() {
    if (typeof session.release === 'function') await session.release();
  }

  return { embed, embedBatch, hiddenDim, release };
}
