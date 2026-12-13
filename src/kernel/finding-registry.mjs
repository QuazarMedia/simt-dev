// The one answer to "does this finding fail the gate": a status is blocking, advisory or a pass,
// and every consumer asks here. The exit code and the warning count of `check`, the severity
// `doctor` prints, the slots of the `status --line` record and `simt explain` all read the same
// rows, so a status cannot be added to one and forgotten in another.
//
// The weights are composed, not restated. A checker declares its statuses beside the code that
// emits them (`CHECKERS`), a graph limit does the same (`GRAPH_POLICIES`), and the finding rows
// state a weight only for the statuses neither table owns. A row that restated one would be a
// second place to disagree, so the composition refuses it.
//
// A status the table does not hold blocks. A finding nobody classified is one nobody decided
// to ignore, and an exit code that guessed the other way would pass a gate it never judged.

import { checkStatuses } from './checks.mjs';
import { findingRow, FINDING_ROWS, remedyFor, slotOf } from './finding-rows.mjs';

export { findingRow, FINDING_ROWS, remedyFor, slotOf };

/** Where a decision finding that does not block is reported. One status, so a gate lists one kind of warning. */
export const DECISION_ADVISORY = 'decision-authority-warning';

const WEIGHTS = new Set(['blocking', 'advisory', 'pass']);
const SEVERITIES = new Set(['error', 'warning']);
const SLOTS = new Set(['rules', 'gates']);

let composition = null;

/**
 * The weight of every status that has one, and what is wrong with the table. A pure function
 * of its two arguments, so the refusals are testable on a table that has them.
 */
function analyse(rows, owned) {
  const weights = new Map();
  const problems = [];
  for (const [status, row] of rows) {
    if (owned.has(status)) {
      if (row.weight !== undefined) problems.push(`${status}: the row states a weight the checker and graph tables already own`);
      weights.set(status, owned.get(status));
    } else if (row.weight !== undefined) {
      if (row.severity !== undefined) problems.push(`${status}: the row states a weight and a severity, which are two answers`);
      weights.set(status, row.weight);
    } else if (row.severity === undefined) {
      problems.push(`${status}: no table owns its weight and the row states neither a weight nor a severity`);
    }
    if (row.weight !== undefined && !WEIGHTS.has(row.weight)) problems.push(`${status}: weight "${row.weight}" is not blocking, advisory or pass`);
    if (row.severity !== undefined && !SEVERITIES.has(row.severity)) problems.push(`${status}: severity "${row.severity}" is not error or warning`);
    if (row.slot !== undefined && !SLOTS.has(row.slot)) problems.push(`${status}: slot "${row.slot}" is not rules or gates`);
    if (typeof row.explain?.fix === 'function' && typeof row.remedy !== 'function') problems.push(`${status}: the explanation restates a remedy the row does not declare`);
    for (const field of ['what', 'why', 'fix', 'example']) {
      const text = row.explain?.[field];
      if (typeof text !== 'string' && !(field === 'fix' && typeof text === 'function')) problems.push(`${status}: the explanation has no ${field}`);
    }
  }
  for (const status of owned.keys()) {
    if (!rows.has(status)) problems.push(`${status}: a checker emits it and the table has no row for it`);
  }
  return { weights, problems };
}

/**
 * What is wrong with the table: empty when every status has one consistent row. Composed on
 * first use and not at import, because the checker table is in the closure of the modules that
 * import this one.
 */
export function registryProblems(rows = FINDING_ROWS, owned = checkStatuses()) {
  return analyse(rows, owned).problems;
}

function weights() {
  composition ??= analyse(FINDING_ROWS, checkStatuses()).weights;
  return composition;
}

/** @returns {'blocking'|'advisory'|'pass'} */
export function weightOf(status) {
  return weights().get(status) ?? 'blocking';
}

export const isBlocking = (status) => weightOf(status) === 'blocking';

/** A pass is not a finding to act on, and is not a warning either. */
export const isAdvisory = (status) => weightOf(status) === 'advisory';

/**
 * Whether a status is a decision code: reported under its own name when it blocks and under
 * `decision-authority-warning` when it does not.
 */
const isDecisionCode = (status) => FINDING_ROWS.get(status)?.family === 'decisions' && status !== DECISION_ADVISORY;

/** The statuses `check` can report under their own name and does not fail on. */
export function advisoryStatuses() {
  return new Set([...weights()].filter(([status, weight]) => weight === 'advisory' && !isDecisionCode(status)).map(([status]) => status));
}

/** The statuses `check` can report under their own name and fails on. */
export function blockingStatuses() {
  return new Set([...weights()].filter(([status, weight]) => weight === 'blocking' && !isDecisionCode(status)).map(([status]) => status));
}

/** The statuses that feed a slot of the `--line` record. */
export function statusesInSlot(slot) {
  return [...FINDING_ROWS].filter(([, row]) => row.slot === slot).map(([status]) => status);
}

/** What `doctor` prints for an id: the severity a row declares, or the one its weight implies. */
export function severityOf(id) {
  return FINDING_ROWS.get(id)?.severity ?? (weightOf(id) === 'advisory' ? 'warning' : 'error');
}

/**
 * Whether a decision finding fails the gate. The finding says whether it blocks, because
 * the same code blocks in a repository's own records and not in the package's; the table says
 * the most a code can ever be, and a finding never exceeds it.
 */
export function decisionBlocks(finding) {
  return finding.blocking === true && weightOf(finding.code ?? finding.status) !== 'advisory';
}

/** The status `check` reports a decision finding under. */
export function decisionStatus(finding) {
  if (!decisionBlocks(finding)) return DECISION_ADVISORY;
  return finding.code === 'decision-config-invalid' ? 'manifest-invalid' : finding.status;
}

/** The severity `doctor` prints for a decision finding. */
export const decisionSeverity = (finding) => (decisionBlocks(finding) ? 'error' : 'warning');
