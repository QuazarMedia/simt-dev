---
simt-affects: ["src/lease.mjs", "src/commands/slice-ops.mjs", "src/commands/doctor.mjs", "src/explain.mjs", "test/diagnose.test.mjs", "test/slice-ops.test.mjs", "test/lease.test.mjs"]
simt-supersedes: []
---

# ADR-331 — A lease file that cannot be read is reported, not read as empty

Status: accepted · 2026-12-13

## Context

`readLeases` returns `{ error }` and no leases for a lease file that is not JSON, cannot be
opened, or holds no `leases` array. The agent hook and `lease` already fail closed on it.
`collectSliceStatus` read the result as `leaseRead.leases ?? []`, so the error was dropped:
`slice status` printed `(none active)`, and a slice that held a lease read as unleased.
`doctor` called the same function behind `.catch(() => null)`, so a status that threw
was also dropped, which a repository that never used slices reports the same way.

The remedy a reader needs depends on which file failed. `readLeases` reads the current file
and the legacy `.simt/leases.json`, and `path` in its result is always the current one, so a
remedy built from `path` named a file that read fine when the legacy one was damaged.

## Rulings

1. **`collectSliceStatus` carries the failure.** When the lease file cannot be read the result
   has `leaseError: { file, detail }`, where `file` is the repository-relative name that failed
   and `detail` is the reader's message, which begins with that name. The key is absent when the
   file reads, so a healthy repository's `slice status --json` is unchanged.
2. **`slice status` says so.** Text prints a `leases` line with the detail and the command that
   repairs it, and `slices   (none active)` is printed only when no lease error stands behind
   it. `--json` adds `leaseError` and a top-level `remedy`. The exit code stays 0: the command
   is a report, and `ok` still describes the report.
3. **The repair is to move the file aside.** The remedy is `run: mv <file> <file>.bad`, with the
   file the reader named. Moving is reversible, and nothing else needs repairing: the next
   `lease` or `slice start` writes a fresh file. It does not delete: the claims belong to other
   sessions, and a reader who finds the damage was one character can put the file back.
4. **`readLeases` names the file that failed.** Its error results carry `file`, the name of the
   file that could not be read, parsed or used. A successful result has no `file`; `path` keeps
   meaning the current file.
5. **`doctor` reports both failures as warnings.** `slice-lease-unreadable` carries the detail
   and the remedy above, and is never applied by `--fix`. `slice-status-unreadable` replaces the
   swallowed failure, carries the error message, and names `slice status` as the command that
   prints the same failure. Neither is an error: `check` does not gate on coordination state,
   and under ADR-330 a finding is an error only when `check` fails on the same condition.
6. **Both ids have `explain` rows.** `test/explain.test.mjs` reads `doctor`'s sources for ids
   and fails on one without a row.

## Consequences

- A repository with a damaged lease file now shows a `doctor` warning and a `slice status`
  line where both were silent. A repository with a readable file, or none, sees no change in
  either command.
- A `doctor` run on a repository whose slice status throws lists one more finding. The
  finding is a warning, so the exit code does not move.
- `slice status --json` consumers may see `leaseError` and `remedy`; nothing else in the document
  changes.

## Rejected

- **Delete the file in `doctor --fix`.** It discards the claims of sessions that may still be
  working, on a path the journal does not cover (the file is local coordination state, not
  restored by `undo`).
- **Make `slice status` exit non-zero.** The command reports state, and a script that reads its
  JSON would lose the report it needs in order to repair the file.
- **Make `slice-lease-unreadable` an error.** `check` does not fail on it, and ADR-330 keeps the
  two commands' severities in step.
- **Parse the file name out of the error message.** The message is prose for a reader; a field
  is what a remedy is built from.
