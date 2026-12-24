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

const COMMIT_VECTORS_DDL = `create table if not exists commit_vectors(
  sha text primary key,
  model text,
  dims integer,
  vec blob,
  encoder_key text,
  encoder text
)`;

function writeGeneration(db, rows, { table, column, idOf, total, prepare, replace }) {
  const generation = rows[0];
  const ids = rows.map(idOf);
  if ((replace && rows.length !== total)
      || new Set(ids).size !== rows.length
      || rows.some((row, i) => ids[i] === undefined || !sameEncoder(row, generation) || !validEmbeddingRow(row))) return false;

  prepare(db);
  if (replace) {
    db.exec(`delete from ${table}`);
  } else {
    // The build may have reused rows from a generation another writer replaced.
    const generations = db.prepare(`select distinct encoder_key as encoderKey, encoder, dims from ${table}`).all();
    if (generations.length !== 1 || !sameEncoder(generations[0], generation)) return false;
  }

  const upsert = db.prepare(`insert into ${table}(${column}, model, dims, vec, encoder_key, encoder) values (?, ?, ?, ?, ?, ?)
    on conflict(${column}) do update set model = excluded.model, dims = excluded.dims, vec = excluded.vec,
      encoder_key = excluded.encoder_key, encoder = excluded.encoder`);
  for (const [i, row] of rows.entries()) {
    upsert.run(ids[i], row.model, row.dims, row.vec, row.encoderKey, row.encoder);
  }
  return true;
}

function addEncoderColumns(db) {
  const columns = new Set(db.prepare('pragma table_info(vectors)').all().map(({ name }) => name));
  if (!columns.has('encoder_key')) db.exec('alter table vectors add column encoder_key text');
  if (!columns.has('encoder')) db.exec('alter table vectors add column encoder text');
}

export function writeEmbeddingRows(db, ids, rows, replace = false) {
  return writeGeneration(db, rows, {
    table: 'vectors',
    column: 'node_id',
    idOf: (row) => (ids.get(row.path)?.blob === row.blob ? ids.get(row.path)?.nodeId : undefined),
    total: ids.size,
    prepare: addEncoderColumns,
    replace,
  });
}

export function writeCommitEmbeddingRows(db, rows, replace = false) {
  const indexed = new Set(db.prepare("select sha from commit_fts where sha != ''").all().map(({ sha }) => sha));
  return writeGeneration(db, rows, {
    table: 'commit_vectors',
    column: 'sha',
    idOf: (row) => (indexed.has(row.sha) ? row.sha : undefined),
    total: indexed.size,
    prepare: () => db.exec(COMMIT_VECTORS_DDL),
    replace,
  });
}

/** Drop the vectors of commits the rewritten `commit_fts` no longer holds. */
export function pruneCommitEmbeddings(db) {
  if (!db.prepare("select 1 from sqlite_master where name = 'commit_vectors'").get()) return;
  db.exec('delete from commit_vectors where sha not in (select sha from commit_fts)');
}
