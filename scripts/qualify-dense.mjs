import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { cmp } from '../src/util/sort.mjs';
import { manifestPath, readManifest } from '../src/projection/manifest.mjs';
import { SQLITE_FILE } from '../src/index/store.mjs';
import { describeEncoder, embeddingIdentity } from '../src/index/encoder.mjs';

const MODEL = 'simt-embed-v1-int8';

export async function qualificationEncoder() {
  const encoder = await describeEncoder({ mode: 'builtin', model: MODEL });
  if (!encoder) throw new Error('the builtin encoder is unavailable for qualification');
  const { key, model, dimensions, inputPolicy, builtin } = encoder;
  return { key, model, dimensions, inputPolicy, builtin, identity: embeddingIdentity(encoder, dimensions) };
}

export async function configureQualificationEmbedding(root) {
  const { manifest, error } = await readManifest(root);
  if (error) throw new Error(`cannot configure qualification embeddings: ${error}`);
  const local = { ...manifest?.local, embed: { mode: 'builtin', model: MODEL } };
  await writeFile(await manifestPath(root), JSON.stringify({ ...manifest, local }, null, 2) + '\n');
}

export function denseIndexReceipt(root) {
  const file = join(root, SQLITE_FILE);
  if (!existsSync(file)) throw new Error('dense qualification index does not exist');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const { eligible } = db.prepare("select count(*) as eligible from nodes where kind = 'file'").get();
    const rows = db.prepare(`
      select model, encoder as identity, dims as dimensions, count(*) as indexed,
             sum(case when length(vec) = dims * 4 and vec != zeroblob(length(vec)) then 1 else 0 end) as nonzero
      from vectors
      group by model, dims, encoder`).all();
    const [row] = rows;
    if (rows.length !== 1 || row.model !== MODEL || !row.identity || row.dimensions < 1 || row.nonzero !== eligible) {
      throw new Error('dense qualification index has no compatible vectors with signal');
    }
    return { eligible, ...row };
  } finally {
    db.close();
  }
}

export function denseQueryReceipt(index, observations) {
  const attempted = observations.filter((query) => query.attempted);
  const succeeded = attempted.filter((query) => query.dimensions === index.dimensions);
  if (attempted.length !== succeeded.length) {
    throw new Error('dense qualification query returned no compatible vector');
  }
  return {
    ...index,
    status: attempted.length ? 'measured' : 'no-query',
    attempted: attempted.length,
    succeeded: succeeded.length,
    candidates: succeeded.reduce((count, query) => count + query.candidates, 0),
    contributions: succeeded.flatMap((query) => query.contributions)
      .sort((a, b) => cmp(a.path, b.path) || a.score - b.score),
  };
}
