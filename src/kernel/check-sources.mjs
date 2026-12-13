import { realpath } from 'node:fs/promises';

import { createImportResolver } from '../index/extract.mjs';
import { readSourceLineFacts } from '../index/graph-read.mjs';
import { countablePaths } from '../index/live.mjs';
import { readWorktreeFile } from '../index/overlay.mjs';
import { sourceLineFacts } from '../index/source-lines.mjs';
import { cmp } from '../util/sort.mjs';

export function changedNeighborhood(changes, graph) {
  const dirty = new Set(changes.map(({ path }) => path));
  const removed = new Set(changes.filter(({ status }) => status === 'deleted').map(({ path }) => path));
  const resolveRemoved = createImportResolver(removed);
  const files = new Map(graph.files.map(({ path, lang }) => [path, lang]));
  const scope = new Set(dirty);
  for (const edges of [graph.edges, graph.previousEdges ?? []]) {
    for (const { kind, src, dst } of edges) {
      if (kind !== 'import') continue;
      if (dirty.has(src) && files.has(dst)) scope.add(dst);
      if (dirty.has(dst) || (!files.has(dst) && removed.size && resolveRemoved(src, dst, files.get(src)))) scope.add(src);
    }
  }
  return scope;
}

/** The regular files a check may read: path to staged blob, or null where the work tree differs. */
export function trackedFiles([staged, changes]) {
  const files = new Map(countablePaths(staged).filter(({ mode }) => mode.startsWith('100'))
    .map(({ path, blob }) => [path, blob]));
  for (const { path, status } of countablePaths(changes)) {
    if (status === 'deleted') files.delete(path);
    else files.set(path, null);
  }
  return files;
}

export async function readCheckSources(root, state, includes) {
  const files = trackedFiles(state);
  const selected = [...files.keys()].filter(includes).sort(cmp);
  if (!selected.length) return [];
  const records = await readSourceLineFacts(root);
  let base;
  const facts = [];
  for (const file of selected) {
    const saved = records.get(file);
    // An exemption is the one claim that removes a file from the ceiling, and an index built
    // before the exemption was a header line holds it for any file that names the marker. A
    // cached claim is read again; a cached "not generated" can only have been right.
    if (saved?.blob === files.get(file) && !saved.generated) {
      facts.push({ file, lines: saved.lines, generated: false });
      continue;
    }
    base ??= await realpath(root);
    const bytes = await readWorktreeFile(base, file).catch(() => null);
    facts.push({ file, ...sourceLineFacts(bytes?.toString('utf8') ?? null) });
  }
  return facts;
}
