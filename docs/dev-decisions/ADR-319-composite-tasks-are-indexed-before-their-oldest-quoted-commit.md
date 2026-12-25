---
simt-affects: ["packages/bench/src/multitask-corpus.mjs", "packages/bench/data/v4-tasks.json"]
simt-supersedes: []
---
# ADR-319 — Composite tasks are indexed before their oldest quoted commit

Status: accepted · 2026-12-25

## Context

A `real-composite` task quotes the subjects of two to four commits. It was indexed at the parent of
the newest of them, so every older commit, with the quoted subject and the correct files, was in the
history the arms searched. In the frozen internal corpus all 36 composite tasks are like this: 71 of
107 clauses, every clause after the first.

`docs/research/evidence/0028-cl02-composite-leak.md` scores 200 composite tasks from six
repositories at both bases:

- **Levels.** `full-v3` reads 0.479 `minSubtaskCoverage@2048` at the old base and 0.304 at the new
  one.
- **Gains over `full-v3`.** At the new base `full-v4` gains +0.034 (0.007 to 0.064) and `full-v5`
  +0.070 (0.038 to 0.103). `+role-projection` gains +0.007 (−0.017 to +0.031), which is not above
  zero.
- **The gain's own change.** For no arm does the pooled gain differ measurably between the two
  bases. In one repository, simt-echo, `full-v4`'s gain goes from +0.094 to zero.

The `v3` reference of dev:ADR-316 compares rankings, and a composite task has none. Its 780 compared
rankings are the 876 tasks less the composite, `real-composite` and impact-governance ones.

## Ruling

1. **A composite task is indexed at the parent of the oldest commit it quotes.** A task with a
   correct file that does not exist at that base is dropped.

2. **A composite figure measured before this rule is not evidence for a new default.** This covers
   the `real-composite` gains in dev:ADR-317's context and in any receipt over tasks mined under the
   old rule. No verdict changes: dev:ADR-317 ruling 1 keeps `v3`.

3. **The frozen internal corpus and the pinned `v3` reference stay as they are.** They record what
   ran. The reference holds a run to identical rankings and reads no composite task, so the leak
   cannot reach its verdict. dev:ADR-316 is unchanged.

4. **The internal panel's `real-composite` figures do not count towards superiority.** The harness
   still prints a superiority row for them over the 36 leaking tasks. That row is not read as a
   pass or a fail of an arm.

5. **A future qualification mines its composites under ruling 1.** A frozen manifest mined under
   the old rule is not reused for a `real-composite` gate.

This changes no gate, margin or endpoint of dev:ADR-306. It says which tasks a figure may be read
from.

## Consequences

- `buildRealCompositeTasks` carries ruling 1, and `test/bench-composite-leak.test.mjs` fails on the
  old rule.
- Composite coverage from before and after the rule is not comparable.
- **Follow-up, not done here.** The harness does not know which tasks leak, so rulings 4 and 5 rest
  on the reader. A gate that skips the internal panel's `real-composite` superiority row, or that
  refuses a leaking manifest, is a code change.
- Milestone M6 of the v6 research note is conditional on a proven `+role-projection` gain without
  the leak. This measurement does not give one.

## Rejected

- **Rewrite the frozen corpus and repin the reference.** Rejected: it would replace the record of
  what ran, and the reference's verdict does not depend on the composite tasks.
- **Keep reading the old composite gains because the pooled gain did not measurably move.**
  Rejected: the tasks hand every arm the answers, the intervals allow a change of 0.06, and in one
  repository a gain vanished.
