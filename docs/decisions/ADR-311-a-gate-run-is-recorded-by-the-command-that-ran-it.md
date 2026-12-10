---
simt-affects: ["src/commands/gate.mjs", "src/testing/focused-ledger.mjs", "src/hooks/focused-push.mjs", "src/sys/changes.mjs", "test/gate-ledger.test.mjs"]
simt-supersedes: []
---

# ADR-311 — a gate run is recorded by the command that ran it

Status: accepted · 2026-12-10

## Context

ADR-094 made `simt gate` run the tests a change reaches, and ADR-258 made the pre-push hook
run the same selection and write the run to the evidence ledger. Only the hook wrote. A run
the author started by hand left no line, so `evidence`, `status` and the next hook could not
see it, and the same selection reached by two doors was proof through one and invisible
through the other.

Recording from the command surfaced two further defects in the same path. A typed path
spelled `./src/a.mjs` or as an absolute path was compared against git's spelling and
reported as a missing file. And the ledger and raw logs the command writes are untracked
files; read back by `--changed`, they became a change of their own and made a clean tree
look like an unproven one under `--strict`.

## Ruling

1. **`simt gate` records every focused run it executes** through `recordRun`, as a
   `test-focused` line for the gate `test-focused`, phase `gate`. An empty selection and a
   refused run execute nothing and record nothing.
2. **One verdict, one recorder.** The hook and the command share `recordFocusedRun`. A run
   passes only when the runner exits 0, never left a selected file unmentioned, and was not
   cancelled; a timeout is recorded as `timeout`, not `failed`. Recording is best effort and
   never changes what the command reports about the tests.
3. **A command line is partial proof and says so.** Its kind is `test-focused`, so it never
   satisfies a full-suite question, and its `gateConfigDigest` is keyed on the selection the
   caller named, so it cannot stand in for the focused run a push owes for its own files. It
   carries no `revision`, so the failure re-run lever does not read it.
4. **A typed path is read as git spells it.** Relative, `./`-prefixed and absolute paths
   inside the repository name the same file; a path outside it is reported as typed.
5. **Machine-local state is not a change.** `.simt/local/` never appears in the changes
   `--changed` reads, whether or not the repository ignores it.

## Consequences

- A hand-run `simt gate` shows in the ledger beside the hook's runs, and a failing one is
  there for the re-run tooling to read.
- A repository that never ignored `.simt/local/` no longer sees the gate select its own
  output.
- The watch loop records its focused runs by its own, older, shape; it is not changed here.
