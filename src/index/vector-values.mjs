export function hasVectorSignal(vec, dimensions = vec?.length) {
  if ((!Array.isArray(vec) && !(vec instanceof Float32Array))
      || !Number.isInteger(dimensions) || dimensions <= 0 || vec.length !== dimensions) return false;
  let nonzero = false;
  for (const value of vec) {
    if (typeof value !== 'number' || !Number.isFinite(Math.fround(value))) return false;
    if (Math.fround(value) !== 0) nonzero = true;
  }
  return nonzero;
}

export function decodeVectorBlob(blob) {
  if (blob instanceof Float32Array) return blob;
  if (Array.isArray(blob)) {
    return hasVectorSignal(blob) ? Float32Array.from(blob) : new Float32Array(0);
  }
  const bytes = blob instanceof Uint8Array ? blob
    : typeof blob === 'string' ? Buffer.from(blob, 'base64') : null;
  if (!bytes?.byteLength || bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) return new Float32Array(0);
  return new Float32Array(Uint8Array.from(bytes).buffer);
}

export function encodeVectorBlob(vec) {
  if (!hasVectorSignal(vec)) return Buffer.alloc(0);
  const floats = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** The Euclidean norm of a vector, or 0 when any component is not finite or all are zero. */
export function vectorNorm(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  return Number.isFinite(norm) ? norm : 0;
}

/**
 * Stored rows laid out as one contiguous Float32Array, with each row's norm computed once.
 * The norm stays a separate Float64Array rather than being folded into the data, because
 * dividing the dot product by the two norms reproduces the exact scores of
 * `cosineSimilarity`, which a float32 pre-normalised copy would round differently.
 */
const matrices = new WeakMap();

export function registerEmbeddingMatrix(rows, matrix) {
  const byDims = matrices.get(rows) ?? new Map();
  byDims.set(matrix.dims, matrix);
  matrices.set(rows, byDims);
  return matrix;
}

/** The matrix of the rows holding a usable vector of `dims` components, built once per rows array. */
export function embeddingMatrix(rows, dims) {
  const cached = matrices.get(rows)?.get(dims);
  if (cached) return cached;
  const usable = [];
  const norms = [];
  for (const row of rows) {
    if (!row?.path) continue;
    const vec = decodeVectorBlob(row.vec);
    if (vec.length !== dims || (row.dims != null && row.dims !== vec.length)) continue;
    const norm = vectorNorm(vec);
    if (norm > 0) {
      usable.push({ path: row.path, vec });
      norms.push(norm);
    }
  }
  const data = new Float32Array(usable.length * dims);
  usable.forEach(({ vec }, i) => data.set(vec, i * dims));
  return registerEmbeddingMatrix(rows, {
    dims, data, norms: Float64Array.from(norms), paths: usable.map(({ path }) => path),
  });
}
