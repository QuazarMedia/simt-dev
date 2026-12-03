// Direct ONNX inference. Loads a session, runs it with raw tensors,
// mean-pools over the attention mask, L2-normalizes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ort from 'onnxruntime-node';

/**
 * @param {string} modelDir Path to a directory containing onnx/model_int8.onnx and config.json.
 * @param {number} seqLen Sequence length (from the tokenizer's maxLength).
 * @returns {Promise<{embed(text, tokenizer): Float32Array, embedBatch(texts, tokenizer): Float32Array[], hiddenDim: number}>}
 */
export async function createEmbedder(modelDir, seqLen) {
  const modelPath = join(modelDir, 'onnx', 'model_int8.onnx');
  const session = await ort.InferenceSession.create(modelPath);
  const config = JSON.parse(readFileSync(join(modelDir, 'config.json'), 'utf8'));
  const hiddenDim = config.hidden_size;

  function poolNormalize(logits, mask) {
    const sum = new Float32Array(hiddenDim);
    let count = 0;
    for (let t = 0; t < seqLen; t++) {
      if (!mask[t]) continue;
      count++;
      const off = t * hiddenDim;
      for (let d = 0; d < hiddenDim; d++) sum[d] += logits[off + d];
    }
    if (!count) return new Float32Array(hiddenDim);
    const inv = 1 / count;
    for (let d = 0; d < hiddenDim; d++) sum[d] *= inv;
    let norm = 0;
    for (let d = 0; d < hiddenDim; d++) norm += sum[d] * sum[d];
    norm = Math.sqrt(norm);
    if (norm > 0) for (let d = 0; d < hiddenDim; d++) sum[d] /= norm;
    return sum;
  }

  async function run(text, tokenizer) {
    const { input_ids, attention_mask, token_type_ids } = tokenizer.tokenize(text);
    const toBig64 = (arr) => BigInt64Array.from(arr, (v) => BigInt(v));
    const feeds = {
      input_ids: new ort.Tensor('int64', toBig64(input_ids), [1, seqLen]),
      attention_mask: new ort.Tensor('int64', toBig64(attention_mask), [1, seqLen]),
      token_type_ids: new ort.Tensor('int64', toBig64(token_type_ids), [1, seqLen]),
    };
    const out = await session.run(feeds);
    return poolNormalize(out.last_hidden_state.data, attention_mask);
  }

  async function embed(text, tokenizer) {
    if (!text) return new Float32Array(hiddenDim);
    return run(text, tokenizer);
  }

  async function embedBatch(texts, tokenizer) {
    const results = new Array(texts.length);
    for (let i = 0; i < texts.length; i++) {
      results[i] = texts[i] ? await run(texts[i], tokenizer) : new Float32Array(hiddenDim);
    }
    return results;
  }

  return { embed, embedBatch, hiddenDim };
}
