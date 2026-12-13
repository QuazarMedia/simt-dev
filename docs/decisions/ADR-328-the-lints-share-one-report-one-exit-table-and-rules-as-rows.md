---
simt-affects: ["src/report.mjs", "src/graph/rules.mjs", "src/graph/load.mjs", "src/graph/sources.mjs", "src/graph/spec.mjs", "src/graph/speccheck.mjs", "src/commands/graph.mjs", "src/commands/plan.mjs", "src/plan/lint.mjs", "src/commands/decide.mjs", "src/commands/conf.mjs", "src/explain.mjs", "test/lint-report.test.mjs"]
simt-supersedes: []
---

# ADR-328 — The lints share one report, one exit table, and rules as rows

Status: accepted · 2026-12-13

## Context

`graph lint`, `plan lint`, `decide lint` and `conf lint` each built a report of its own. The
registry lint returned two lists of sentences; the tracker lint returned records with a
`message`; the decision lint returned records with a `detail` and a `status`; the
configuration lint returned a list called `problems`. A tool that wanted to treat two of them
alike wrote the translation itself, a finding in the registry lint had no code at all, so
`simt explain` could not say what one meant, and each command decided its own exit in its own
function.

The registry lint's rules were one 355-line function whose checks were interleaved with the
loops that fed them. A new rule meant finding the right loop, adding a push, and remembering
that a lint rule needs an explanation, a test and an exit.

The contracts that already hold, and that this record leaves as they are:

- ADR-070: every `--json` document carries `schemaVersion`; `graph lint` is among the
  commands it names.
- ADR-014 ruling 4: an absent workspace is a warning that exits 0, a wrong one a failure.
- ADR-061: the registry is workspace data, and a skill with no source is refused.
- ADR-069: the conformance lint's errors fail the exit code and its recommendations warn.
- ADR-202: identity is a digest, and a byte-only registry is a migration warning.
- ADR-323: `verified` means every declared source, `--strict` makes an unmeasured source an
  error, and a registry that is not shaped like one exits 4 in text and in `--json`.
- ADR-314: `plan lint` reports `unknown-dependency`.
- `docs/reference/exit-codes.md`: 4 is an invalid skill registry, 3 a manifest that is
  missing or invalid, 1 a gate that failed.

No record pins `plan lint`'s, `decide lint`'s or `conf lint`'s exit code; the table those
meanings come from is the reference page above.

## Rulings

1. **A finding has one shape.** `{code, severity, subject, detail, remedy}`. `severity` is
   `error`, `warning` or `info`. `detail` is the sentence the command prints for the finding,
   so a reader of the old strings reads the same text; `subject` names what the sentence is
   about (a skill, a file, a slice, the registry), so a tool can group or filter without
   parsing it; `remedy` is a command or an edit, or `null` where the sentence already carries
   it. A command may carry more keys on its findings (a line number, a slice id) and keeps
   them.
2. **One table says when each lint fails.** `REPORT_CONTRACTS` in the report module maps a
   command to the exit it answers with when a finding is an error, and `emitReport` is the
   one function that turns findings into the exit and the document. The entries are the ones
   each command already had: `graph lint` 4 (`EXIT.REGISTRY`), `plan lint` 1, `decide lint`
   1 (`EXIT.FAIL`), `conf lint` 3 (`EXIT.CONFIG`). **No exit code is unified.** A registry
   error is not "a gate failed" to a CI step that tells the two apart, and the reference page
   names the meanings.
3. **`--strict` keeps the meaning each command gave it.** `plan lint --strict` fails on a
   warning, and the table says so with `strictFailsOnWarning`. `graph lint --strict` stays
   ADR-323 ruling 4: the command adds one `source-unmeasured` error per source nobody
   measured, and a warning it leaves a warning. `decide lint` and `conf lint` take no
   `--strict`.
4. **The keys the lints emitted stay, and the shared ones are added beside them.** Nothing is
   renamed or removed.
   - `graph lint --json` gains `findings`, beside `errors` and `warnings`, which remain the
     `detail` of the error and warning findings, in the order they have always had.
   - `plan lint --json` findings gain `subject` and `detail` (`detail` equals `message`).
   - `decide lint --json` findings gain `subject` (`file`, else `key`, else `source`) and
     `remedy: null` where there was no remedy.
   - `conf lint --json` gains `findings`, beside `problems`, which remains the list of
     sentences.
   - The text reports are unchanged, line for line.
5. **Every `graph lint` finding has a code, and every code is explained.** The codes are
   registered in one block of `src/explain.mjs`, and `test/lint-report.test.mjs` fails when a
   code the graph modules can emit has no entry. `conf lint` reuses `decision-config-invalid`,
   `manifest-invalid` and `plan-config-invalid`, which `explain` already describes.
6. **A registry rule is a row.** `{code, severity, subject, check}` in `src/graph/rules.mjs`,
   and a specification rule the same way in `src/graph/spec.mjs`. `runRules` in
   the report module runs a table: rows of one `subject` form a run that visits each skill once
   and applies every row to it, so one skill's findings stay together and in the order a
   reader fixes them, and a row marked `halts` ends the run, because the rows after it assume
   what it verified. The seams are `lintRegistry(registry, vocabulary, {rules})` and
   `checkSkillFindings(input, {rules})`. Adding a rule is adding a row and its explanation.
7. **The functions callers already used keep their return.** `lintRegistry` still returns
   `sync`, `warnings` and `index`, and `checkSkill` still returns `{errors, warnings}`; each
   gains `findings` or has a findings-returning sibling. `lintSourcesOnDisk` and `lintSpec`
   gain `findings` beside their lists.

## Consequences

- A consumer that reads `findings` can treat the four lints alike; one that reads the old keys
  is unaffected. The additions are what a release note must name: `findings` on `graph lint`
  and `conf lint`, `subject` and `detail` on `plan lint` findings, `subject` and `remedy` on
  `decide lint` findings. No exit code, text line or existing key changes.
- Several sentences share one code: `skill-field-missing` is a skill that lacks a summary, a
  capability, a stack, keywords or a source. A caller that needs the distinction
  reads `detail`; splitting them would be a second table of codes to keep in step with the
  first.
- A graph-lint code is stable. A rule that moves between rows keeps its code.
- `src/graph/load.mjs` no longer holds the rules, so it is the loader and nothing else.

## Rejected

- **Unify the four exit codes.** It is the tidiest table and it breaks every gate that tells a
  registry error from a failed gate.
- **Rename `message` to `detail` in `plan lint`, or `problems` to `findings` in `conf lint`.**
  A rename is a breaking change to a contract that has no reason to break.
- **A code only in the text report.** A code a tool cannot read in `--json` is a code only a
  person can use.
- **A list of codes kept apart from the rules.** The row carries its code, and the test
  compares the rows to the explanations, so there is no second list to forget.
- **`pack lint` in the table.** It reports findings of its own in a different shape and is
  experimental (ADR-208); it takes its place when it is no longer.
- **Codes for `plan lint`'s twelve findings and the rest of `decide lint`'s in this record.**
  They are their own surface and `explain` does not yet describe them; they are not made worse
  by this record and are left for their own.
