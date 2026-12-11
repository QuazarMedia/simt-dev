---
simt-affects: ["packages/bench/src/retrieval-ablation.mjs", "scripts/qualify-receipt.mjs"]
simt-supersedes: [{ adr: "ADR-273", ruling: 1, source: "dev", digest: "sha256:9c361fc6875cdc0d5ac3e82f9ebff5793812c3ee562ac1deb7423bc97dee8b9c" }, { adr: "ADR-273", ruling: 2, source: "dev", digest: "sha256:9c361fc6875cdc0d5ac3e82f9ebff5793812c3ee562ac1deb7423bc97dee8b9c" }, { adr: "ADR-273", ruling: 3, kind: "narrowed", source: "dev", digest: "sha256:9c361fc6875cdc0d5ac3e82f9ebff5793812c3ee562ac1deb7423bc97dee8b9c" }]
---
# ADR-306 — Retrieval qualification gates are sized to their strata

Status: accepted · 2026-12-11 · supersedes dev:ADR-273 rulings 1 and 2, narrows ruling 3

## Context

dev:ADR-273 gates promotion on non-inferiority at a 0.010 margin and on superiority for the
targeted strata, both corrected by Benjamini–Hochberg, and on a ledger that fails an arm when
more than 2% of tasks lose 0.25 reciprocal rank. Review 0006 (RV04) found four problems with
that design:

- **The correction runs over every reported metric.** It covers 65 rows on the internal panel
  and 24 on the external one, most of which no gate reads, so the gated rows pay for rows that
  decide nothing.
- **Several gates cannot pass at the sizes the panels have.** With 120–210 tasks a stratum,
  80% power for the effects v5 shows needs 425–1,074 tasks for some non-inferiority gates, and
  1,863–11,242 for some superiority gates.
- **The ledger counts commits several times and counts only losses.** The 876 internal tasks
  come from about 290 commits, and one commit is scored in up to four strata. At the reviewed
  baseline, v5 had 52 severe gains against 18 severe losses.
- **The sealed panel is spent.** Its results have steered S02 and every slice since.

## Ruling

1. **Each stratum has one primary endpoint, registered here.** It is reciprocal rank for the
   ranking strata, `minSubtaskCoverage@2048` for `composite` and `real-composite`, and
   `precisionAt10` for `impact-governance`: the per-task score the regression ledger already
   uses. Every other metric is still reported with its interval, and none is gated. The
   endpoints are registered before RV26 draws the panel that will test them, so no internal
   panel figure below is a qualification.

2. **Benjamini–Hochberg runs over the gated family only.** For each arm, the non-inferiority
   family is the primary endpoint of every stratum. The superiority family is the primary
   endpoint of the four targeted strata: `lexical-heldout`, `identifier-masked`, `verbose-body`
   and `real-composite`. Each family is corrected at `q = 0.05`. A gate passes only when its
   interval clears its bound and the correction rejects.

3. **The non-inferiority margin is sized to the stratum.** The margin is
   `clamp(2.80 × σ / √n, 0.010, 0.050)`. Here `n` is the stratum's paired tasks, 2.80 is
   `z(0.975) + z(0.80)`, and `σ` is the stratum's declared spread of paired primary deltas,
   from the table below. That margin gives the gate 80% power when the candidate is truly no
   worse. A loss larger than 0.050 is never called non-inferior. A stratum too small to
   resolve 0.050 at 80% keeps 0.050 and reports its lower power. A stratum with no declared
   `σ`, which is `composite` and the five saturated strata, keeps 0.010.

4. **The declared minimum effect is 0.03, and every gate reports its power at it.** That is
   the smallest primary-endpoint gain that justifies changing the default, given that v4 and
   v5 take 172.7 and 85.1 ms against v3's 45.8 ms (RV27). Power is
   `Φ((δ + margin) / SE − 1.96)` for non-inferiority and `Φ(δ / SE − 1.96)` for
   superiority, with `δ = 0.03` and `SE = σ / √n`. The harness prints each gated result with
   its margin and its power.

   At the internal panel's sizes, with `σ` the larger of v4's and v5's spread at `8429bb82`
   rounded up to 0.01:

   | Stratum | σ | n | Margin | Non-inferior power, no difference | Non-inferior power at δ | Superior power at δ |
   | --- | --- | --- | --- | --- | --- | --- |
   | `identifier-masked` | 0.22 | 150 | 0.050 | 0.79 | 0.99 | 0.39 |
   | `lexical-120` | 0.21 | 120 | 0.050 | 0.74 | 0.99 | — |
   | `lexical-heldout` | 0.20 | 210 | 0.039 | 0.80 | 1.00 | 0.58 |
   | `lexical-legacy-30` | 0.11 | 30 | 0.050 | 0.70 | 0.98 | — |
   | `real-composite` | 0.38 | 36 | 0.050 | 0.12 | 0.24 | 0.07 |
   | `verbose-body` | 0.18 | 150 | 0.041 | 0.80 | 1.00 | 0.53 |

   Superiority at 80% power for `δ` needs 423 `identifier-masked`, 349 `lexical-heldout`,
   283 `verbose-body` and 1,260 `real-composite` tasks. RV26 sizes its panel from these
   figures where this repository's history allows it.

5. **The severe ledger counts commits, and nets gains against losses.** A unit is a task's
   commit, or the task itself when it has no commit. A unit is a severe loss when any of its
   tasks loses 0.25 or more on its primary endpoint, and a severe gain when any of its tasks
   gains 0.25 or more. Two gates replace the 2% share of tasks:
   - **Absolute cap.** Severe-loss units are at most 2% of units: the same cap, now counted
     per commit.
   - **Net harm.** The upper end of the 95% bootstrap interval of
     `(severe-loss units − severe-gain units) / units` is at most 0. The bootstrap resamples
     units.

   The saturated rank-1 gate of dev:ADR-273 ruling 3 stands unchanged.

6. **A qualification runs on a fresh sealed panel, once.** RV26 draws the new panel and
   records its manifest digest before any arm runs on it. Nothing is changed in response to
   its results before the verdict is recorded. A second look needs another panel.

7. **The harness draws its bootstrap from the shared generator** in `src/measure/stats.mjs`
   and keeps no copy of its own. The two were the same Mulberry32 generator, so no p-value
   changes.

## Consequences

- At `8429bb82` the internal panel has 471 units. v4 has 16 severe-loss units (3.40%) and 53
  severe-gain units. v5 has 13 (2.76%) and 49. Both pass net harm and both fail the cap.
  Counted per commit, the cap is stricter than the share of tasks it replaces, which was
  2.28% for v4 and 2.05% for v5.
- Gate names change, and each gate in `quality.json` gains `margin` and `power`.
- A receipt records each task's commit, so a replay counts units as the run did.
- The per-task ledger rows and their attribution are unchanged.

## Rejected

- **Grow the strata and keep the margins.** The sizes needed, 425 to 11,242 a stratum, are
  more than this repository's history supplies.
- **Keep dev:ADR-273.** A candidate with real but modest gains cannot pass it.
- **Size each margin from the run's own spread.** A candidate that perturbs rankings more
  would be given a wider margin.
