---
simt-affects: ["src/projection/manifest.mjs", "src/kernel/checks.mjs", "src/agenthooks/post.mjs", "src/projection/conflicts.mjs", "src/explain.mjs", "src/gates/index.mjs", "src/commands/init-render.mjs", "rules/core.md", "rules/stacks/connectiq.md", "test/checks.test.mjs", "test/init.test.mjs", "test/conflicts.test.mjs", "test/agenthooks-delivery.test.mjs"]
simt-supersedes: [{ adr: "ADR-005", kind: "superseded" }]
---

# ADR-300 — The default file-length review trigger is 800; the hard ceiling stays at 1000

Status: accepted · 2026-12-08 · supersedes ADR-005

## Context

ADR-005 set the two tiers at 400 lines and 1000 lines, and the repositories that adopted
the tool have since declared their own numbers under `limits.fileLines`. The tool's default
lagged behind them: this repository declares a review trigger of 800, while the number
`simt init` writes for a new repository was still the one ADR-005 picked.

The trigger's job is to start a review, not to fail a gate. At 400 it fires on ordinary
growing modules — files that are still cohesive and nowhere near the ceiling — so the
warning reads as noise and gets ignored, which is the opposite of what a trigger is for.
The ceiling has never been in question: 1000 is where a file must already have been split.

## Ruling

1. **The default review trigger is 800 lines.** `simt init` writes
   `limits.fileLines.warn: 800` for a new repository, and `simt check` falls back to 800
   when a manifest has not named the tier. Crossing it requires a stated reason to keep
   the file whole; it never fails the gate on its own.
2. **The hard ceiling stays at 1000 lines.** The error tier is unchanged: past it the file
   must be split along the nearest cohesive boundary, and the check fails.
3. **Generated files remain exempt.** The paths a repository declares in
   `limits.fileLines.exclude` are untouched by this record, and the hook still mutes a
   generated file whose generator it names.
4. **A repository overrides the tiers in its own manifest.** `limits.fileLines.warn` and
   `limits.fileLines.error` are repository-owned keys, and `simt init` never weakens a
   manifest that already declares them: a repository that kept 400 keeps 400.

## Consequences

- The post-edit hook keeps its three tiers. At the defaults the warn tier and the review
  tier share the number 800, so the warn branch only fires for a repository that lowers
  the review tier below its warn tier. That is accepted: the branch stays for the
  repositories that need it, and the message names the tier that fired.
- The projected rule text, the explanations `simt explain` prints, and the conflict
  probe's canonical sentence all carry 800 now, and the probe cites this record.
- Comments and tests that quote the old 400 trigger are history: they record what the
  ruling was when they were written, and they are not edited to match a new number.
- Moving the ceiling is a new record, not an edit to this one: the ceiling is the tier
  that has never moved, and a record that moves it has to say what moved.
