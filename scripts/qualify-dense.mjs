import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { cmp } from '../src/util/sort.mjs';
import { manifestPath, readManifest } from '../src/projection/manifest.mjs';
import { SQLITE_FILE } from '../src/index/store.mjs';

const MODEL = 'simt-embed-v1-int8';
const MODEL_DIR = new URL(`../packages/embed/models/${MODEL}/`, import.meta.url);

export async function qualificationEncoder() {
  const files = ['config.json', 'tokenizer.json', 'onnx/model_int8.onnx'];
  const digests = Object.fromEntries(await Promise.all(files.map(async (file) => [
    file, createHash('sha256').update(await readFile(new URL(file, MODEL_DIR))).digest('hex'),
  ])));
  // Include the checkout's input builder and inference policy until vectors carry their own identity.
  for (const file of ['src/index/store.mjs', 'packages/embed/src/inference.mjs', 'packages/embed/src/tokenizer.mjs']) {
    digests[file] = createHash('sha256').update(await readFile(new URL(`../${file}`, import.meta.url))).digest('hex');
  }
  return { model: MODEL, digests };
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
      select model, dims as dimensions, count(*) as indexed,
             sum(case when length(vec) = dims * 4 and vec != zeroblob(length(vec)) then 1 else 0 end) as nonzero
      from vectors
      group by model, dims`).all();
    const [row] = rows;
    if (rows.length !== 1 || row.model !== MODEL || row.dimensions < 1 || !row.nonzero) {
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
