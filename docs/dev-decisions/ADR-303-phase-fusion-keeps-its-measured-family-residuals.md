---
simt-affects: ["src/index/phase-fusion.mjs", "src/index/channels.mjs"]
simt-supersedes: [{ adr: "ADR-290", ruling: 2, kind: "narrowed", source: "dev", digest: "sha256:f1e6fcfcf594a61328cd78eaa8aecdd808e80da15fd0eaf54409bde3dcf6e285" }]
---
# ADR-303 — Phase fusion keeps its measured family residuals

Status: accepted · 2026-12-11 · narrows dev:ADR-290 ruling 2

## Context

dev:ADR-290 ruling 2 has `v5` phase fusion pool the channels of each family as
`max + 0.35 * rest`. The code never did. It pooled the lexical and graph families at 1.0, the
history family at 0.65 and the semantic family at 0.50. Review 0006 (RV19) asked for one of two
things: restore the ruled weights, or record the code's weights here with their evidence.

RV19 also proposed three more changes:

- Cap `commit_ir`'s `maxPhi` at 1.0, or scale it by the distinct commits a list carries.
- Count a commit once in the history family when several history channels read it.
- Measure the consensus damping margin from bm25f and entity alone, give tied scores one rank,
  and have the history guard check every tied head.

Each change was measured on the internal panel: 876 tasks over 287 bases, `full-v5` against
`main`. The indexes were reused from an earlier build, so learned state came from older
training code. That learned state barely touches phase fusion. The learned family weights were
uniform at all 287 bases, and the `v5` ranker was adopted at 6. `v4` does not use phase fusion,
so of these changes only the guard reaches it.

With every proposal applied, `v5` cleared 20 of 31 gates instead of 28, and its severe rows rose
from 18 to 33. The variants were then measured on the 242 tasks any of them moved. On those tasks
`main` has 11 severe rows. The figures below are the summed change in reciprocal rank against
`main`, with severe rows in brackets:

| Variant | ΔRR | Severe |
| --- | --- | --- |
| Everything as proposed | −13.13 | 26 |
| Ruled 0.35, no cap, no once-per-commit | −3.90 | 18 |
| Ruled 0.35 and the cap, no once-per-commit | −9.06 | 23 |
| Ruled 0.35 and once-per-commit, no cap | −8.09 | 18 |
| Measured weights and the cap and once-per-commit | −16.62 | 23 |
| Measured weights, the margin, tie and guard fixes only | −0.44 | 11 |

Scaling the cap by distinct commits changed no task, whether the ceiling was 1.0 or 2.0.

## Ruling

1. **Phase fusion pools each family as `max + w * rest`, with the weights the code measured.**
   `w` is 1.0 for `F_lex` and `F_graph`, 0.65 for `F_hist` and 0.50 for `F_sem`.
   `PHASE_FAMILY_RESIDUAL` in `src/index/phase-fusion.mjs` holds them, and a test pins them to
   this record. This replaces only the `max + 0.35 * rest` clause of dev:ADR-290 ruling 2. The
   rest of that ruling stands: calibrated fusion, head-preserving utility, the core lexical
   `maxPhi` of 2.0, consensus gating and family-weight tuning.

2. **`commit_ir` keeps the core lexical ceiling, `maxPhi = 2.0`, with no scaling by commit
   count.** A commit read by several history channels adds its residual through each. The
   history family's 0.65 weight is what bounds that double count.

3. **Identical evidence earns identical contributions, whatever the paths.** Equal scores share
   the rank of the first one, both in the rank kernel and in the family top-K. The consensus
   damping margin is measured from bm25f and entity alone. `guardHistoricalHits` checks every
   head tied for first.

## Consequences

- On the full internal panel, `full-v5` under these rulings clears 28 of 31 gates with 18
  severe rows, the same as `main`. It gains on 53 tasks, against `main`'s 54.
- `full-v4` shares the history guard. It clears 24 of 31 gates instead of 23, because
  lexical-heldout R@10 superiority now passes. Its severe rows stay at 20. `v3` is
  byte-identical.
- The measurements reused learned state from older training code. A full rebuild should
  measure them again before any `v5` qualification relies on them.

## Rejected

- **Uniform 0.35 for every family.** Even without the cap and the once-per-commit change, it
  cost 3.46 in summed reciprocal rank and 7 severe rows.
- **`commit_ir` capped at 1.0.** It cost a further 5.16 and 5 severe rows over the ruled weights.
- **Scaling the cap by distinct commits.** It changed no task.
- **Counting a commit once in the history family.** It cost a further 4.19 over the ruled weights.
