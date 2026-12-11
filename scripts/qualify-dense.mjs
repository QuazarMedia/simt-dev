import { existsSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { cmp } from '../src/util/sort.mjs';
import { manifestPath, readManifest } from '../src/projection/manifest.mjs';
import { SQLITE_FILE } from '../src/index/store.mjs';
import { describeEncoder, embeddingIdentity } from '../src/index/encoder.mjs';
import { git } from '../src/sys/git.mjs';

// The bundled model qualification measures by default; a fine-tuned bundle is measured
// by naming it (ADR-296). The receipt carries the model, and the qualification cache
// digests the receipt, so two models never share a cache directory.
export const DEFAULT_EMBED_MODEL = 'simt-embed-v1-int8';

export async function qualificationEncoder(model = DEFAULT_EMBED_MODEL) {
  const encoder = await describeEncoder({ mode: 'builtin', model });
  if (!encoder) throw new Error('the builtin encoder is unavailable for qualification');
  const { key, model: resolved, dimensions, inputPolicy, builtin } = encoder;
  return { key, model: resolved, dimensions, inputPolicy, builtin, identity: embeddingIdentity(encoder, dimensions) };
}

export async function configureQualificationEmbedding(root, model = DEFAULT_EMBED_MODEL) {
  const { manifest, error } = await readManifest(root);
  if (error) throw new Error(`cannot configure qualification embeddings: ${error}`);
  const local = { ...manifest?.local, embed: { mode: 'builtin', model } };
  const file = await manifestPath(root);
  await writeFile(file, JSON.stringify({ ...manifest, local }, null, 2) + '\n');
  await hideFromStatus(root, relative(root, file));
}

// Ranking reads uncommitted edits as a working-set signal, and this setting is the harness's,
// not the task's: left visible, it put every arm of a dense run, v3 included, on a tree no
// sparse run sees (RV37). Hidden, both runs rank the same tree.
async function hideFromStatus(root, path) {
  if ((await git(root, ['ls-files', '--', path])).trim()) {
    await git(root, ['update-index', '--skip-worktree', '--', path]);
    return;
  }
  const exclude = resolve(root, (await git(root, ['rev-parse', '--git-path', 'info/exclude'])).trim());
  await mkdir(dirname(exclude), { recursive: true });
  await appendFile(exclude, `/${path}\n`);
}

// A forced checkout refuses to replace a skip-worktree entry, so the flag comes off first.
export async function checkoutQualificationBase(root, sha) {
  const hidden = (await git(root, ['ls-files', '-v'])).split('\n')
    .filter((line) => line.startsWith('S ')).map((line) => line.slice(2));
  if (hidden.length) await git(root, ['update-index', '--no-skip-worktree', '--', ...hidden]);
  await git(root, ['checkout', '-q', '-f', '--detach', sha]);
}

export function denseIndexReceipt(root, model = DEFAULT_EMBED_MODEL) {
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
    if (rows.length !== 1 || row.model !== model || !row.identity || row.dimensions < 1 || row.nonzero !== eligible) {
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
    hits: succeeded.reduce((count, query) => count + (query.hits ?? 0), 0),
    gated: succeeded.filter((query) => query.gated).length,
    candidates: succeeded.reduce((count, query) => count + query.candidates, 0),
    contributions: succeeded.flatMap((query) => query.contributions)
      .sort((a, b) => cmp(a.path, b.path) || a.score - b.score),
  };
}
