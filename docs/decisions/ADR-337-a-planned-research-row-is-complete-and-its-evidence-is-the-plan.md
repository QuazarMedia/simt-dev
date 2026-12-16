---
simt-affects: ["templates/plan/tracker.json", "src/plan/config.mjs", "src/plan/template.mjs", "src/plan/parser.mjs", "src/plan/writer.mjs", "src/plan/lint.mjs", "src/plan/author.mjs", "src/commands/plan.mjs", "src/commands/spec.mjs", "src/commands/help.mjs", "src/mcp/tools-facts.mjs", "test/plan-planned.test.mjs", "test/plan.test.mjs"]
simt-supersedes: []
---

# ADR-337 — A Planned research row is complete, and its evidence is the plan

Status: accepted · 2026-12-16

## Context

ADR-302 made a research milestone a tracked row and gave it a `Plan` column naming the plan
that implements it. It ruled that the engine carries that column without validating it, and it
left a milestone with only the states a slice has: a milestone whose plan had been written
was either still `Queued`, which kept `plan next` returning it, or marked `Complete`, which
claimed the outcome was delivered when only the plan existed. Neither was true, and nothing
tied the row to the plan that justified closing it.

## Rulings

1. **`Planned` is a tracker state, and it satisfies.** The delivered template adds
   `Planned` between `Fixed` and `Accepted`. It counts as complete: a row that depends on a
   Planned row becomes ready, progress counts it done, and a document whose rows all satisfy
   derives complete (ADR-334).
2. **A state may be scoped to document kinds.** A state takes an optional `kinds` list of
   directory kinds it may be written in; a state without `kinds` is valid everywhere. The
   delivered template scopes `Planned` to `research`. A kind that no directory declares is
   not an error, so a repository that drops the research directory still compiles. The
   engine never names `research` (ADR-013, ADR-128); the scoping is template data.
3. **`plan done --state planned --plan <document>` writes it, and the plan is the evidence.**
   `--plan` names a tracked document as `<word> <number>` (for example `plan 7`) or as
   `plan list` prints it, with or without `.md`, or as a path. The writer records that
   document's repository-relative path in the row's evidence column, and in a blank `Plan`
   column. A path is used because `plan archive` rewrites exact repository paths when a
   plan moves (ADR-335), so the evidence stays true after the plan is archived. The command
   is refused when `--plan` is missing, when it names no tracked document or several, when it
   names the row's own document, when the table has neither an evidence nor a `Plan` column,
   when `--plan` is given with any other state, and when Planned (or any `kinds`-scoped
   state) is written in a document of another kind.
4. **`plan lint` checks Planned rows.** `state-outside-kind` is an error for a row in a state
   scoped to other kinds. `planned-without-plan` is an error for a Planned row whose `Plan`
   or evidence cell names no tracked document other than its own, by repository path, by
   file name (including after a directory in a relative Markdown link), or as
   `<word> <number>`. A Planned row skips the generic `missing-evidence` warning, which this
   check replaces.
5. **ADR-302's ruling 3 is narrowed, not replaced.** The `Plan` column is still carried
   without validation for every other row. Only a Planned row's plan is validated.
6. **The scaffold says so.** `plan new --kind research` writes a milestone scaffold that
   tells the reader to run `simt plan done M1 --state planned --plan <document> --yes` once
   the plan exists. It is not shown for a milestone scaffold forced into another directory.
   The MCP `plan_done` preview takes a `plan` input.

## Consequences

- A research milestone closes when its plan exists, and the plan file is the proof; the
  outcome's own delivery is tracked by the plan's rows.
- A repository that sets nothing gets Planned with the delivered template. A repository that
  declares its own `states` list under `plans` in `simt.json` does not get Planned until it
  adds the state, with `kinds`, itself. Its documents are otherwise unchanged.
- A repository with an existing Planned-less research document keeps parsing and selecting
  as before; lint reports a Planned row only when one is written.
