---
simt-affects: ["templates/plan/tracker.json", "src/plan/template.mjs", "src/plan/parser.mjs", "src/plan/graph.mjs", "src/plan/index.mjs", "src/plan/archive.mjs", "src/plan/doc-status.mjs", "src/commands/slice-shared.mjs", "src/commands/slice-continuation.mjs", "src/coordination/local-tracker.mjs", "test/plan-postponed.test.mjs"]
simt-supersedes: []
---

# ADR-338 — A postponed slice is owed, but nothing waits on it

Status: accepted · 2026-12-22

## Context

A tracker had no way to say that a slice still has to be done but not now. `Queued` kept
`plan next` handing it out, `Blocked` claimed it could not proceed and held back everything
that depended on it, and `Complete` claimed work that had not happened.

## Rulings

1. **`Postponed` is a tracker state, carried by the `postponed` role.** The delivered template
   adds it between `Blocked` and `To review`. It does not satisfy.
2. **Nothing waits on it.** A slice that depends on a postponed slice is ready as if that
   dependency were not there, in `plan next`, `plan batch`, `plan graph`, `slice start`,
   `slice resume` and `work schedule`. The postponed slice itself is never ready and is never
   dispatched.
3. **It is not done.** Progress counts it in the total and not in `done`, and `plan archive`
   refuses it as an unfinished row, wherever a template lists the state.
4. **Starting it needs no override.** `slice start` on a postponed slice is the decision that
   the time has come.
5. **A document status follows (narrows ADR-334 ruling 1).** A document whose rows are all
   complete or postponed, with at least one postponed, is `postponed`. A postponed row beside
   queued rows does not make a document in progress. `Blocked` still outranks both.

## Consequences

- A dependency that is real rather than a matter of order must be `Blocked`, not
  `Postponed`: the dependent will be handed out without it.
- A repository that declares its own `states` list under `plans` in `simt.json` does not get
  `Postponed` until it adds the state, with `"role": "postponed"`.
