// The status a plan or review carries on its own `Status:` line, derived from its rows.
//
// A document's status is a summary of its slices, so a hand-kept one drifts: the last slice
// lands and the document still reads "queued", or a blocked slice sits under a document
// that claims to be in progress. `plan done` — the one writer every slice command goes
// through — recomputes it in the same write as the row, so the two cannot disagree.
//
// The vocabulary is the tracker template's own: the ready state, the state with the
// `started` role, the `blocked` role and the first satisfying state. A template that
// leaves a role unclaimed simply never derives that status.

import { basename, dirname, join, relative, sep } from 'node:path';

import { CLI } from '../name.mjs';
import { parseDocument } from './parser.mjs';

/** Where `plan archive` files a document: one folder below the directory it lives in. */
export function archiveDestination(docPath, archiveDirectory) {
  return join(dirname(docPath), archiveDirectory, basename(docPath));
}

/**
 * The state a document is in, from the states of its rows.
 *
 * Blocked wins over everything, so a document stays blocked until its last blocked row
 * leaves that state. Complete needs every row to satisfy, and postponed means every row
 * still owed is postponed. Otherwise any row past the ready state (started, in review, or
 * complete beside rows still to do) makes it in progress; a postponed row alone does not.
 *
 * @returns {string|null} a state id, or null when the template cannot name the state
 */
export function deriveDocState(format, states) {
  if (states.length === 0) return null;
  const blocked = format.roleIds.get('blocked');
  if (blocked && states.includes(blocked)) return blocked;
  if (states.every((state) => format.satisfies.has(state))) return format.order.find((id) => format.satisfies.has(id)) ?? null;
  const postponed = format.roleIds.get('postponed');
  if (postponed && states.every((state) => state === postponed || format.satisfies.has(state))) return postponed;
  if (states.some((state) => state !== format.ready && state !== postponed && format.known.has(state))) return format.roleIds.get('started') ?? null;
  return format.ready;
}

function displayOf(format, id) {
  return format.stateNames[format.order.indexOf(id)] ?? id;
}

// The leading state word of a status line, with the markup around it and whatever follows
// it (`**queued** · reviewed 2026-10-06`, `queued (held)`). Only a word the template reads
// as a state is managed; `closed`, `reference` and prose are the author's own.
const STATUS_VALUE = /^(\*\*|__)?([^*_(—–:·]+?)(\*\*|__)?(\s*(?:[(—–:·]|\s-\s|$)[\s\S]*)$/;

function statusLineIndex(lines) {
  const body = lines.findIndex((line) => /^##\s/.test(line));
  const head = body < 0 ? lines.length : body;
  for (let i = 0; i < head; i += 1) if (/^Status:/.test(lines[i])) return i;
  return -1;
}

/**
 * Rewrite the document's status line to match its rows.
 *
 * @returns {{text: string, derived: string|null, status: {from: string, to: string, changed: boolean}|null}}
 *   `derived` is the state the rows add up to; `status` is null when the document has no
 *   status line this module manages, and the text is then returned untouched.
 */
export function syncDocStatus(format, text) {
  const rows = parseDocument(format, text).rows;
  const derived = deriveDocState(format, rows.map((row) => format.readState(row.cells[row.stateIdx] ?? '')));
  if (derived === null) return { text, derived, status: null };

  const lines = text.split('\n');
  const at = statusLineIndex(lines);
  if (at < 0) return { text, derived, status: null };
  const match = STATUS_VALUE.exec(lines[at].slice('Status:'.length).trim());
  if (!match || format.readState(match[2]) === 'unknown') return { text, derived, status: null };

  const from = match[2].trim();
  const to = displayOf(format, derived).toLowerCase();
  if (format.readState(from) === derived) return { text, derived, status: { from, to: from, changed: false } };
  lines[at] = `Status: ${match[1] ?? ''}${to}${match[3] ?? ''}${match[4]}`;
  return { text: lines.join('\n'), derived, status: { from, to, changed: true } };
}

/**
 * What an agent does next once the last row of a document is complete.
 *
 * The move is a separate act with its own approval: it renames the file, so every link
 * to the old path breaks until it is followed up.
 */
export function archiveHint(root, doc, archiveDirectory) {
  const from = relative(root, doc.path).split(sep).join('/');
  const to = relative(root, archiveDestination(doc.path, archiveDirectory)).split(sep).join('/');
  return (
    `every row of ${doc.name} is now complete; archiving it moves ${from} to ${to}. ` +
    `Tell the user, and wait for their approval before running: ${CLI} plan archive ${doc.name} --yes`
  );
}

/** The report lines a command prints for the document-status part of a `plan done` result. */
export function docStatusLines(docStatus) {
  if (!docStatus) return [];
  const lines = [];
  if (docStatus.from !== docStatus.to) lines.push(`document ${docStatus.from} -> ${docStatus.to}`);
  if (docStatus.hint) lines.push(`next     ${docStatus.hint}`);
  return lines;
}
