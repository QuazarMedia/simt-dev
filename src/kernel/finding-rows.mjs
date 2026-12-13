// The finding table: one row per status `check` can emit and per id `doctor` can report.
//
// A row is everything the tool says about a status that is not the finding's own detail:
//
//   weight    'blocking' fails the gate, 'advisory' is reported and passes, 'pass' is neither.
//             Omitted for a status a checker or a graph limit emits, because those tables
//             declare it beside the code that emits it and the registry composes it in.
//   severity  'error' or 'warning', for an id only `doctor` reports (no gate reads it).
//   slot      the part of the `status --line` record the status feeds: `rules` is the
//             projection and the rule sources, `gates` is the declared gates this repository
//             cannot run.
//   remedy    (params) => the command or edit a producer prints with the finding. Only a
//             status more than one producer reports, or one `explain` restates, has one.
//   explain   what, why, fix and example for `simt explain <code>`. `fix` is a string, or a
//             function of the row's remedy when the explanation restates it, so the sentence a
//             producer prints and the one `explain` prints are one string.
//
// This module is data and lookups with no dependency on the checker table, so a producer
// deep inside the checker closure and the explain command can both import it without
// loading, or cycling through, the code that emits findings. The registry composes weights
// on top of it.

import { CHECKER_ROWS } from './finding-rows/checkers.mjs';
import { DECISION_ROWS } from './finding-rows/decisions.mjs';
import { DOCTOR_ROWS } from './finding-rows/doctor.mjs';
import { INSTALLATION_ROWS } from './finding-rows/installation.mjs';
import { PROJECTION_ROWS } from './finding-rows/projection.mjs';

const FAMILIES = {
  checkers: CHECKER_ROWS,
  projection: PROJECTION_ROWS,
  installation: INSTALLATION_ROWS,
  decisions: DECISION_ROWS,
  doctor: DOCTOR_ROWS,
};

function merged() {
  const rows = new Map();
  for (const [family, table] of Object.entries(FAMILIES)) {
    for (const [status, row] of Object.entries(table)) {
      if (rows.has(status)) throw new Error(`${status} has a finding row in ${rows.get(status).family} and in ${family}`);
      rows.set(status, { ...row, family });
    }
  }
  return rows;
}

/** @type {ReadonlyMap<string, {family: string, weight?: string, severity?: string, slot?: string, remedy?: Function, explain: object}>} */
export const FINDING_ROWS = merged();

/** The row for a status, or undefined: a status without one is not in the table. */
export function findingRow(status) {
  return FINDING_ROWS.get(status);
}

/** The slot of the `--line` record a status feeds, or null. */
export function slotOf(status) {
  return FINDING_ROWS.get(status)?.slot ?? null;
}

/**
 * What a producer prints beside a finding of this status. A producer that asks for a remedy the
 * table does not hold is wrong, so that is a throw and not an empty string a reader would see
 * as a finding with nothing to do.
 */
export function remedyFor(status, params = {}) {
  const row = FINDING_ROWS.get(status);
  if (row?.remedy === undefined) throw new Error(`finding row ${status} declares no remedy`);
  return row.remedy(params);
}

const sentence = (text) => text[0].toUpperCase() + text.slice(1);

/**
 * `{what, why, fix, example}` for a row. A `fix` that restates the remedy is a function of it
 * and of a sentence-case helper, so the explanation and the finding cannot say two things.
 */
function explained(row) {
  const { what, why, fix, example } = row.explain;
  return { what, why, fix: typeof fix === 'function' ? fix(row.remedy, sentence) : fix, example };
}

/** The explain entry of every status in the table, keyed by code. */
export function explainEntries() {
  return Object.fromEntries([...FINDING_ROWS].map(([status, row]) => [status, explained(row)]));
}
