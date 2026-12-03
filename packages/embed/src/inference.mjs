// Direct ONNX inference. Loads a session, runs it with raw tensors,
// mean-pools over the attention mask, L2-normalizes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ort from 'onnxruntime-node';

export const MODEL_FILE = 'onnx/model_int8.onnx';
export const INFERENCE_BATCH_SIZE = 32;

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
    const valid = [];
    for (let i = 0; i < texts.length; i++) {
      if (texts[i]) valid.push(i);
      else results[i] = new Float32Array(hiddenDim);
    }
    if (valid.length === 0) return results;

    for (let start = 0; start < valid.length; start += INFERENCE_BATCH_SIZE) {
      const slice = valid.slice(start, start + INFERENCE_BATCH_SIZE);
      const n = slice.length;
      const tokenized = slice.map((idx) => tokenizer.tokenize(texts[idx]));

      const inputIds = new BigInt64Array(n * seqLen);
      const attentionMask = new BigInt64Array(n * seqLen);
      const tokenTypeIds = new BigInt64Array(n * seqLen);
      for (let i = 0; i < n; i++) {
        const { input_ids, attention_mask, token_type_ids } = tokenized[i];
        const off = i * seqLen;
        for (let t = 0; t < seqLen; t++) {
          inputIds[off + t] = BigInt(input_ids[t]);
          attentionMask[off + t] = BigInt(attention_mask[t]);
          tokenTypeIds[off + t] = BigInt(token_type_ids[t]);
        }
      }

      const feeds = {
        input_ids: new ort.Tensor('int64', inputIds, [n, seqLen]),
        attention_mask: new ort.Tensor('int64', attentionMask, [n, seqLen]),
        token_type_ids: new ort.Tensor('int64', tokenTypeIds, [n, seqLen]),
      };
      const out = await session.run(feeds);
      const data = out.last_hidden_state.data;

      for (let i = 0; i < n; i++) {
        const off = i * seqLen * hiddenDim;
        results[slice[i]] = poolNormalize(data.subarray(off, off + seqLen * hiddenDim), tokenized[i].attention_mask);
      }
    }
    return results;
  }

  // The native session holds the model and its arena for the process lifetime until it
  // is released; a caller that swaps models (or a test that resets) must not leak one.
  async function release() {
    if (typeof session.release === 'function') await session.release();
  }

  return { embed, embedBatch, hiddenDim, release };
}
