import { localEmbed } from '../local/client.mjs';
import { readLocalConfig } from '../local/config.mjs';
import { builtinEmbedFailure, embedBuiltinBatch } from './embed-builtin.mjs';
import { describeEncoder, EMBED_BATCH_SIZE, embeddingIdentity, embeddingInput } from './encoder.mjs';
import { readFts, withReadError } from './graph-read.mjs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeVectorBlob, indexFileFor, readSqliteRows, SQLITE_FILE } from './persist.mjs';
import { SQLITE_FILE_LEGACY } from './sqlite-read.mjs';
import { sameEncoder, validEmbeddingIdentity } from './vector-store.mjs';
import { registerEmbeddingMatrix, vectorNorm } from './vector-values.mjs';

export async function buildEmbeddings(root, listed, changedFts, { force, changedPaths, embed, refresh = null, allowRemote, fetchImpl }) {
  if (!embed) return { state: 'off', rows: [], basis: null };
  const { embed: endpoint } = await readLocalConfig(root, { allowRemote });
  if (!endpoint) return { state: 'off', rows: [], basis: null };
  if (endpoint.blocked) return { state: 'refused-remote', rows: [], basis: null };

  const encoder = await describeEncoder(endpoint, { root });
  const unavailable = () => ({ state: 'unavailable', rows: [], basis: null, ...builtinEmbedFailure() });
  if (!encoder) return unavailable();
  // A refresh never re-embeds the repository because the encoder moved; that is `--embed`'s call.
  if (refresh && refresh.encoderKey !== encoder.key) return { state: 'off', rows: [], basis: null };
  const prior = force || refresh ? [] : await readEmbeddings(root, { fresh: true });
  const compatible = prior[0]?.encoderKey === encoder.key ? prior : [];
  const byPath = new Map(compatible.map((row) => [row.path, row.blob]));
  const missing = listed.filter((entry) => changedPaths.has(entry.path) || (!refresh && byPath.get(entry.path) !== entry.blob));
  if (!missing.length) return { state: 'cached', rows: [], basis: null };

  // Sections share a ref; only the first section enters the embedding text.
  const ftsByPath = new Map();
  for (const row of changedFts) {
    if (!ftsByPath.has(row.ref)) ftsByPath.set(row.ref, row.body);
  }
  const fillStoredSummaries = async () => {
    for (const row of await readFts(root)) {
      if (!ftsByPath.has(row.ref)) ftsByPath.set(row.ref, row.body);
    }
  };
  if (missing.some((entry) => !ftsByPath.has(entry.path))) await fillStoredSummaries();

  const failed = (error) => ({ state: 'failed', rows: [], basis: null, error });
  const build = async (entries) => {
    const rows = [];
    let basis = null;
    let warning = null;
    for (let i = 0; i < entries.length; i += EMBED_BATCH_SIZE) {
      const batch = entries.slice(i, i + EMBED_BATCH_SIZE);
      const inputs = batch.map(({ path }) => embeddingInput(path, ftsByPath.get(path)));
      let vectors;
      let responseModel = encoder.model;
      try {
        if (encoder.mode === 'builtin') {
          vectors = await embedBuiltinBatch(encoder.model, inputs, encoder.session);
          if (!vectors) return unavailable();
        } else {
          const result = await localEmbed(endpoint, { input: inputs, allowRemote, fetchImpl });
          if (!result.ok) return failed(result.error ?? 'the embedding endpoint did not answer');
          vectors = result.embeddings;
          responseModel = result.model;
          basis = result.basis ?? basis;
          warning = result.warning ?? warning;
        }
      } catch (error) {
        return failed(error.message);
      }

      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        return failed('the embedding adapter returned an incompatible batch');
      }
      const dims = encoder.dimensions ?? vectors[0]?.length;
      const identity = embeddingIdentity(encoder, dims, responseModel);
      if (rows.length && rows[0].encoder !== identity) {
        return failed('the embedding adapter returned an incompatible batch');
      }
      for (const [index, vec] of vectors.entries()) {
        const blob = encodeVectorBlob(vec);
        if (!blob.length || vec.length !== dims) return failed('the embedding adapter returned an invalid vector');
        rows.push({ ...batch[index], model: encoder.model, dims, vec: blob, encoder: identity, encoderKey: encoder.key });
      }
    }
    return { state: 'embedded', rows, basis, warning, replace: entries.length === listed.length };
  };
  const result = await build(missing);
  if (refresh) {
    return result.rows.length && !sameEncoder(result.rows[0], refresh)
      ? failed('the embedding adapter changed its model or dimensions; run an index with --embed')
      : result;
  }
  if (!result.rows.length || result.replace || sameEncoder(result.rows[0], compatible[0])) return result;

  // A server can change its reported model or dimensions under the same endpoint.
  await fillStoredSummaries();
  return build(listed);
}

