---
simt-affects: ["src/util/gates.mjs", "src/hooks/task.mjs", "src/watch/runner.mjs", "src/testing/focused-ledger.mjs", "src/hooks/focused-push.mjs", "test/gate-kind.test.mjs"]
simt-supersedes: []
---

# ADR-312 — a gate run has one kind, whoever writes the line

Status: accepted · 2026-12-10

## Context

Every ledger line and `gate.started` event carries a `kind`, and `hasTestEvidence` reads
`kind: 'test'` as proof that the suite ran. Two writers each kept a private copy of the rule
that picks it, the hook dispatcher and the watch loop, and the pre-commit skip matches their
lines by a digest that includes the kind. The copies agreed by accident. The rule itself was
uneven: `lint` and `format` were labelled by what they check, `typecheck` by how it is
dispatched (`script`), and the secret scan hard-coded `builtin` beside a call that would have
produced the same word. The focused path built its own `gate.started` event by hand, and
`simt gate` wrote only the finished half of the pair.

## Ruling

1. **One function picks the kind** (`gateRunKind`). The dispatcher, the watch loop and the
   built-in gate call it; none keeps a copy.
2. **A gate that checks something is labelled by what it checks:** `test`, `lint`, `format`
   and `typecheck`; `coverage` is `test`, because the suite ran under it. Every other gate is
   labelled by how it is dispatched: `command`, `script`, `staged` or `builtin`. A gate with no
   resolved definition is labelled by its name.
3. **A scoped id is not a category.** `test@go` is `command`, never `test`. A passing `test`
   line from any gate identity satisfies the push skip, so a green scope would otherwise earn
   the skip for a repository whose other suite never ran.
4. **A focused run announces itself the way a full run does.** `startFocusedRun` writes the
   `gate.started` event for the hook and for `simt gate`, keyed on the digest the finished line
   carries.

## Consequences

- `typecheck` lines are recorded as `typecheck`, not `script`. The kind is part of the gate's
  config digest, so the first pre-commit after upgrade runs the typecheck once instead of
  skipping it; nothing is skipped that should have run.
- A focused run that cannot be built (no runner for the selection) has announced itself and
  never finishes, as it already did when the hook fell back to the full suite. A reader pairing
  the two events must tolerate an unmatched start.
