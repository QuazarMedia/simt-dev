---
simt-affects: ["src/kernel/finding-registry.mjs", "src/kernel/finding-rows.mjs", "src/kernel/finding-rows/checkers.mjs", "src/kernel/finding-rows/projection.mjs", "src/kernel/finding-rows/installation.mjs", "src/kernel/finding-rows/decisions.mjs", "src/kernel/finding-rows/doctor.mjs", "src/explain.mjs", "src/commands/sync.mjs", "src/commands/doctor.mjs", "src/commands/doctor-decisions.mjs", "src/kernel/graph-invariants.mjs", "src/kernel/installation-findings.mjs", "test/finding-registry.test.mjs", "test/finding-scan.mjs", "test/explain.test.mjs"]
simt-supersedes: []
---

# ADR-332 — one finding table classifies every status; weight, severity, slot, remedy and explanation are its columns

Status: accepted · 2026-12-13

## Context

Whether a finding fails the gate was answered in five places, and nothing made them agree.
`CHECK_NON_BLOCKING` in `sync.mjs` held fifteen statuses by hand, built from a second list of four
graph advisories and a one-status decision constant; the hub statuses were assembled as
`` `hub-fan${side}-warn` `` so no scan could see them; `doctor` wrote seventeen `severity:` literals
and a ternary over the same set; the `--line` record counted gates with the two statuses its
producer happened to build, and derived `rulesOk` from the set; and `explain` held a hand-written
row per status in a file of its own, restating what the producers printed. A status added to one
place and forgotten in another was a status that blocked in the gate and warned in `doctor`, or
that `check` emitted and `explain` had never heard of. The last was already true: `check` emits
`mismatched`, `undeclared`, `unfloored` and `contradiction` (ADR-029) and no row explained any of
them, because the scan that guarded the table read `status:` properties and these four are the
second argument of a `report(file, status, ...)` call.

ADR-330 left this open on purpose. Its ruling 7 put the `doctor` rows at the end of the `explain`
table and guarded them with a scan, and its Rejected list names the single finding registry as
what "a later record settles". This is that record.

The decisions that name the set are ADR-051 (a pointer that a reader needs blocks, and `sync` and
`check` do not share a set), ADR-072 and ADR-083 (the budget findings are advisory), ADR-320
(`check-unbuilt` is advisory), ADR-325 (`lock-unreadable` is blocking) and ADR-330 (`doctor`
severity follows what `check` fails on). Each rules on which statuses block and why, and none of
those rulings changes: where one says `CHECK_NON_BLOCKING`, it now means the advisory rows of the
table below. ADR-029 settles the four toolchain rows. ADR-269 and ADR-310 settle the decision
findings, which carry their own `blocking`. `explain` rows cite ADR-151 for the authority graph;
that record is not in `docs/decisions/`, so its citations are kept as they are and no file is
invented for them.

## Rulings

1. **A status `check` can emit, and an id `doctor` can report, is one row of the finding table.**
   The rows are data modules under `src/kernel/finding-rows/`, grouped by who emits them
   (checkers and graph limits, the projection phase, the installation, the decision sources,
   `doctor` alone). `src/kernel/finding-rows.mjs` merges them and refuses a status that has two
   rows; `src/kernel/finding-registry.mjs` is the one module consumers ask. The table is code in
   a data shape, not a JSON file, because a row carries a remedy function.
2. **A row has up to five columns.** `weight` (`blocking`, `advisory` or `pass`), `severity`
   (`error` or `warning`, for an id only `doctor` reports), `slot` (`rules` or `gates`, the part
   of the `status --line` record the status feeds), `remedy(params)` and `explain` (`what`,
   `why`, `fix`, `example`). A status with no row is not in the table, and a status nobody
   classified blocks: a finding no one decided to ignore must not pass a gate that never judged it.
3. **The weights are composed, not restated.** A checker declares its statuses beside the code
   that emits them (`CHECKERS`), and a graph limit does the same (`GRAPH_POLICIES`). The rows of
   those statuses state no weight, and a row that does is a registry error, because it would be
   a second place to disagree. The advisory statuses at the time of this record are `budget`,
   `budget-cut`, `check-unbuilt`, `dead-export`, `decision-authority-warning`, `file-lines-warn`,
   `graph-coverage-warn`, `hub-fanin-warn`, `hub-fanout-warn`, `inconsistent`, `inert`,
   `manifest-unknown-key`, `optional`, `orphaned` and `pack-unpinned`. `current` is a pass: it is
   neither blocking nor a warning. A test pins the list, so moving a status is an edit to a row
   and to that test, which is the decision made visible.
