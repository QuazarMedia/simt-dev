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

const idle = (state, extra = {}) => ({ state, rows: [], basis: null, ...extra });
const unavailable = () => idle('unavailable', builtinEmbedFailure());

/** The configured encoder as `{ endpoint, encoder }`, or the build result that says why there is none. */
export async function openEncoder(root, { allowRemote, refresh = null }) {
  const { embed: endpoint } = await readLocalConfig(root, { allowRemote });
  if (!endpoint) return idle('off');
  if (endpoint.blocked) return idle('refused-remote');
  const encoder = await describeEncoder(endpoint, { root });
  if (!encoder) return unavailable();
  // A refresh never re-embeds the repository because the encoder moved; that is `--embed`'s call.
  if (refresh && refresh.encoderKey !== encoder.key) return idle('off');
  return { endpoint, encoder };
}

/**
 * Encode `missing`, a subset of `entries`, into the stored generation that `prior` is a row of. An
 * encoder that answers as another generation replaces every entry, or fails under `refresh`.
 */
export async function embedGeneration({ endpoint, encoder }, { entries, missing, prior, refresh, inputsFor, allowRemote, fetchImpl }) {
  const failed = (error) => idle('failed', { error });
  const build = async (wanted) => {
    const texts = await inputsFor(wanted);
    const rows = [];
    let basis = null;
    let warning = null;
    for (let i = 0; i < wanted.length; i += EMBED_BATCH_SIZE) {
      const batch = wanted.slice(i, i + EMBED_BATCH_SIZE);
      const inputs = texts.slice(i, i + EMBED_BATCH_SIZE);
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
    return { state: 'embedded', rows, basis, warning, replace: wanted.length === entries.length };
  };
  const result = await build(missing);
  if (refresh) {
    return result.rows.length && !sameEncoder(result.rows[0], refresh)
      ? failed('the embedding adapter changed its model or dimensions; run an index with --embed')
      : result;
  }
  if (!result.rows.length || result.replace || sameEncoder(result.rows[0], prior)) return result;

  // A server can change its reported model or dimensions under the same endpoint.
  return build(entries);
}

export async function buildEmbeddings(root, listed, changedFts, { force, changedPaths, embed, refresh = null, allowRemote, fetchImpl }) {
  if (!embed) return idle('off');
  const opened = await openEncoder(root, { allowRemote, refresh });
  if (opened.state) return opened;
  const prior = force || refresh ? [] : await readEmbeddings(root, { fresh: true });
  const compatible = prior[0]?.encoderKey === opened.encoder.key ? prior : [];
  const byPath = new Map(compatible.map((row) => [row.path, row.blob]));
  const missing = listed.filter((entry) => changedPaths.has(entry.path) || (!refresh && byPath.get(entry.path) !== entry.blob));
  if (!missing.length) return idle('cached');

  // Sections share a ref; only the first section enters the embedding text.
  const ftsByPath = new Map();
  for (const row of changedFts) {
    if (!ftsByPath.has(row.ref)) ftsByPath.set(row.ref, row.body);
  }
  const inputsFor = async (entries) => {
    if (entries.some((entry) => !ftsByPath.has(entry.path))) {
      for (const row of await readFts(root)) {
        if (!ftsByPath.has(row.ref)) ftsByPath.set(row.ref, row.body);
      }
    }
    return entries.map(({ path }) => embeddingInput(path, ftsByPath.get(path)));
  };
  return embedGeneration(opened, { entries: listed, missing, prior: compatible[0], refresh, inputsFor, allowRemote, fetchImpl });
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

export function readEmbeddings(root, { fresh = false } = {}) {
  return readStoredVectors(root, STORED_EMBEDDINGS_SQL, { fresh });
}

/**
 * The vectors `sql` selects, decoded into one matrix keyed by each row's `field` and cached until
 * the index file changes. An index that predates the columns or the table holds none.
 */
export async function readStoredVectors(root, sql, { fresh = false, field = 'path', shape = (rows) => rows } = {}) {
  const identity = fresh ? null : await indexIdentity(root);
  const key = `${root}\0${field}`;
  const hit = identity && readCache.get(key);
  if (hit?.identity === identity) return hit.rows;
  const { rows, error } = await readSqliteRows(root, sql);
  if (error && /no such column: v\.encoder|no such table: commit_/.test(error.message)) return [];
  if (error) return withReadError([], error);
  const decoded = decodeStoredRows(shape(rows), field);
  if (identity) {
    readCache.delete(key);
    if (readCache.size >= 8) readCache.delete(readCache.keys().next().value);
    readCache.set(key, { identity, rows: decoded });
  }
  return decoded;
}

function decodeStoredRows(rows, field = 'path') {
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
  registerEmbeddingMatrix(decoded, { dims, data, norms, paths: decoded.map((row) => row[field]), field });
  return decoded;
}
