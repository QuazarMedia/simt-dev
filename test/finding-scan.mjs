// What the producers of findings spell out, read from their source.
//
// A status that ships without a row in the finding table is a status nobody classified, so the
// scan reads the modules `check` takes findings from and `doctor` takes ids from, and the tests
// that use it fail when one has no row. Shared by the explain and the registry tests so the two
// cannot scan different sets.

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Every module `check` reads findings from. Not all of src/: the same words
// appear in other commands wearing other meanings (`compare` reports drift, the
// marker parser returns an internal ok), and a repo-wide scan would demand
// entries for statuses `check` never emits.
export const CHECK_PIPELINE = [
  // checkCommand, frozenFindings.
  'src/commands/sync.mjs',
  // The version pin and the gate-placement findings `check` and `doctor` both report.
  'src/kernel/installation-findings.mjs',
  // checkTarget(s): the per-file current/drift and every region finding.
  'src/projection/project.mjs',
  // unrunnableGates, the drifted generated fields.
  'src/projection/manifest.mjs',
  // The region parse: malformed reaches check, the ok is internal.
  'src/projection/markers.mjs',
  // Absent/unmanaged/unreadable targets.
  'src/projection/targets.mjs',
  'src/projection/shared.mjs',
  // resolvePacks: every pack-* finding check reports.
  'src/packs.mjs',
  // `pack lint` shares this module, but its bench findings are not check findings.
  'src/packs/manage.mjs',
  // lintDecisions.
  'src/memory/decide.mjs',
  // Declared checkers: file-lines, forbid-regex, forbidden-path, required-file.
  'src/kernel/checks.mjs',
  'src/kernel/graph-checks.mjs',
  'src/kernel/graph-invariants.mjs',
  // The kernel-mode cut.
  'src/kernel/budget.mjs',
  // The base-config findings.
  'src/tsconfig.mjs',
];

// The module that names a status as the second argument of its own `report(file, status, ...)`
// and not as a `status:` property, so the first pattern never sees it.
const POSITIONAL = ['src/toolchain.mjs'];

// The modules whose findings are captured before the rules slot of the `--line` record is
// read: everything `checkTargets` emits.
export const PROJECTION_PHASE = [
  'src/projection/project.mjs',
  'src/projection/markers.mjs',
  'src/projection/targets.mjs',
  'src/projection/shared.mjs',
  'src/kernel/budget.mjs',
  'src/tsconfig.mjs',
  'src/toolchain.mjs',
];

// Statuses the scan meets that are not check findings, and why each is exempt.
// `ok` is the marker parser's internal "the region parsed", mapped to
// current/drift downstream. The pack-bench trio are `pack lint` findings from
// the module `pack lint` shares with check — reported there, never here.
export const NOT_CHECK_FINDINGS = new Set([
  'ok',
  'pack-bench-invalid',
  'pack-bench-stale',
  'pack-bench-unmeasured',
]);

// Statuses another command reports and that carry an `explain` entry of their own: the legacy
// `lintDecisions` pair has no caller, and `pack-migrate-refused` is `pack migrate` refusing a
// change. None reaches the gate's exit code, so none needs a weight.
export const EXPLAIN_ONLY = new Set([
  'invalid-decision-frontmatter',
  'duplicate-decision-id',
  'pack-migrate-refused',
]);

// Every id `doctor` can report that `check` does not already emit as a status. The ids its own
// code writes are `id:` literals; the decision ones arrive as the `code` of an authority or
// catalog finding, and those modules spell each code once as a quoted string.
export const DOCTOR_SOURCES = ['src/commands/doctor.mjs', 'src/commands/doctor-decisions.mjs'];
export const DECISION_SOURCES = ['src/decisions/authority.mjs', 'src/decisions/authority-graph.mjs', 'src/decisions/catalog.mjs'];

export function emittedStatuses(text, positional = false) {
  // One logical line: gateCwdFindings builds its status across three lines.
  const flat = text.replace(/\s+/g, ' ');
  const found = new Set();
  for (const m of flat.matchAll(/status:\s*'([a-z0-9-]+)'/g)) found.add(m[1]);
  for (const m of flat.matchAll(/status:[^'"]*\?\s*'([a-z0-9-]+)'\s*:\s*'([a-z0-9-]+)'/g)) {
    found.add(m[1]);
    found.add(m[2]);
  }
  if (positional) for (const m of flat.matchAll(/\breport\(\s*[A-Za-z_]+,\s*'([a-z0-9-]+)'/g)) found.add(m[1]);
  return found;
}

async function read(file) {
  return readFile(resolve(ROOT, file), 'utf8');
}

/** Every status the check pipeline can emit, from the `status:` literals of its modules. */
export async function producedStatuses(files = [...CHECK_PIPELINE, ...POSITIONAL]) {
  const emitted = new Set();
  for (const file of files) {
    for (const code of emittedStatuses(await read(file), POSITIONAL.includes(file))) emitted.add(code);
  }
  return [...emitted].filter((code) => !NOT_CHECK_FINDINGS.has(code)).sort();
}

/** Every id `doctor` can report: its own `id:` literals and the decision codes it relays. */
export async function producedDoctorIds() {
  const found = new Set();
  const flat = async (file) => (await read(file)).replace(/\s+/g, ' ');
  for (const file of DOCTOR_SOURCES) {
    for (const m of (await flat(file)).matchAll(/\bid:\s*'([a-z0-9-]+)'/g)) found.add(m[1]);
  }
  for (const file of DECISION_SOURCES) {
    for (const m of (await flat(file)).matchAll(/'((?:decision|prose)-[a-z-]+)'/g)) found.add(m[1]);
  }
  return [...found].sort();
}

/** The statuses and ids among `codes` that `has` does not hold a row for. */
export const withoutRow = (codes, has) => codes.filter((code) => !has(code));
