import { readFile, realpath } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDecisionSources } from './source.mjs';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// The decisions index document, rendered from the records.
//
// The file was 590 hand-written lines: a table of every ADR kept in step by whoever
// remembered. It agreed with the records until it did not, and nothing read it, so
// nothing noticed - the failure the generated rule regions exist to prevent, one
// directory over. The table is output now: this module renders it, `simt rules
// decisions --yes` writes it, and test/decisions-index.test.mjs fails on drift.
//
// The narrative that trailed the table moved to docs/architecture/history.md: prose a
// reader consults is not prose a command rewrites.

const HEADER = `# Decisions

Architecture decision records for the SIMT development ecosystem. One canonical home per
decision; nothing here is duplicated into a repo's \`AGENTS.md\`.

A decision is superseded by writing a new ADR with a higher number and editing the old
record's status line — never by editing the ruling in place.

This table is generated from the records: \`simt rules decisions --yes\` writes it, and
\`test/decisions-index.test.mjs\` fails when it drifts. The history behind the numbers is
in [architecture/history.md](architecture/history.md).

| ADR | Decision | Status |
|---|---|---|
`;

/**
 * The index document, from the records.
 *
 * Ordered by number, not by filename: the number IS the order, and a directory listing
 * is not (`ADR-100` sorts before `ADR-99` as text).
 *
 * @param {{id: string, title: string, status: string, file: string}[]} rows
 * @returns {string}
 */
export function renderDecisionsIndex(rows) {
  const ordered = [...rows].sort((a, b) => number(a.id) - number(b.id));
  const lines = ordered.map((row) => `| [${number(row.id)}](decisions/${row.file}) | ${row.title} | ${row.status} |`);
  return `${HEADER}${lines.join('\n')}\n`;
}

function number(id) {
  const local = String(id).includes(':') ? String(id).slice(String(id).indexOf(':') + 1) : String(id);
  return local.replace(/^ADR-/i, '').padStart(3, '0');
}

const REPOSITORY_HEADER = `# Repository decisions

Repository decision records and their declared replacements. Package policy remains in
the SIMT baseline and is referenced by source-qualified key rather than copied here.

This table is generated from the records: \`simt rules decisions --yes\` writes it.

| Source | ADR | Decision | Status | Effective | Supersedes |
|---|---|---|---|---|---|
`;

function cell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function localId(row) {
  return row.localId ?? (String(row.id).includes(':') ? String(row.id).slice(String(row.id).indexOf(':') + 1) : row.id);
}

function recordLink(row, indexPath) {
  if (!indexPath || !row.absolutePath) return localId(row);
  const path = relative(dirname(indexPath), row.absolutePath).split(sep).join('/');
  const href = path.split('/').map(encodeURIComponent).join('/');
  return `[${cell(localId(row))}](${href})`;
}

/** Render repository sources only, with links relative to the configured index. */
export function renderRepositoryDecisionsIndex(rows, { indexPath = null } = {}) {
  const ordered = [...rows].sort((a, b) => (
    String(a.source).localeCompare(String(b.source))
    || number(a.id) - number(b.id)
    || String(a.path ?? '').localeCompare(String(b.path ?? ''))
  ));
  const lines = ordered.map((row) => {
    const supersedes = Array.isArray(row.supersedes) ? row.supersedes.join('; ') : row.supersedes ?? '';
    return `| ${cell(row.source)} | ${recordLink(row, indexPath)} | ${cell(row.title)} | ${cell(row.status)} | ${row.effective ? 'yes' : 'no'} | ${cell(supersedes)} |`;
  });
  return `${REPOSITORY_HEADER}${lines.join('\n')}\n`;
}

export async function repositoryIndexState(inputRoot, authority) {
  const root = await realpath(inputRoot).catch(() => resolve(inputRoot));
  const packageRoot = await realpath(PACKAGE_ROOT).catch(() => PACKAGE_ROOT);
  if (root === packageRoot) {
    return { configured: false, stale: false, path: null, relPath: null, before: null, after: null };
  }
  const resolved = await resolveDecisionSources(root);
  if (!resolved.ok || !resolved.indexPath) {
    return { configured: false, stale: false, path: null, relPath: null, before: null, after: null };
  }
  const repoRows = (authority?.records ?? [])
    .filter((record) => record.sourceKind !== 'package')
    .map((record) => ({
      id: record.localId,
      localId: record.localId,
      source: record.source,
      title: record.title,
      status: record.status,
      effective: Boolean(record.effective),
      supersedes: record.supersedes ?? [],
      absolutePath: record.absolutePath,
    }));
  const relPath = relative(root, resolved.indexPath).split(sep).join('/');
  const before = await readFile(resolved.indexPath, 'utf8').catch(() => null);
  const after = renderRepositoryDecisionsIndex(repoRows, { indexPath: resolved.indexPath });
  const explicitIndex = resolved.manifest?.decisions?.index !== undefined;
  const stale = before !== null ? before !== after : (explicitIndex && repoRows.length > 0);
  return {
    configured: true,
    stale,
    path: resolved.indexPath,
    relPath,
    before,
    after,
    count: repoRows.length,
  };
}
