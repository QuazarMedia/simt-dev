---
simt-affects: ["src/index/ranker.mjs", "src/index/ranker-guard.mjs", "src/index/training.mjs", "src/index/training-channels.mjs", "src/index/diversify.mjs"]
simt-supersedes: []
---
# ADR-287 — Bounded residual monotone GAM (ResLambdaGAM) and tiered shrinkage adoption

Status: accepted · 2026-12-01

## Context

Under `ADR-275`, Plan 0007's `v4` GAM ranker relied on an all-or-nothing adoption gate (`adopted ∈ {0, 1}`) and shared a fallback path that discarded deterministic `v4` channels when the learned ranker refused to adopt (`0%` adoption in Plan 0007 R20). That created both a zero-adoption failure mode on evolving repositories and an all-or-nothing cliff when commit history was noisy or small.

## Rulings

1. **Train a zero-initialized, bounded residual monotone GAM (`ResLambdaGAM`) with serve-parity pools.**
   Refining `ADR-275`, the per-repository learner constructs leakage-free 5-fold temporal out-of-fold candidate pools with serve-parity feature extraction and optimizes a top-heavy MRR `LambdaLoss` objective weighted by an asymmetric `3x` `RiskLoss` downside penalty (`1 + 3.0 * max(0, RR_base - RR_cur)`). Residual feature lookup tables start at `0` and their sum is clamped to `[-Δ_max, +Δ_max]` where `Δ_max = 0.65 * max(0.25, stdTop10(S_base))`, ensuring zero-initialized parity with `S_base`.

2. **Adopt via tiered shrinkage `η ∈ {0, 0.25, 0.5, 0.75, 1.0}`.**
   On the chronological holdout fold, the adoption guard evaluates `η` over `{1.0, 0.75, 0.5, 0.25}` and selects the largest `η` that achieves `LB95(ΔMRR) > 0` while keeping severe drops (`ΔRR <= -0.25`) `<= 1.5%`. When no non-zero shrinkage satisfies both guards (for example on tiny histories or random noise), `η = 0` is stored.

3. **Decouple residual refusal (`η = 0`) from deterministic core channels.**
   Refusing the residual (`η = 0`) leaves `S_final = S_base` and never disables deterministic `v4` or `v5` channels (`two-stage`, `translation`, `commit-walk` / `hyper-walk`, `change-grammar`, `query-terms`, `doc-expansion`, `code-lsa`, `ccae`, `exact-pack` / `anchor-pack`, `role-projection`).

## Consequences

- Eliminated Plan 0007's `0%` adoption stall while rejecting noise completely: across `X18`, `ResLambdaGAM` adopted (`η >= 0.25`) on `65.2%` of historical bases (`187/287`) internally and `43.8%` (`92/210`) on a held-out external multi-package TypeScript/JavaScript repository, while adopting on `0/20` (`0%`) of shuffled-noise trials.
- As a standalone channel (`+res-lambda-gam`), severe regression share stayed at `1.14%` internally and `1.57%` externally (both within the `<= 2.0%` hard cap of `ADR-273`).
