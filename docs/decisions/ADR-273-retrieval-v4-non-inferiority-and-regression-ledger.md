---
simt-affects: ["packages/bench/src/retrieval-ablation.mjs", "scripts/qualify-retrieval.mjs"]
---
# ADR-273 — Retrieval promotion requires non-inferiority, multiplicity control and a regression ledger

Status: accepted · 2026-11-29

## Context

`ADR-252` tied retrieval defaults to paired benchmark comparisons across strata,
comparing mean deltas against zero. On saturated strata or multi-stratum suites,
mean-only comparison across many metrics both inflates false discoveries under
multiple testing and hides concentrated per-task regressions (an arm that lifts
20 tasks while severely breaking 4 still clears a positive mean).

## Rulings

1. **Require BH-corrected non-inferiority on every stratum.** Each candidate arm
   evaluated for v4 promotion must pass non-inferiority (`margin = 0.010` on the
   95% paired bootstrap lower bound) across all strata, with per-stratum tests
   controlled for multiplicity by the Benjamini–Hochberg procedure at `q = 0.05`.
2. **Require BH-corrected superiority on targeted strata.** Targeted v4 strata
   (`lexical-heldout`, `identifier-masked`, `verbose-body`, `real-composite`)
   must clear superiority (`CI95 lower bound > 0`, BH-adjusted `q <= 0.05`).
3. **Enforce a per-task regression ledger and saturated rank-1 preservation.**
   Every paired task is recorded with `v3 RR`, `v4 RR`, `delta`, the channel
   with the largest log-odds change on top-1, and a stable reason code. An arm
   fails the gate if more than 2% of tasks lose `>= 0.25` reciprocal rank or
   if any saturated stratum (`vocabulary-gap`, `zero-overlap-symptom`,
   `error-literal`, `scale-50k`, `impact-governance`) loses a rank-1 task.

## Consequences

- Promotion gates reject arms that trade sharp per-task regressions for an
  average gain or rely on unadjusted multiple comparisons.
- Every regression row in a qualification report names the channel and reason
  that caused top-1 displacement.
