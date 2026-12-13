import { readEmbeddingsFromDb } from './embed-build.mjs';
import { trainingQueries } from './training.mjs';
import { compatibleQueryVector, embedTaskQuery } from './vectors.mjs';

/**
 * The embedding channel's training inputs: the index's file vectors and every training query
 * encoded with the encoder serving would use. Encoding is asynchronous and training is not, so
 * it runs first. With no stored vectors or no installed encoder the channel stays untrained, and
 * `state` says which, so a reader of `training_meta` can tell an untrained channel from a weak one.
 */
export async function encodeTrainingQueries(db, root, { commitRecords, files, ftsRows }, { allowRemote = false } = {}) {
  const untrained = (reason) => ({ state: { trained: false, reason }, rows: [], vectors: new Map() });
  const rows = readEmbeddingsFromDb(db);
  if (!rows.length) return untrained('no-vectors');
  const queries = trainingQueries(commitRecords, { root, files, ftsRows });
  const vectors = new Map();
  for (const query of queries) {
    const encoded = await embedTaskQuery(root, query, { embed: true, allowRemote });
    if (!encoded) {
      if (!vectors.size) return untrained('no-encoder');
      continue;
    }
    if (!compatibleQueryVector(rows, encoded)) return untrained('encoder-mismatch');
    vectors.set(query, encoded);
  }
  if (!vectors.size) return untrained('no-queries');
  return { state: { trained: true, reason: 'encoded', queries: queries.length, encoded: vectors.size }, rows, vectors };
}
