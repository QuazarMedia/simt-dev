// The vector path: embeddings, one cosine score, one way to ask for a query vector.
//
// This module exists for one reason: it is the only part of the map that can open a
// socket. Everything here is called only when a caller passes
// `embed: true` - a `map`, `brief` or `slice` without the flag opens no socket, reads no
// stored vector and sends no embedding request, and the graph read never carries a
// vector. The acceptance bar lives beside the measurement in `map.mjs`
// (`EMBED_RECALL_GAIN_BAR`), because that is where recall@10 is computed; this module
// only supplies the vectors that measurement scores.

import { readLocalConfig } from '../local/config.mjs';
import { localEmbed } from '../local/client.mjs';
import { embedBuiltin } from './embed-builtin.mjs';
import { describeEncoder, embeddingIdentity, embeddingQuery } from './encoder.mjs';
import { decodeVectorBlob, hasVectorSignal } from './vector-values.mjs';
import { cmp } from '../util/sort.mjs';

/**
 * Brute-force cosine similarity between two numeric / Float32Array vectors.
 */
export function cosineSimilarity(a, b) {
  if ((!Array.isArray(a) && !(a instanceof Float32Array))
      || (!Array.isArray(b) && !(b instanceof Float32Array))
      || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (typeof a[i] !== 'number' || typeof b[i] !== 'number') return 0;
    const va = Math.fround(a[i]);
    const vb = Math.fround(b[i]);
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function compatibleQueryVector(embeddings, query) {
  const vec = decodeVectorBlob(query?.vec ?? query);
  if (!Array.isArray(embeddings) || !embeddings.length || !hasVectorSignal(vec)) return null;
  const identity = query?.encoder ?? null;
  return embeddings.every((row) => (row?.encoder ?? null) === identity
    && (identity === null || row.dims === vec.length)) ? vec : null;
}

/** Rank positive cosine similarities within one encoder generation. */
export function rankByCosine(embeddings, queryVector) {
  const qVec = compatibleQueryVector(embeddings, queryVector);
  if (!qVec) return [];
  const scored = [];
  for (const row of embeddings) {
    if (!row?.path) continue;
    const vec = decodeVectorBlob(row.vec);
    if (row.dims != null && row.dims !== vec.length) continue;
    const sim = cosineSimilarity(vec, qVec);
    if (sim > 0) scored.push({ path: row.path, score: sim });
  }
  return scored.sort((a, b) => (a.score !== b.score ? (a.score < b.score ? 1 : -1) : cmp(a.path, b.path)));
}

/** Embed a task with the configured encoder, returning its vector and identity. */
export async function embedTaskQuery(root, task, { embed = false, allowRemote = false, fetchImpl = undefined } = {}) {
  if (!embed || !String(task ?? '').trim()) return null;
  const { embed: endpoint } = await readLocalConfig(root, { allowRemote });
  const encoder = await describeEncoder(endpoint, { root });
  if (!encoder) return null;

  const input = embeddingQuery(task);
  let vector;
  let responseModel = encoder.model;
  if (encoder.mode === 'builtin') {
    try {
      vector = await embedBuiltin(encoder.model, input, encoder.session);
    } catch {
      return null;
    }
  } else {
    const result = await localEmbed(endpoint, { input, allowRemote, fetchImpl });
    if (!result.ok || result.embeddings.length !== 1) return null;
    [vector] = result.embeddings;
    responseModel = result.model;
  }

  if (!hasVectorSignal(vector, encoder.dimensions ?? vector?.length)) return null;
  return { vec: decodeVectorBlob(vector), encoder: embeddingIdentity(encoder, vector.length, responseModel) };
}
