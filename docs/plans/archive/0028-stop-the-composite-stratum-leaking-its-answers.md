# Plan 0028 — Stop the composite stratum leaking its answers

Status: **closed** — 2 row(s): 2 Complete · 2026-12-25

## 1. Scope

Lanes: bench, measure

This plan is milestone M2 of [the v6 research note](../../research/archive/2026-12-21-retrieval-v6-a-guarded-challenger-over-the-v3-ranking.md).
A `real-composite` task joins the subjects of two to four commits but is indexed at the parent of
the newest, so the older commits, with their exact subjects and files, are already in the history
that is searched. This plan fixes the mining rule and measures how much the leak was worth. It is
worth doing whether or not `v6` is built. No retrieval code changes.

## 2. Decision basis

- dev:ADR-306 scores this stratum by `minSubtaskCoverage@2048` and gates on it.
- dev:ADR-316 pins the `v3` reference. Replacing it needs a record that supersedes its ruling 1.
- dev:ADR-317 ruling 2 forbids scoring `v4` and `v5` on the simt-social panel again, so the
  measurement uses other repositories.
- A corpus that is already frozen is evidence of what ran. It is not rewritten in place.

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: fix** | CL01 |
| **1: measure** | CL02 |

## 4. Tracker

| ID | Slice | Lane | Tier | Files | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CL01 | index a composite task before its oldest commit | bench | M | `packages/bench/src/multitask-corpus.mjs`, `test/bench-v4-strata.test.mjs`, `test/bench-composite-leak.test.mjs` | — | Complete | c87bb2aa6db3fb81ad9561a5f9b70cd344b1ccf4 |
| CL02 | measure what the leak was worth and record the rule | measure | M | `docs/research/evidence/0028-cl02-composite-leak.md`, `docs/dev-decisions/`, `docs/decisions-index.md` | CL01 | Complete | 460ad7f3665426af615f2e565f46710590ff8628 |

### CL01 — index a composite task before its oldest commit

`buildRealCompositeTasks` takes its base from the oldest commit it joins, and drops a task when a
correct file does not exist there.

**Accept.** A test fails when any commit quoted in a composite prompt is an ancestor of, or equal
to, the base the task is indexed at. It fails against the old rule. The report of the slice says
whether the frozen internal corpus holds leaking tasks, and how many.

**Files.** `packages/bench/src/multitask-corpus.mjs`, `test/bench-v4-strata.test.mjs`, `test/bench-composite-leak.test.mjs`

**Verify.** `node --test test/bench-composite-leak.test.mjs test/bench-v4-strata.test.mjs test/bench-multitask-corpus.test.mjs`

### CL02 — measure what the leak was worth and record the rule

Score `full-v3`, `+role-projection`, `full-v4` and `full-v5` on the same composite tasks at the old
base and at the new one, over simt-echo, simt-dev and the four repositories of plan 0027. Tasks
whose files do not exist at the new base are dropped from both versions.

**Accept.** A report states, per arm, the composite gain over `full-v3` at each base and the paired
difference between them. A development decision records the mining rule and says what happens to the
frozen corpus and the `v3` reference.

**Files.** `docs/research/evidence/0028-cl02-composite-leak.md`, `docs/dev-decisions/`, `docs/decisions-index.md`

**Verify.** `node bin/simt.mjs decide lint`, `node bin/simt.mjs plan lint`
