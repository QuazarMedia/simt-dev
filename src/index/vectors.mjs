// The vector path: embeddings, one cosine score, one way to ask for a query vector.
//
// This module exists for one reason: it is the only part of the map that can open a
// socket. Everything here is called only when a caller passes
// `embed: true` - a `map`, `brief` or `slice` without the flag opens no socket, reads no
// stored vector and sends no embedding request, and the graph read never carries a
// vector. The acceptance bar lives beside the measurement in `recall.mjs`; this module
// only supplies the vectors that measurement scores.

import { readLocalConfig } from '../local/config.mjs';
import { localEmbed } from '../local/client.mjs';
import { embedBuiltin } from './embed-builtin.mjs';
import { describeEncoder, embeddingIdentity, embeddingQuery } from './encoder.mjs';
import { decodeVectorBlob, embeddingMatrix, hasVectorSignal, vectorNorm } from './vector-values.mjs';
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

// Orders the better candidate first: higher score, then the lexically smaller path.
const better = (a, b) => (a.score !== b.score ? a.score > b.score : cmp(a.path, b.path) < 0);

function siftDown(heap, at) {
  for (let i = at; ;) {
    let worst = i;
    for (const child of [2 * i + 1, 2 * i + 2]) {
      if (child < heap.length && better(heap[worst], heap[child])) worst = child;
    }
    if (worst === i) return;
    [heap[i], heap[worst]] = [heap[worst], heap[i]];
    i = worst;
  }
}

/**
 * Rank positive cosine similarities within one encoder generation, best first, ties by path.
 * `accept` filters candidates and `limit` keeps only the best that pass, so the result equals
 * ranking everything, filtering, then slicing - without sorting rows that are never returned.
 * A matrix keyed by something other than a path names each result by its own field.
 * The array carries a non-enumerable `stats` of every scanned cosine, not just the accepted
 * ones: `{ scanned, mean, sigma }`, with `sigma` the population standard deviation.
 */
export function rankByCosine(embeddings, queryVector, { limit = Infinity, accept = null } = {}) {
  const qVec = compatibleQueryVector(embeddings, queryVector);
  if (!qVec) return [];
  const { dims, data, norms, paths, field = 'path' } = embeddingMatrix(embeddings, qVec.length);
  const qNorm = vectorNorm(qVec);
  const heap = [];
  let sum = 0;
  let sumSquares = 0;
  for (let row = 0, offset = 0; row < paths.length; row += 1, offset += dims) {
    let dot = 0;
    for (let i = 0; i < dims; i += 1) dot += data[offset + i] * qVec[i];
    const denom = norms[row] * qNorm;
    const score = denom > 0 ? dot / denom : 0;
    sum += score;
    sumSquares += score * score;
    if (!(score > 0)) continue;
    if (heap.length >= limit && (score < heap[0].score
        || (score === heap[0].score && cmp(paths[row], heap[0].path) >= 0))) continue;
    if (accept && !accept(paths[row])) continue;
    heap.push({ path: paths[row], score });
    if (limit === Infinity) continue;
    if (heap.length > limit) {
      heap[0] = heap.pop();
      siftDown(heap, 0);
    } else {
      for (let i = heap.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;
        if (!better(heap[parent], heap[i])) break;
        [heap[parent], heap[i]] = [heap[i], heap[parent]];
        i = parent;
      }
    }
  }
  heap.sort((a, b) => (better(a, b) ? -1 : 1));
  const ranked = field === 'path' ? heap : heap.map(({ path, score }) => ({ [field]: path, score }));
  const mean = paths.length ? sum / paths.length : 0;
  Object.defineProperty(ranked, 'stats', {
    value: { scanned: paths.length, mean, sigma: Math.sqrt(Math.max(0, (paths.length ? sumSquares / paths.length : 0) - mean * mean)) },
  });
  return ranked;
}

/** Embed a task with the configured encoder, returning its vector and identity. */
export async function embedTaskQuery(root, task, { embed = false, allowRemote = false, fetchImpl = undefined, timeoutMs } = {}) {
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
    // Aborting at the caller's limit closes the socket, so the process can exit on time.
    const bounded = timeoutMs ? { ...endpoint, timeoutMs: Math.min(endpoint.timeoutMs, timeoutMs) } : endpoint;
    const result = await localEmbed(bounded, { input, allowRemote, fetchImpl });
    if (!result.ok || result.embeddings.length !== 1) return null;
    [vector] = result.embeddings;
    responseModel = result.model;
  }

  if (!hasVectorSignal(vector, encoder.dimensions ?? vector?.length)) return null;
  return { vec: decodeVectorBlob(vector), encoder: embeddingIdentity(encoder, vector.length, responseModel) };
}
