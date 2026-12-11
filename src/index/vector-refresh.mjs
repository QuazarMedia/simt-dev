import { readSqliteRows } from './persist.mjs';

/**
 * The newest-populated vector generation stored in the index, or null when none
 * exists. It is read without decoding any vector, so asking costs one grouped
 * count rather than a pass over every blob.
 *
 * @param {string} root
 * @returns {Promise<{model: string, dims: number, encoder: string, encoderKey: string, vectors: number} | null>}
 */
export async function readVectorGeneration(root) {
  const { rows, error } = await readSqliteRows(
    root,
    `select model, dims, encoder, encoder_key as encoderKey, count(*) as vectors
      from vectors group by encoder_key, encoder, dims, model order by vectors desc limit 1`,
  );
  // A cache written before encoder columns existed has no generation to extend.
  if (error || !rows[0]) return null;
  const { model, dims, encoder, encoderKey, vectors } = rows[0];
  return { model, dims: Number(dims), encoder, encoderKey, vectors: Number(vectors) };
}

/** Files holding a vector of the current generation, over the listed files. */
export function vectorCoverage(generation, listedFiles) {
  if (!generation) return null;
  return {
    vectors: generation.vectors,
    files: listedFiles,
    ratio: listedFiles === 0 ? 1 : Math.min(1, generation.vectors / listedFiles),
  };
}
