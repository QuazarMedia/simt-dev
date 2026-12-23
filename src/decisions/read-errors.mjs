// What the records that could not be read mean for a lookup (ADR-340 ruling 5).

import { CLI } from '../name.mjs';
import { loadDecisionCatalog } from './catalog.mjs';
import { decisionKey } from './index.mjs';
import { decisionFileId, loadDecisionProfile } from './profile.mjs';

// The findings that mean the authority did not read every record it was pointed at. A
// source that cannot be read does not fail the load: it yields the records that were
// readable, so anything drawn from the result is missing rows.
const DECISION_READ_ERRORS = new Set([
  'decision-config-invalid',
  'decision-source-escape',
  'decision-profile-ambiguous',
  'decision-source-ambiguous',
  'decision-profile-invalid',
  'decision-id-mismatch',
  'decision-read-bound-exceeded',
]);

// The codes that can be about one record, and are when the finding names its file.
const PER_RECORD = new Set(['decision-profile-invalid', 'decision-id-mismatch', 'decision-read-bound-exceeded']);

const REMEDY = `run: ${CLI} decide lint`;

function readErrorFindings(view) {
  return (view.findings ?? []).filter((finding) => finding.blocking && DECISION_READ_ERRORS.has(finding.code));
}

/** The details of every blocking finding that says the record set is incomplete; empty when it is whole. */
export function decisionReadErrors(view) {
  return readErrorFindings(view).map((finding) => (finding.remedy ? `${finding.detail}; ${finding.remedy}` : finding.detail));
}

async function incompleteRecord(view, finding) {
  const source = view.sources.find((candidate) => candidate.id === finding.source);
  const { profile } = await loadDecisionProfile(source);
  return {
    key: decisionKey(source.id, decisionFileId(profile, finding.path).localId),
    path: finding.path,
    detail: finding.detail,
  };
}

/**
 * The read errors of a lookup: those that count against one record, and the first that
 * leaves repository authority unreadable as a whole.
 */
export async function partitionReadErrors(view) {
  const records = [];
  let refusal = null;
  for (const finding of readErrorFindings(view)) {
    if (finding.path && PER_RECORD.has(finding.code)) records.push(finding);
    else refusal ??= { detail: finding.detail, remedy: finding.remedy ?? REMEDY };
  }
  return { refusal, incomplete: await Promise.all(records.map((finding) => incompleteRecord(view, finding))) };
}

/** `partitionReadErrors` for a report that loads no records of its own; package records are not parsed. */
export async function repositoryReadState(root) {
  return partitionReadErrors(await loadDecisionCatalog(root, { repositoryOnly: true }));
}

export function unreadRecord({ key, path, detail }) {
  return { message: `${key} could not be read (${path}): ${detail}`, remedy: REMEDY };
}

/** The text rendering of `incomplete`, shared by every report that carries it. */
export function incompleteLines(incomplete) {
  if (incomplete.length === 0) return [];
  return [...incomplete.map(({ path, detail }) => `incomplete  ${path}  ${detail}`), REMEDY];
}
