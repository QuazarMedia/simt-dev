import { localEmbed } from '../local/client.mjs';
import { readLocalConfig } from '../local/config.mjs';
import { builtinEmbedFailure, embedBuiltinBatch } from './embed-builtin.mjs';
import { describeEncoder, EMBED_BATCH_SIZE, embeddingIdentity, embeddingInput } from './encoder.mjs';
import { readFts, withReadError } from './graph-read.mjs';
import { decodeVectorBlob, encodeVectorBlob, readSqliteRows } from './persist.mjs';
import { sameEncoder, validEmbeddingRow } from './vector-store.mjs';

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
  const prior = force || refresh ? [] : await readEmbeddings(root);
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
    return { state: 'embedded', rows, basis, replace: entries.length === listed.length };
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

/** Stored vector embeddings, decoded as Float32Array per path. */
export async function readEmbeddings(root) {
  const { rows, error } = await readSqliteRows(
    root,
    `select substr(n.key, 6) as path, s.revision as blob, v.model, v.dims, v.vec, v.encoder, v.encoder_key as encoderKey
      from vectors v join nodes n on n.id = v.node_id and n.kind = 'file'
      join sources s on s.id = n.source_id and s.kind = 'blob' order by path`,
  );
  if (error && /no such column: v\.encoder/.test(error.message)) return [];
  if (error) return withReadError([], error);
  const decoded = rows.map((row) => ({ ...row, vec: decodeVectorBlob(row.vec) }));
  return decoded.every((row) => sameEncoder(row, decoded[0]) && validEmbeddingRow(row)) ? decoded : [];
}
