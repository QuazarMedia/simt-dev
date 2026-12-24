import { readSqliteRows } from './persist.mjs';

/**
 * The newest-populated vector generation stored in `table`, or null when none
 * exists. It is read without decoding any vector, so asking costs one grouped
 * count rather than a pass over every blob.
 *
 * @param {string} root
 * @param {'vectors' | 'commit_vectors'} [table]
 * @returns {Promise<{model: string, dims: number, encoder: string, encoderKey: string, vectors: number} | null>}
 */
export async function readVectorGeneration(root, table = 'vectors') {
  const { rows, error } = await readSqliteRows(
    root,
    `select model, dims, encoder, encoder_key as encoderKey, count(*) as vectors
      from ${table} group by encoder_key, encoder, dims, model order by vectors desc limit 1`,
  );
  // A cache written before encoder columns existed has no generation to extend.
  if (error || !rows[0]) return null;
  const { model, dims, encoder, encoderKey, vectors } = rows[0];
  return { model, dims: Number(dims), encoder, encoderKey, vectors: Number(vectors) };
}

/** Entries holding a vector of the current generation, over the `unit` entries that could. */
export function vectorCoverage(generation, total, unit = 'files') {
  if (!generation) return null;
  return {
    vectors: generation.vectors,
    [unit]: total,
    ratio: total === 0 ? 1 : Math.min(1, generation.vectors / total),
  };
}
