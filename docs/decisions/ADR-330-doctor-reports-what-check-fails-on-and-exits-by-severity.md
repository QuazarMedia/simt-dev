---
simt-affects: ["src/commands/doctor.mjs", "src/commands/doctor-decisions.mjs", "src/commands/sync.mjs", "src/commands/hooks.mjs", "src/kernel/installation-findings.mjs", "src/explain.mjs", "src/mcp/schemas.mjs", "src/mcp/tools-read.mjs", "test/diagnose.test.mjs", "test/explain.test.mjs", "test/context.test.mjs", "test/commands-context.test.mjs", "test/doctor.test.mjs", "test/mcp.test.mjs", "test/workspace.test.mjs"]
simt-supersedes: []
---

# ADR-330 — `doctor` reports what `check` fails on, and its exit code is its severity

Status: accepted · 2026-12-13

## Context

`doctor` and `check` each assembled their own findings, and the two disagreed about one
repository. On a tree whose records carried two `ADR-001` files, `check` exited 1 and `doctor`
printed `decision-duplicate-key` with `severity: "error"` and exited 0. The exit code was
`CONFIG` for a failure to read the root or for one of three hard-coded ids (`manifest-invalid`,
`decision-config-invalid`, `plan-config-invalid`); every other `error` was a label the process
ignored.

Beyond the exit code, `doctor` was silent about what `check` fails on in a repository that was
adopted: a pin of another release (`version-mismatch`), a hand edit inside the generated region
(`drift`, `absent`, `unmanaged`), a `gates.cwd` that points nowhere (`gate-cwd-missing`,
`unknown-gate-cwd`), a quarantined ecosystem record, an invalid pack name, a knowledge input that
is not valid, and a lock that cannot be used. It listed an unrunnable gate as a warning that
`check` fails on.

Thirteen ids `doctor` itself reports had no `explain` entry, and so did six decision-authority
codes that reach it through `decisionDiagnosis`. `test/explain.test.mjs` scanned only the
pipeline `check` runs, so a `doctor` id could ship with no entry and nothing failed.

The decisions that touch this contract are ADR-035 (a `--json` document and the exit code agree,
and `doctor` carries `workspace`), ADR-070 (`schemaVersion`), ADR-084 ruling 5 (an absent shared
copy is reported, and does not fail the gate), ADR-014 and ADR-119 (the workspace answer),
ADR-122 (`doctor --fix` installs through the plan `hooks install` uses), ADR-317 and ADR-318
(`doctor --fix` regenerates the decision index), ADR-051 (what `check` fails on is separate from
what `sync` refuses), ADR-269 and ADR-310 (the decision-authority codes) and ADR-325
(`lock-unreadable`). None of them pins `doctor`'s severity values, its set of ids or the cases
on which it exits 0, so none is edited: this record widens what `doctor` reports and narrows
nothing they ruled.

## Rulings

1. **`doctor` exits with the configuration code when any finding it reports has
   `severity: "error"`.** The list of three ids is gone. The code follows the findings, in text
   and in `--json`, so `ok` and the exit code still agree (ADR-035). A finding that
   `doctor --fix` has repaired no longer counts: the exit answers for the repository as it is
   when the command returns.
2. **A finding is an `error` exactly when `check` fails on the same condition.** A status in
   the non-blocking set `check` already keeps is a `warning`; every other one is an `error`.
   Decision-authority findings keep their own `blocking` flag, so a blocking one is an `error`
   and now fails the run. Two findings change severity: `manifest-stale` (the generated fields
   of the manifest do not match what the tool writes) and `unrunnable` (a declared gate the
   repository cannot run) were warnings and are errors, because `check` fails on both.
3. **The installation findings `check` assembles are one module, and both commands call it.**
   `src/kernel/installation-findings.mjs` returns the version pin, the unrunnable gates, the gate
   placement, the ecosystem records, the packs and the manifest drift, in the order `check`
   prints them. `check`'s text, its `--json` document, its finding order and its exit codes are
   unchanged. Where a repair is planned, `doctor` drops the manifest-drift finding from the list
   and reports `manifest-stale` instead: the same defect with the fix attached.
4. **An adopted repository's region state is a finding.** `drift`, `absent` and `unmanaged`
   reach `doctor` under their own ids, with the command their detail names as the remedy, and
   none of them is applied by `--fix`. A repository with no manifest has no region to compare,
   so `doctor` reports `manifest-absent` and nothing about the region.
5. **The knowledge inputs and the lock are read unconditionally.** A malformed knowledge input
   is reported under the id `check` uses (`invalid`). A lock that cannot be used is
   `lock-unreadable` (ADR-325), whether or not anyone passed `--frozen`.
6. **`manifest-unreadable` and `manifest-absent` stay warnings.** A manifest that does not parse
   or does not exist is a tree `doctor` can still describe, which an existing test pins, and
   re-rendering it would destroy what a person wrote. `check` fails on an unparseable manifest
   as `manifest-invalid`; the two commands still disagree there, deliberately, until a record
   rules that `doctor` should fail it too.
7. **Every id `doctor` reports resolves in `explain`.** The rows are one block at the end of the
   table, each agreeing with the remedy its producer prints, and `test/explain.test.mjs` reads
   `doctor`'s own sources for `id:` literals and the decision modules for their codes. An id with
   no row is a failing test, and the scan fails if it stops finding the ids it was written for.
8. **One `doctor` lists the repository's tracked files once.** It listed them three times: its
   own classification, the hook plan and the decision governance input. The second and third
   take the run's context, as `check` does.
9. **The MCP `doctor` output schema enumerates `severity` as `error` or `warning`.** Both
   surfaces answer from one `diagnose`, so the tool carries the same findings the command does.

## Consequences

- A repository `check` fails on for any installation reason now fails `doctor` with exit 3.
  Scripts that treated `doctor` exit 0 as "the install is sound" were wrong about those
  repositories; scripts that already read `severity` see the same values for every finding
  except the two named in ruling 2.
- `doctor` reports a repository that was adopted and has no region file, or a region a hand
  edit changed, as an error. A repository with a hand-written manifest and no region fails
  `doctor` for the same reason it fails `check`; the test fixtures that were built that way
  (the R47 five-finding repository, the hooks-takeover one and the workspace member) are
  brought current with `sync --yes` first.
- A blocking decision-authority finding (for example `decision-duplicate-key`) fails `doctor`.
- `doctor --fix` still repairs exactly the findings marked `safe`, and still never applies a
  finding from the check pipeline: their remedy is a repository's own file or a command a person
  runs.
- `diagnose` asks its context for a third question, the rule digest. `test/commands-context.test.mjs`
  counted two.

## Rejected

- **Raise `manifest-unreadable` to an error in the same record.** It is the clearest case
  `check` fails and `doctor` does not, and the argument for it is strong. It reverses an existing
  test's stated contract, `doctor` "reports rather than gates", and the review did not list it.
  A reversal of that kind is its own record.
- **Keep the three-id list and add the new ids to it.** The list is what let `decision-duplicate-key`
  carry `severity: "error"` and exit 0. A second list of ids is a second place to forget one.
- **Add an `explain` row per `check` remedy by reading the producer at run time.** That is the
  single finding registry, which a later record settles; this one only makes the table complete
  and keeps a test that fails when it is not.
- **Report the region state for a repository with no manifest.** An unadopted repository has no
  region to be behind; `check` fails it as `unmanaged`, and `doctor` says it was never adopted.
