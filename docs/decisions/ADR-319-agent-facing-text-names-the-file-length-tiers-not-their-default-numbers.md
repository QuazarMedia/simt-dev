---
simt-affects: ["src/kernel/checks.mjs", "src/explain.mjs", "src/projection/conflicts.mjs", "rules/core.md", "rules/stacks/connectiq.md", "docs/reference/findings.md", "test/checks.test.mjs"]
simt-supersedes: []
---

# ADR-319 — Agent-facing text names the file-length tiers, not their default numbers

Status: accepted · 2026-12-13

## Context

ADR-300 set the defaults at 800 and 1000 lines and ruled that a repository overrides them
under `limits.fileLines`. Its consequences then said the projected rule text, the
explanations `simt explain` prints and the conflict probe's canonical sentence "all carry 800
now". That put a default into text the reader treats as the repository's own number.

The projected line is the same bytes in every adopted repository. A repository that declared
400 and 600 was told that 800 lines warns and 1000 fails, which is false for it, and no
wording of one fixed sentence can be right for every repository unless it stops stating the
number. The numbers a reader can rely on are the ones in its own `simt.json`, which
`simt init` writes there, and the ones `simt check` prints when a file crosses them.

## Rulings

1. **Text addressed to the reader names the tiers and where they are set, and no count.** The
   projected `Enforced:` line, the rule line it replaces, the stack rule that restates it,
   the `simt explain` entries for `FILE-LINES` and `FILE-LINES-WARN`, the generated
   finding-code page and the conflict probe's canonical sentence name `limits.fileLines.warn`
   (the review trigger) and `limits.fileLines.error` (the hard ceiling) and say both are set
   in `simt.json`.
2. **A number the check read from the repository stays.** A finding's detail
   (`1043 lines, over the ceiling of 1000`) and the post-edit hook's message state the
   threshold in force, because they read it from the manifest.
3. **ADR-300's rulings are unchanged.** The defaults are still 800 and 1000, `simt init` still
   writes them, and a repository still overrides either. This record replaces only the
   consequence of ADR-300 that put the default into reader-facing text.

## Consequences

- Invalidates the projected `Enforced:` line for the file-length rule. Every adopted
  repository's region changes by that one line, so `simt check` reports the region stale until
  `simt sync --yes` runs there, as it does for any change to shipped rule text.
- A repository's agent that wants the numbers reads `limits.fileLines` in `simt.json`, or runs
  `simt check` and reads the threshold it names.
- Tests and comments that quote the defaults as defaults are unaffected; the defaults are
  still the tool's.

## Rejected

- **Render the repository's own numbers into the region.** The region would then depend on a
  manifest key, so every edit to `limits.fileLines` would read as drift in a file nobody
  edited, and the region would differ between repositories that otherwise share their rules.
- **Keep the numbers and add "by default".** The reader still comes away holding 800 and 1000,
  which is the mistake this record corrects.
- **Edit ADR-300.** Its rulings stand; only one consequence is replaced, and a ruling is
  amended by a record that says so.
