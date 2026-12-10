// The two facts every gate line records, and the bound one gate may take. The dispatcher
// kept them inline until its own line ceiling forced the split (plan 0010, PT06); both
// the focused paths and the full-suite path need them.

/** The default bound on one gate, in seconds: an unreadable declaration must not be the
 *  quiet way to remove the ceiling. `gates.timeout` raises or removes it per repository. */
const DEFAULT_GATE_TIMEOUT_SECONDS = 600;

/**
 * What ran the gate, recorded beside the result. Two runs of one command on one tree
 * are only the same evidence when the toolchain that produced them is the same; the
 * node runtime and the package manager are the two facts this tool selects.
 */
export function toolchainIdentity(runner) {
  return { node: process.version, platform: process.platform, arch: process.arch, ...(runner === null ? {} : { runner }) };
}

/**
 * The bound for one gate, in milliseconds. A number applies to every gate; a map applies
 * per name, the shape `gates.cwd` already has. A value that is neither a positive whole
 * number of seconds nor 0 falls back to the default rather than removing the bound: an
 * unreadable declaration must not be the quiet way to disable the ceiling.
 */
export function gateTimeoutMs(declared, name) {
  const value = declared !== null && typeof declared === 'object' ? declared[name] : declared;
  if (value === 0) return 0;
  if (Number.isInteger(value) && value > 0) return value * 1000;
  return DEFAULT_GATE_TIMEOUT_SECONDS * 1000;
}

/**
 * The gates whose ledger `kind` names what they check, not how they are dispatched.
 * `coverage` is a test run with a bar on top: the suite ran, so it reads as `test`.
 */
const CATEGORY_BY_GATE = new Map([
  ['test', 'test'],
  ['coverage', 'test'],
  ['lint', 'lint'],
  ['format', 'format'],
  ['typecheck', 'typecheck'],
]);

/**
 * The `kind` a gate's ledger line and `gate.started` event carry.
 *
 * One function, because the hook dispatcher and the watch loop each write lines for the
 * same gate and the pre-commit skip matches them by a digest that includes the kind: two
 * spellings of one gate's kind meant a watch pass could never satisfy the hook that reads it.
 *
 * Only the unscoped gate names are categories. A scoped id (`test@go`) falls through to the
 * dispatch kind (`command`) on purpose: `hasTestEvidence` accepts a passing `test` line from
 * ANY gate identity, so labelling one scope `test` would let a green Go suite earn the push
 * skip for a repository whose Node suite never ran.
 *
 * @param {string} name the gate id as declared
 * @param {{kind?: string}|null|undefined} gate the resolved gate, when there is one
 * @returns {string}
 */
export function gateRunKind(name, gate) {
  return CATEGORY_BY_GATE.get(name) ?? gate?.kind ?? name;
}
