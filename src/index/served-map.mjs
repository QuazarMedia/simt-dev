// The ranking `simt map` prints and `simt map --recall` scores. One function, so the
// measurement cannot drift onto a ranking no run is served (ADR-318).

import { BM25F_FIELDS, V3_BM25F_FIELDS } from './bm25f.mjs';
import { readCommitVectors } from './commit-vectors.mjs';
import { loadLiveGraph } from './live.mjs';
import { rankFiles } from './map.mjs';
import { isModernRetrieval, isV3OrHigher, isV4OrHigher } from './retrieval-mode.mjs';
import { searchFtsBm25, searchFtsBm25FBundle } from './store.mjs';
import { embedTaskQuery } from './vectors.mjs';

/**
 * @param {string} root
 * @param {string} task
 * @param {{retrieval: string, embed?: boolean, allowRemote?: boolean, explain?: boolean,
 *   fetchImpl?: typeof fetch, embedQuery?: (task: string) => Promise<object|null>}} options
 */
export async function rankServedMap(root, task, {
  retrieval, embed = false, allowRemote = false, explain = false, fetchImpl = undefined,
  embedQuery = (query) => embedTaskQuery(root, query, { embed: true, allowRemote, fetchImpl }),
}) {
  const experimental = isModernRetrieval(retrieval);
  const searching = task.trim().length > 0;
  const [loaded, preloadedBundle] = await Promise.all([
    loadLiveGraph(root, {
      text: !experimental && searching,
      fielded: experimental && searching,
      nativeLexical: experimental && searching,
      binding: experimental && searching,
      cochange: experimental && searching,
      embed,
    }),
    experimental && searching ? searchFtsBm25FBundle(root, task, {
      fields: isV4OrHigher(retrieval) ? BM25F_FIELDS : V3_BM25F_FIELDS,
    }).catch(() => null) : null,
  ]);
  if (loaded.broken) throw new Error(loaded.indexError?.message ?? 'the index cannot be read');
  const bm25 = !experimental && searching ? await searchFtsBm25(root, task, { fts: loaded.fts }) : [];
  const commits = isV3OrHigher(retrieval) ? await readCommitVectors(root, { embed }) : [];
  const queryVector = embed && (loaded.embeddings.length > 0 || commits.length > 0)
    ? await embedQuery(task)
    : null;
  const result = experimental
    ? await (await import('./map-v2.mjs')).rankMapV2(root, loaded, task, {
      explain,
      queryVector,
      preloadedBundle: loaded.nativeLexical && preloadedBundle && !preloadedBundle.error ? preloadedBundle : null,
      ...(isV3OrHigher(retrieval)
        ? { commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval }
        : {}),
    })
    : null;
  return { loaded, commits, result, queryVector, ranked: result?.ranked ?? rankFiles({ ...loaded, bm25, queryVector, task }) };
}