// One entry per root: a long-lived process (watch, the MCP server) asks for the same build's
// vectors on every query, and re-reading and re-decoding them costs more than scoring them.
const readCache = new Map();

async function indexIdentity(root) {
  const stamps = [];
  // The writer runs in WAL mode, so a committed write can sit in `-wal` while the main
  // file's stat is unchanged until a checkpoint.
  for (const base of [join(root, SQLITE_FILE), join(root, SQLITE_FILE_LEGACY), indexFileFor(root, 'sidecar')]) {
    for (const file of [base, `${base}-wal`]) {
      try {
        const st = await stat(file, { bigint: true });
        stamps.push(`${file}:${st.ino}:${st.size}:${st.mtimeNs}`);
      } catch { /* a candidate that does not exist is part of the identity */ }
    }
  }
  return stamps.length ? stamps.join('|') : null;
}

/**
 * Stored vector embeddings, one row per path in no particular order, each `vec` a view into one
 * contiguous Float32Array that is validated and measured in the same pass. `fresh` skips the
 * cache for a writer deciding what to re-embed.
 */
const STORED_EMBEDDINGS_SQL = `select substr(n.key, 6) as path, s.revision as blob, v.model, v.dims, v.vec, v.encoder, v.encoder_key as encoderKey
      from vectors v join nodes n on n.id = v.node_id and n.kind = 'file'
      join sources s on s.id = n.source_id and s.kind = 'blob'`;

/** The stored vectors of an index still being written, which no other connection can see yet. */
export function readEmbeddingsFromDb(db) {
  try {
    return decodeStoredRows(db.prepare(STORED_EMBEDDINGS_SQL).all());
  } catch {
    return [];
  }
}

export async function readEmbeddings(root, { fresh = false } = {}) {
  const identity = fresh ? null : await indexIdentity(root);
  const hit = identity && readCache.get(root);
  if (hit?.identity === identity) return hit.rows;
  const { rows, error } = await readSqliteRows(root, STORED_EMBEDDINGS_SQL);
  if (error && /no such column: v\.encoder/.test(error.message)) return [];
  if (error) return withReadError([], error);
  const decoded = decodeStoredRows(rows);
  if (identity) {
    readCache.delete(root);
    if (readCache.size >= 8) readCache.delete(readCache.keys().next().value);
    readCache.set(root, { identity, rows: decoded });
  }
  return decoded;
}

function decodeStoredRows(rows) {
  if (!rows.length) return [];
  const dims = rows[0].dims;
  if (!Number.isInteger(dims) || dims <= 0) return [];
  const data = new Float32Array(rows.length * dims);
  const bytes = new Uint8Array(data.buffer);
  const norms = new Float64Array(rows.length);
  const decoded = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const blob = row.vec;
    if (!sameEncoder(row, rows[0]) || !validEmbeddingIdentity(row)
        || !(blob instanceof Uint8Array) || blob.byteLength !== dims * Float32Array.BYTES_PER_ELEMENT) return [];
    bytes.set(blob, i * dims * Float32Array.BYTES_PER_ELEMENT);
    const vec = data.subarray(i * dims, (i + 1) * dims);
    norms[i] = vectorNorm(vec);
    if (norms[i] === 0) return [];
    decoded[i] = { ...row, vec };
  }
  registerEmbeddingMatrix(decoded, { dims, data, norms, paths: decoded.map(({ path }) => path) });
  return decoded;
}
