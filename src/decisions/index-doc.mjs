import { readFile, realpath } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyPlan, change } from '../write/plan.mjs';
import { loadDecisionAuthority } from './authority.mjs';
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

// What every caller gets when no repository index applies. In the package checkout the
// index ships and `rules decisions --yes` owns it; a repository whose `decisions.index` is
// null has declined one.
const NO_INDEX = Object.freeze({
  configured: false,
  stale: false,
  inUse: false,
  path: null,
  relPath: null,
  before: null,
  after: null,
});

/**
 * The configured repository index against the records, and whether anyone relies on it.
 *
 * `inUse` is a file that exists: `rules decisions --yes` is how a repository opts into an
 * index, and from then on whoever changes the records keeps it current. Nothing else
 * writes one into a repository that never asked.
 */
export async function repositoryIndexState(inputRoot, authority) {
  const root = await realpath(inputRoot).catch(() => resolve(inputRoot));
  const packageRoot = await realpath(PACKAGE_ROOT).catch(() => PACKAGE_ROOT);
  if (root === packageRoot) return NO_INDEX;
  const resolved = await resolveDecisionSources(root);
  if (!resolved.ok || !resolved.indexPath) return NO_INDEX;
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
    inUse: before !== null,
    path: resolved.indexPath,
    relPath,
    before,
    after,
    count: repoRows.length,
  };
}

// The findings that mean the authority did not read every record it was pointed at. A
// source that cannot be read does not fail the load: it yields the records that were
// readable, so anything drawn from the result is missing rows.
const DECISION_READ_ERRORS = new Set([
  'decision-config-invalid',
  'decision-source-ambiguous',
  'decision-profile-ambiguous',
  'decision-source-escape',
  'decision-profile-invalid',
  'decision-id-mismatch',
  'decision-read-bound-exceeded',
]);

/** The details of every blocking finding that says the record set is incomplete; empty when it is whole. */
export function decisionReadErrors(view) {
  return (view.findings ?? [])
    .filter((finding) => finding.blocking && DECISION_READ_ERRORS.has(finding.code))
    .map((finding) => (finding.remedy ? `${finding.detail}; ${finding.remedy}` : finding.detail));
}

/**
 * The change that would bring the repository index current, or null when none applies.
 *
 * Planned apart from applied because one writer previews before it writes: `sync` reports
 * the index beside its other generated files and applies them as one set. Whoever adds or
 * changes records brings the index with them, so `undo` takes both back and nobody
 * re-indexes by hand.
 *
 * Only an index that is in use is touched (see `repositoryIndexState`), and the records are
 * not loaded to find that out. A record set the authority could not fully read throws
 * rather than plans: the table drawn from it is missing rows, and writing it over a full
 * one turns a failed read into lost rows.
 *
 * @param {string} root
 * @param {{owner: string, reason: string}} why
 * @returns {Promise<{change: object, relPath: string, before: string|null, after: string}|null>}
 */
export async function planRepositoryIndexRefresh(root, { owner, reason }) {
  if (!(await repositoryIndexState(root, null)).inUse) return null;
  const authority = await loadDecisionAuthority(root);
  const [incomplete] = decisionReadErrors(authority);
  if (incomplete) throw new Error(`the decision records are incomplete: ${incomplete}`);
  const state = await repositoryIndexState(root, authority);
  if (!state.stale) return null;
  return {
    change: change({ path: state.path, before: state.before, after: state.after, owner, reason }),
    relPath: state.relPath,
    before: state.before,
    after: state.after,
  };
}

/**
 * Bring the repository index current, inside the caller's own journaled run.
 *
 * A record is filed by one command and listed by another, and the table between them
 * went stale the moment the first one ran: `simt decide --yes` wrote the record and left
 * the index for whoever remembered, which `check` then reported and `doctor` offered to
 * fix. The writer that has no preview of its own plans and applies in one step here;
 * the caller owns the journal commit.
 *
 * @param {string} root
 * @param {{journal: object[], owner: string, reason: string, label: string}} run
 * @returns {Promise<{relPath: string, action: 'create'|'update', before: string|null, after: string}|null>}
 *   what was written, or null when no index applies or it was already current
 */
export async function refreshRepositoryIndex(root, { journal, owner, reason, label }) {
  const planned = await planRepositoryIndexRefresh(root, { owner, reason });
  if (planned === null) return null;
  await applyPlan(root, [planned.change], { mode: { apply: true }, journal, label, commit: false });
  return { relPath: planned.relPath, action: planned.change.action, before: planned.before, after: planned.after };
}
