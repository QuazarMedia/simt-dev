---
simt-affects: ["src/ledger/index.mjs", "src/testing/focused-ledger.mjs", "src/commands/gate.mjs", "src/commands/evidence.mjs", "src/commands/slice-verify.mjs", "src/status-snapshot.mjs", "src/studio/evidence.mjs", "src/hooks/dispatcher.mjs", "src/hooks/focused-push.mjs", "test/gate-ledger.test.mjs", "test/ledger-focused-evidence.test.mjs"]
simt-supersedes: []
---

# ADR-313 — a focused run is a test run, and the push finds the one the author made

Status: accepted · 2026-12-10

## Context

The ledger records two kinds of test run: `test`, the full suite, and `test-focused`, the
tests that import a change (ADR-094, ADR-258). Every reader asked one question, "is there a
`kind: 'test'` line for this tree?", and that question answers two different things.

For a push skip it is right. A focused pass proved a subset, a push that carries one more
file is owed the rest, and ADR-258 ruling 4 says so.

For everything else it is wrong. A commit message that says the tests pass, `simt status`
saying whether a test run is recorded, and a slice's acceptance check all ask whether a test
ran and passed on this tree. Focused tests are the default gate here (ADR-003, ADR-094), so a
green `simt gate` left all three reporting no test run, while the one run the default never
makes, the full suite, made them green. A repository that follows its own rules could not
satisfy its own evidence check.

The push skip had the same gap from the other side. It looks for a focused line keyed on a
digest of the pushed files, and each writer built that digest itself. `simt gate` ran the
same tests on the same tree and was invisible to the push, which ran them again.

## Ruling

1. **Two questions, two functions.** `hasTestEvidence` answers "did the full suite pass on
   this tree" and is read only by the push skip. `hasPassingTestRun` answers "did any test run
   pass on this tree": the full suite or a focused selection. The commit-message claim check,
   the studio evidence room, the status snapshot and a slice's acceptance fallback read it.
   ADR-258 ruling 4 is unchanged for the push skip, which is what it governs.
2. **The deciding-run rules are shared.** The latest run of each identity decides; a later
   failure, timeout or cancellation cancels an earlier pass; `basis` names the tree the
   question is about (ADR-197). Both functions, and the digest-keyed focused question, read
   the same list of deciding runs.
3. **One digest for a focused run.** `focusedConfigDigest` builds it from the runner spec, the
   files that named the run and the selection mode; file order and repeats do not matter and
   only `precise` narrows the mode. The dispatcher, the hook's focused gate and `simt gate`
   all call it. A `simt gate` run on the files a commit carries, on the tree the commit
   records, is the run the push's focused skip finds; a push carrying other files, or
   selected another way, is owed its own.

## Consequences

- A green `simt gate --changed` before `git commit` supports a message that says the tests
  pass, and a push of that commit does not run the same tests again.
- A claim is only as strong as the run behind it: `evidence check` now accepts a focused
  pass, so a message that says "the tests pass" can be backed by the tests that import the
  change. A repository that wants the full suite behind every claim runs it as its own gate.
- The ledger kinds are unchanged, so existing ledgers read correctly.
