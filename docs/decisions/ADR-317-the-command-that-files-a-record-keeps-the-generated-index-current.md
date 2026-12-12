---
simt-affects: ["src/commands/decide.mjs", "src/commands/doctor.mjs", "src/commands/rules.mjs", "src/decisions/index-doc.mjs", "test/decide-index.test.mjs", "docs/decisions-index.md"]
simt-supersedes: []
---

# ADR-317 — the command that files a record keeps the generated index current

Status: accepted · 2026-12-12

## Context

`simt decide --yes` wrote the record and stopped. The generated decision index that lists
it was left to a second command, `simt rules decisions --yes`, which nothing in the first
command's output named. `simt check` then reported the index stale and `simt doctor`
offered the fix: the tool failed a gate over a state it had just created, and every person
or agent filing a decision had to know to re-index afterwards (ADR-270 ruling 7 keeps the
repository index separate from the package one; it did not say who keeps it current).

`doctor --fix` already regenerated the index, from a copy of the same steps written inline.
That copy had a hazard a second writer would have inherited: a decision source that cannot
be read does not fail the load, it yields the records that were readable, so the index
drawn from it was missing rows and was written over the full one.

## Rulings

1. **`simt decide --yes` brings an index that exists current, in the same run.** After the
   record is written, the repository decision index at `decisions.index` (`simt conf show
   decisions.index` names it) is regenerated from the records and written with it, in one
   journaled set: `simt undo` restores both. The output names it (`index <path>
   (refreshed)`), the JSON carries `index: {path, written}` or `null`, and `--diff` shows
   it. A rehearsal names the index it would refresh and writes nothing.

2. **Only an index that exists is kept; `simt rules decisions --yes` still creates it.**
   A repository that never generated an index, or sets `decisions.index` to `null`, gets no
   file from `decide`. In the package checkout nothing applies: the shipped index lists
   shipped records and is written by `rules decisions --yes`.

3. **An index is never rendered from a record set that was not fully read.** The
   conditions that already make `simt rules decisions` refuse (an invalid decision
   configuration, a source outside the repository, an invalid profile, a record whose id
   disagrees with its file, a record over the read bound) stop the refresh as well. In
   `decide` that is a note, `index  not refreshed (<reason>); run: simt rules decisions
   --yes`, and the exit code stays 0, because the record is already on disk and filing it
   is not what failed. In `doctor --fix` it is a failed fix and the index is left as it
   was.

4. **One refresh serves every writer.** `decide` and `doctor --fix` regenerate the index
   through the same function, and `rules decisions` shares its definition of an unreadable
   record set with it. A third writer calls the function; it does not copy the steps.

## Consequences

- After `decide --yes`, `check` and `doctor` report the index current and there is nothing
  to re-run.
- Invalidates the behaviour that `decide --yes` writes exactly one file. A tool that read
  its output for one `wrote` line now sees a second one when an index exists, and `--json`
  gains the `index` field.
- A record written by hand, or arriving in a merge, is still not listed until
  `rules decisions --yes` or `doctor --fix --yes` runs. Only the command that files a record
  can bring the index with it.
- `doctor --fix` no longer replaces an index with one missing rows when a source cannot be
  read; it reports the failure and leaves the index alone.

## Rejected

- **Create the index on the first `decide`.** A repository that never opted into an index
  would gain a file on its first decision, and naming a path in `decisions.index` is not
  asking for the file.
- **Refresh from `check` or any read.** A gate that writes is not a gate, and a read that
  writes changes the tree to answer a question.
- **Fail `decide` when the refresh fails.** The record is written and journaled; failing
  would invite a re-run that files a second record under the next number.