4. **A decision code's weight is the most a finding of it can be.** The decision sources set
   `blocking` per finding, because the same code blocks in a repository's own records and not in
   the package's. `check` and `doctor` report a decision finding under its own code when it blocks
   and under `decision-authority-warning` when it does not (`decision-config-invalid` is
   reported as `manifest-invalid`), and a finding whose code is advisory never blocks whatever it
   says. A test reads the sources and fails when a site reports an advisory code without
   `blocking: false` or `advisory: true`.
5. **`doctor`'s severity is derived.** An id only `doctor` reports declares its `severity` in its
   row; a status `check` emits takes `error` when it blocks and `warning` otherwise. `doctor`
   writes no severity literal, and a decision finding takes it from ruling 4.
6. **The slot of a status is part of its row.** The three statuses that name a declared gate
   `check` cannot run (`unrunnable`, `gate-cwd-missing`, `gate-cwd-outside`) are the `gates` slot,
   and `gatesNotRun` is the count of findings in it; `unknown-gate-cwd` names no declared gate and
   has no slot. Every status the projection phase emits is the `rules` slot, and a test holds the
   statuses of that phase to it. `rulesOk` is still read where the phase ends and not computed
   over every finding by slot, because `invalid` is also reported by the checker runner and the
   knowledge inputs later, and a projection verdict that turned red for those would change the
   line. A status in the phase with no weight is read as blocking there.
7. **An explanation lives with its status.** `explain.mjs` derives the entry of every status in
   the table and keeps only the codes that belong to no status: the graph-registry lint, the pin
   findings, the hook-policy codes, `pack-migrate-refused` and the two legacy decision-lint codes.
   `simt explain <code>` and `docs/reference/findings.md` carry the same text for the 146 codes
   they carried, byte for byte, and four more.
8. **A remedy two places print is one function.** A row declares `remedy(params)` when more than
   one producer prints it or `explain` restates it, and the producers call `remedyFor`. An
   explanation that restates a remedy is written as a function of it, so the sentence a reader
   sees in `check` and the one `explain` shows cannot differ. Twenty-four statuses carry one,
   twenty-nine producer sites ask for it and twenty-three explanations are written as functions of
   it, and the other remedies stay where they are built, with the data that fills them.
9. **A status or id with no row fails a test.** The scan reads the `status:` properties and the
   positional `report(file, 'status', ...)` calls of the modules `check` takes findings from, and
   the ids and decision codes of `doctor`'s sources. It fails when one has no row, and a second
   test proves it by hiding a row. The three codes that carry an `explain` entry and reach no
   exit code (`invalid-decision-frontmatter`, `duplicate-decision-id`, `pack-migrate-refused`)
   are named as exempt.
10. **The output of `check`, `doctor` and `status --line` does not change.** Text, `--json`, exit
    codes and finding order are byte for byte what they were, checked over eight repositories
    that carry a blocking and an advisory finding of each kind. The one difference is in
    `explain`: `mismatched`, `undeclared`, `unfloored` and `contradiction` now have entries.

## Consequences

- A new status is one row. It cannot ship without its weight, its explanation and, where it feeds
  the line, its slot, and a status that blocks cannot be mistaken for one that does not.
- `sync.mjs` shrinks from 775 to 709 lines, and `explain.mjs` from 903 to 338; the table is
  five modules of 140 to 240 lines and a registry of 126.
- Library code that imported `CHECK_NON_BLOCKING` from `sync.mjs` imports `isBlocking`,
  `isAdvisory` or `advisoryStatuses` from `finding-registry.mjs`. Nothing in the package's public
  entry points exported it.
- Four existing tests pinned the set through `CHECK_NON_BLOCKING` and were rewritten to assert
  the same properties against the registry: `surfaces`, `check-graph-invariants`, `checks` and
  the scans of `explain`. The scans are shared by the registry test and the explain test.
- `docs/reference/findings.md` gains four rows and a new source line when it is regenerated.

## Rejected

- **Let a row restate its weight and check the two agree.** The checker and graph tables are
  where the author of a checker decides whether it blocks, beside the code. Two copies agreeing
  today is not a reason to keep two.
- **Derive a decision code's weight from the finding's own `blocking`.** The finding knows its
  context, and the table is what holds the code to a ceiling it cannot raise; derived from the
  finding alone, a producer that forgot `blocking: false` would turn a warning into a red gate
  with nothing to say it was wrong.
- **Compute `rulesOk` over every finding by slot.** It would change `status --line` for any
  repository whose checker markers or knowledge inputs are defective, which the output rule
  forbids; the positional read keeps what the line has always said.
- **Move all 517 remedies into the table.** Most are built from data only their producer has (a
  path, a count, a gate name) and are read next to the finding they describe. Only a remedy two
  places print, or one `explain` repeats, is a row's.
