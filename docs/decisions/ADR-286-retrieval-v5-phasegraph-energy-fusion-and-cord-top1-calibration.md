---
simt-affects: ["src/index/phase-fusion.mjs", "src/index/hyper-walk.mjs", "src/index/ccae.mjs", "src/index/calibrate.mjs", "src/index/map-v2.mjs", "src/brief/conformal.mjs", "src/index/explain.mjs"]
simt-supersedes: []
---
# ADR-286 — Retrieval v5 PhaseGraph energy fusion and CORD/ZAEC top-1 calibration

Status: accepted · 2026-12-01

## Context

`ADR-264` introduced QPP-adaptive fusion in `v3`, and `ADR-276` added PAV log-odds fusion in `v4` over discrete rank bins. Plan 0008 introduced new retrieval channels (`hyper_walk`, `code_lsa`, `ccae`) and required both a base fusion stage that preserves continuous score shapes without double-counting correlated channels within the same signal family and a calibrated top-1 probability layer whose calibration step never alters top-1 ranking order.

## Rulings

1. **Fuse opt-in `v5` base channels with `PhaseGraph` 4-family orthogonal consensus.**
   Under `--retrieval v5`, `phase-fusion` assigns each channel to one of four orthogonal signal families (`F_lex`, `F_hist`, `F_sem`, `F_graph`), applies distribution-normalized DBSF-Clip score energy blended with rank-score utility and per-channel `maxPhi` caps, and rewards cross-family agreement via a bounded consensus bonus (`CombMNZ` over confident families) so correlated channels within one family cannot double-count.

2. **Calibrate top-1 and candidate probabilities with prediction-preserving `CORD`/`ZAEC`.**
   Out-of-fold 5-fold temporal calibration fits a margin-entropy logistic top-1 model (`CORD` / zero-order anchor entropy calibration) using base margin to runner-up, normalized top-10 score entropy, query dispersion, and family agreement, then scales candidate probabilities monotonically away from top-1 (`cordScaleProbabilities`). By construction, calibration preserves the top-1 prediction (`TPCR = 0`) and decouples conformal prediction set sizing (`α = 0.1`) from rank-order shifts.

3. **Keep `PhaseGraph` and `CORD`/`ZAEC` scoped and inspectable, refining `ADR-264` and `ADR-276`.**
   `PhaseGraph` remains scoped to opt-in `--retrieval v5` (while `v3` retains `ADR-264` QPP fusion and `v4` retains `ADR-276` log-odds fusion). `simt map --explain` and `simt brief --json` surface top-1 probability and conformal set metadata when calibrated state is active.

## Consequences

- Across `X18` multi-base evaluations (`21` chronological refits on `simt-dev` and `17` on a held-out external multi-package TypeScript/JavaScript repository), `CORD`/`ZAEC` achieved `TPCR = 0` on every refit, per-candidate holdout ECE of `0.0106` (internal) and `0.0088` (external, clearing the `<= 0.020` stretch bar), and conformal coverage of `0.9070` at `α = 0.1` inside `[0.88, 0.94]`.
- Paired `X18` ablation also showed that `PhaseGraph` energy normalization compressed large BM25F and history margins on `lexical-120`, `identifier-masked`, and `real-composite` relative to `v4`'s calibrated log-odds fusion (`ADR-276`), making `PhaseGraph` one of the primary blockers recorded in `ADR-289` for withholding default promotion.
