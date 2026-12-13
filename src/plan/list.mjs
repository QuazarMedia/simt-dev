import { CLI } from '../name.mjs';
import { readDocuments } from './documents.mjs';
import { loadFormat } from './template.mjs';

export async function planList(root, { includeArchived = false, archivedOnly = false } = {}) {
  if (includeArchived && archivedOnly) {
    return {
      root,
      error: 'plan list takes --all or --archived, not both',
      remedy: `run: ${CLI} plan list --all  |  ${CLI} plan list --archived`,
    };
  }
  const loaded = await loadFormat(root);
  if (loaded.error) return loaded;
  const { format, config } = loaded;
  const read = await readDocuments(root, format.directories, config?.limits ?? null, config?.archiveDirectory);
  if (read.error) return { root, error: read.error, remedy: read.remedy };
  const docs = read.docs;
  const archivedDocs = docs.filter((doc) => doc.archived);
  const scope = archivedOnly ? 'archived' : includeArchived ? 'all' : 'active';
  const visible = archivedOnly
    ? archivedDocs
    : includeArchived
      ? docs
      : docs.filter((doc) => !doc.archived);
  const archivedByKind = Object.fromEntries(format.directories.map((dir) => [
    dir.kind,
    archivedDocs.filter((doc) => doc.kind === dir.kind).length,
  ]));
  return {
    root,
    template: format.name,
    directories: format.directories.map((dir) => ({ kind: dir.kind, path: dir.path })),
    scope,
    documents: visible.map((doc) => ({
      kind: doc.kind,
      name: doc.name,
      path: doc.relativePath,
      title: doc.title,
      archived: doc.archived,
    })),
    archived: archivedDocs.length,
    archivedByKind,
    remedy: scope === 'active' && archivedDocs.length > 0
      ? `run: ${CLI} plan list --all to include archived documents, or ${CLI} plan list --archived to list only them`
      : null,
  };
}
