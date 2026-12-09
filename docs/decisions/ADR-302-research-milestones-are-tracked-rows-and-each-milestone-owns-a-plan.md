---
simt-affects: ["templates/plan/tracker.json", "src/plan/config.mjs", "src/plan/template.mjs", "src/plan/parser.mjs", "src/plan/author.mjs", "src/plan/index.mjs", "src/commands/plan.mjs", "src/commands/spec.mjs", "test/template.test.mjs", "test/plan-parser.test.mjs", "test/plan-author.test.mjs"]
---

# ADR-302 — Research milestones are tracked rows; each milestone owns a plan

Status: accepted · 2026-12-09

## Context

ADR-128 made a research document a plan the tracker reads, and every research
document since has been a slice tracker. That shape fits a small investigation,
but a large research programme is not a list of implementable steps: it is a
list of outcomes — a feature, a benchmark, a test suite, a probe, or further
research conditioned on an earlier result — and each outcome needs its own
plan before anyone can slice it. Written as slices, the programme and its
implementation interleave in one table, dependencies cross the abstraction
levels, and the document grows past what one tracker can hold.

The engine already tracks any table with a recognized id header and a state
column. Nothing about a milestone row needs new machinery: states,
dependencies, `plan next`, lint and archive all apply unchanged. What was
missing is the vocabulary (a `Milestone` id header, a `Plan` column naming the
plan that implements a milestone) and a document shape that scaffolds it.

## Ruling

1. **A directory declares the document shape it scaffolds.** `directories[].shape`
   is `slices` (the default when omitted) or `milestones`. The delivered template
   declares `milestones` for the research directory; plans and reviews stay
   `slices`. Shape is data in the template, not a kind hardcoded in the engine
   (ADR-013).
2. **A milestone is a tracked row, not prose.** `milestone` joins the id headers,
   so a `| Milestone | … | State |` table parses, lints, selects and archives
   exactly like a slice table. A ready milestone's next action is to author its
   plan; the milestone closes when that plan's work is done.
3. **The `Plan` column links a milestone to its plan.** It is an optional metadata
   column like Files or Priority: the cell names the plan document (`plan 0019`),
   and the engine carries it without validating it. A template written before
   this column existed compiles unchanged — the key is optional in the compiler.
4. **`plan new` scaffolds the directory's shape, and flags override it.**
   `--slices` forces the slice tracker (small research keeps its direct slices);
   `--milestones` forces the milestone shape in any directory. The two together
   are a usage error. Existing documents are never rewritten: a slice table in a
   research document still parses and selects as before.
5. **A milestone's kind rides the Tier column.** `feature`, `benchmark`, `test`,
   `probe`, `research` are tier tags, so `plan next --tier benchmark` filters
   milestones by kind with the mechanism that already exists. Conditional work
   is written in the milestone's section (`if <condition> then … else …`); the
   condition is prose the agent reads, not a branch the engine evaluates.

## Consequences

- The research → plan → slice chain is legible from the tracker alone: a
  milestone row names its plan, and the plan's rows carry the implementation.
- `plan next` can return a milestone. Its section says what the plan must
  achieve; the agent authors the plan with `plan new --kind plans` rather than
  starting a worktree on the milestone itself.
- Repositories with custom templates keep their behavior: shape defaults to
  `slices`, and the Plan column is absent until they declare it.
- A milestone that turns out to be small may be worked as a slice row directly;
  the shape is a scaffold, not a cage.