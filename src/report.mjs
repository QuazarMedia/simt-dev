// One report for the lints, and the one table that says when each of them fails.
//
// `graph lint`, `plan lint`, `decide lint` and `conf lint` each grew a private report: lists of
// strings, records with a `message`, records with a `detail`, a list called `problems`. A
// caller that wanted to treat two of them alike wrote the translation itself, and a new rule
// meant editing the producer, the renderer and the explanation separately. The shape here is
// the one every lint's findings are now read in, whatever else the command keeps in its
// document for the readers that already depend on it.
//
// `detail` is the sentence the command prints for the finding, so a consumer that read the old
// strings reads the same text. `subject` names what the sentence is about (a skill, a file, a
// slice, the registry) so a tool can group or filter without parsing it.

import { EXIT, emit, emitJson, isJson } from './output/index.mjs';

/** Worst first: `info` is advice, `warning` is something to look at, `error` fails the gate. */
export const SEVERITIES = Object.freeze(['error', 'warning', 'info']);

/**
 * What each lint answers when it fails.
 *
 * The exit is part of each command's contract (`docs/reference/exit-codes.md`): the registry
 * lint exits 4 because the registry is what is wrong, the tracker and decision lints exit 1
 * because a gate failed, and the configuration lint exits 3 because the manifest is the thing
 * that does not resolve. Unifying them would turn a registry error into a "gate failed" for
 * every CI step that tells the two apart, so the table keeps one entry per command and a
 * lint that is added states its own.
 *
 * `strictFailsOnWarning` is `plan lint --strict`: a warning is a failure. `graph lint --strict`
 * means something narrower (an unmeasured source fails, ADR-323 ruling 4) and the command
 * says so by adding the error findings it names; a warning it leaves as a warning.
 */
export const REPORT_CONTRACTS = Object.freeze({
  'graph lint': Object.freeze({ failure: EXIT.REGISTRY, strictFailsOnWarning: false }),
  'plan lint': Object.freeze({ failure: EXIT.FAIL, strictFailsOnWarning: true }),
  'decide lint': Object.freeze({ failure: EXIT.FAIL, strictFailsOnWarning: false }),
  'conf lint': Object.freeze({ failure: EXIT.CONFIG, strictFailsOnWarning: false }),
});

/**
 * A finding in the shared shape. Anything a command carries beyond it (a line number, a
 * slice id) rides along as an extra key and survives untouched.
 */
export function finding({ code, severity = 'error', subject = null, detail, remedy = null, ...extra }) {
  if (typeof code !== 'string' || code === '') throw new TypeError('a finding needs a code');
  if (!SEVERITIES.includes(severity)) throw new TypeError(`finding ${code}: unknown severity "${severity}"`);
  if (typeof detail !== 'string') throw new TypeError(`finding ${code}: detail must be a string`);
  return { code, severity, subject, detail, remedy, ...extra };
}

/**
 * The shared fields added to a record a command already emits, keeping every key it had.
 *
 * `subject` and `detail` are what the record's own fields already say, so the existing keys
 * are not renamed and a reader of the old shape sees exactly what it saw. A record with no
 * remedy gets an explicit `remedy: null`, because the shared shape has the key.
 */
export function widen(record, { subject, detail }) {
  return { ...record, subject: subject ?? null, detail, remedy: record.remedy ?? null };
}

/** The sentences of one severity, in the order the findings were produced. */
export function detailsOf(findings, severity) {
  return findings.filter((entry) => entry.severity === severity).map((entry) => entry.detail);
}

/**
 * Whether a lint passed, and the exit it answers with.
 *
 * @param {{command: string, findings: {severity: string}[], strict?: boolean}} input
 * @returns {{ok: boolean, exit: number, errors: number, warnings: number}}
 */
export function verdict({ command, findings, strict = false }) {
  const contract = REPORT_CONTRACTS[command];
  if (contract === undefined) throw new RangeError(`${command} has no entry in REPORT_CONTRACTS`);
  const errors = findings.filter((entry) => entry.severity === 'error').length;
  const warnings = findings.filter((entry) => entry.severity === 'warning').length;
  const failing = errors > 0 || (strict && contract.strictFailsOnWarning && warnings > 0);
  return { ok: !failing, exit: failing ? contract.failure : EXIT.OK, errors, warnings };
}

/**
 * Print a lint's report and return its exit code.
 *
 * `payload` is what the command's JSON document carries besides the verdict and the findings;
 * it holds the keys that existed before the shared shape, so a consumer that reads them
 * keeps working. `render` produces the text report from the verdict, and may return nothing
 * when it reported through `fail` itself.
 *
 * @param {object} input
 * @param {string} input.command a key of `REPORT_CONTRACTS`
 * @param {object[]} input.findings
 * @param {boolean} [input.strict]
 * @param {object} input.flags
 * @param {object} [input.payload]
 * @param {(verdict: {ok: boolean, exit: number, errors: number, warnings: number}) => (string|void)} input.render
 * @returns {number}
 */
export function emitReport({ command, findings, strict = false, flags, payload = {}, render }) {
  const result = verdict({ command, findings, strict });
  if (isJson(flags)) {
    emitJson({ ok: result.ok, ...payload, findings });
    return result.exit;
  }
  const text = render(result);
  if (typeof text === 'string') emit(text);
  return result.exit;
}

/**
 * Run a table of rules over a context and return the findings, in table order.
 *
 * A rule is `{code, severity, subject, check, halts?}`. `subject` names the kind of thing it
 * looks at and decides how often it runs: `scopes[subject].each(context)` lists the things
 * as `[item, label]` pairs and `check(item, context, label)` answers with the sentences it
 * found (a string, or `{detail, subject?, remedy?}` when one rule speaks about several
 * things). Consecutive rules of one subject form a run that visits each thing once and
 * applies every rule of the run to it, because a reader scanning the report for one skill
 * wants its findings together. A rule that is `halts` ends the whole run when it finds
 * anything: the checks after it assume what it verified.
 *
 * Adding a lint is adding a row. The row's `code` is registered for `simt explain`.
 *
 * @param {{code: string, severity: string, subject: string, check: Function, halts?: boolean}[]} rules
 * @param {object} context
 * @param {Record<string, {each: (context: object) => [unknown, string][]}>} scopes
 */
export function runRules(rules, context, scopes) {
  const findings = [];
  let start = 0;
  while (start < rules.length) {
    const kind = rules[start].subject;
    let end = start;
    while (end < rules.length && rules[end].subject === kind) end += 1;
    const scope = scopes[kind];
    if (scope === undefined) throw new RangeError(`no scope for rules about "${kind}"`);
    for (const [item, label] of scope.each(context)) {
      for (const rule of rules.slice(start, end)) {
        const produced = [].concat(rule.check(item, context, label) ?? []).map((entry) => {
          const spoken = typeof entry === 'string' ? { detail: entry } : entry;
          return finding({
            code: rule.code,
            severity: spoken.severity ?? rule.severity,
            subject: spoken.subject ?? label,
            detail: spoken.detail,
            remedy: spoken.remedy ?? null,
          });
        });
        findings.push(...produced);
        if (rule.halts === true && produced.length > 0) return findings;
      }
    }
    start = end;
  }
  return findings;
}
