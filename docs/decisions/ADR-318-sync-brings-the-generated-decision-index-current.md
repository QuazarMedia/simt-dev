---
simt-affects: ["src/commands/sync.mjs", "src/commands/spec.mjs", "src/decisions/index-doc.mjs", "src/commands/decide.mjs", "test/decide-index.test.mjs", "docs/decisions-index.md"]
simt-supersedes: []
---

# ADR-318 — sync brings the generated decision index current

Status: accepted · 2026-12-12

## Context

ADR-317 made the command that files a record keep the generated index current, and said
what it left open: a record written by hand, or arriving in a merge, is not listed until
`simt rules decisions --yes` or `simt doctor --fix --yes` runs. That is the common path for
an agent or a person who writes the file directly, and the only one where this tool does
not own the write. This record replaces that consequence of ADR-317.

`simt sync` is the command whose job is regenerating what this tool owns, and it reported
"already current; nothing written" while `simt check` named the index stale. The same
disagreement the manifest once had: both statements were true of one repository, and the
reader was left to find a third command.

## Rulings

1. **`simt sync` plans the repository decision index with its other generated files.** The
   preview names it among the targets (surface `decisions`), `--diff` shows it, `--yes`
   writes it in the same journaled set as the rest, and `--json` counts it in `written`.
   `simt undo` restores it with them.

2. **A stale index is drift.** `simt sync --check`, and a preview that finds work, exit 1
   as they do for any generated file that is out of date, and "already current" is said only
   when the index is current as well. `simt check` is unchanged: a stale index stays an
   advisory finding there.

3. **The scope is ADR-317 ruling 2's.** Only an index that exists is kept. A repository
   that never generated one, or sets `decisions.index` to `null`, gets no file from `sync`;
   `simt rules decisions --yes` is still the one command that creates it.

4. **The refusal is ADR-317 ruling 3's.** A record set the tool could not fully read plans
   nothing: `sync` prints `index  not refreshed (<reason>); run: simt rules decisions --yes`,
   exits as it otherwise would, and leaves the index as it was.

5. **One planner serves every writer.** `sync` previews through the same function `decide`
   and `doctor --fix` apply through, so the three cannot disagree about what is stale.

## Consequences

- Invalidates the behaviour that `sync --check` exits 0 for a repository whose only drift is
  a stale decision index: it now exits 1 and names the index. A script that runs
  `sync --check` as its gate sees that, where `check` alone would not have failed.
- `--json` `targets` gains an entry with `surface: "decisions"` when an index is out of
  date, and `written` counts it.
- After `sync --yes` there is nothing to re-run for the index, whichever way the record
  arrived.
- A repository without an index is unaffected, and so is one whose index is current.

## Rejected

- **Make `simt check` fail on a stale index.** The finding stays advisory. This record
  changes what the writer reports, not what the gate refuses.
- **Leave a stale index out of the sync plan.** That is the disagreement this record
  closes: the writer would keep saying "current" about a file the gate calls stale.
- **Create the index from `sync`.** Naming a path in `decisions.index` is not asking for
  the file, for the reason ADR-317 gives.
