import { decodeVectorBlob, hasVectorSignal } from './vector-values.mjs';

const digest = /^[a-f\d]{64}$/;

export function sameEncoder(a, b) {
  return a?.encoder === b?.encoder && a?.encoderKey === b?.encoderKey && a?.dims === b?.dims;
}

export function validEmbeddingIdentity(row) {
  return digest.test(row?.encoder) && digest.test(row?.encoderKey) && Number.isInteger(row.dims);
}

export function validEmbeddingRow(row) {
  return validEmbeddingIdentity(row) && hasVectorSignal(decodeVectorBlob(row.vec), row.dims);
}

export function writeEmbeddingRows(db, ids, rows, replace = false) {
  const generation = rows[0];
  if ((replace && rows.length !== ids.size)
      || new Set(rows.map((row) => row.path)).size !== rows.length
      || rows.some((row) => !sameEncoder(row, generation) || !validEmbeddingRow(row)
        || ids.get(row.path)?.blob !== row.blob)) return false;

  const columns = new Set(db.prepare('pragma table_info(vectors)').all().map(({ name }) => name));
  if (!columns.has('encoder_key')) db.exec('alter table vectors add column encoder_key text');
  if (!columns.has('encoder')) db.exec('alter table vectors add column encoder text');
  if (replace) {
    db.exec('delete from vectors');
  } else {
    // The build may have reused rows from a generation another writer replaced.
    const generations = db.prepare('select distinct encoder_key as encoderKey, encoder, dims from vectors').all();
    if (generations.length !== 1 || !sameEncoder(generations[0], generation)) return false;
  }

  const upsert = db.prepare(`insert into vectors(node_id, model, dims, vec, encoder_key, encoder) values (?, ?, ?, ?, ?, ?)
    on conflict(node_id) do update set model = excluded.model, dims = excluded.dims, vec = excluded.vec,
      encoder_key = excluded.encoder_key, encoder = excluded.encoder`);
  for (const row of rows) {
    upsert.run(ids.get(row.path).nodeId, row.model, row.dims, row.vec, row.encoderKey, row.encoder);
  }
  return true;
}
