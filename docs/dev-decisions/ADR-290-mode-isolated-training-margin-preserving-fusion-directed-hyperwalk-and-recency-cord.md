---
simt-affects: ["src/index/training.mjs", "src/index/training-channels.mjs", "src/index/training-context.mjs", "src/index/calibrate.mjs", "src/index/cord-calibrate.mjs", "src/index/phase-fusion.mjs", "src/index/hyper-walk.mjs", "src/index/hyper-csr.mjs", "src/index/commit-walk.mjs", "src/index/ranker.mjs", "src/index/ranker-guard.mjs", "src/index/map-v2.mjs", "src/brief/multi.mjs", "src/brief/exact-pack.mjs"]
simt-supersedes: []
---
# ADR-290 — Mode-isolated v4/v5 training, margin-preserving fusion, directed HyperCodeWalk, and recency-recalibrated CORD

Status: accepted · 2026-12-02 · ruling 4 superseded by [ADR-294](ADR-294-require-causal-learning-evidence-for-retrieval-confidence.md)

## Context

`ADR-286`, `ADR-287`, `ADR-288`, and `ADR-289` documented why the initial `v4` and `v5` retrieval pipelines carried `5.59%`–`6.62%` severe regressions, `0.600`/`0.800` synthetic `composite` drops, and `0.1457` top-1 calibration ECE despite clearing every 10k/50k scale bar. A full source audit across all 22 retrieval levers isolated cross-mode training leakage (`v4` sharing `v5` stage-1 models), non-causal `HEAD` `history_terms` leakage and git-trailer-only training queries, score-margin compression in `calibrated-fusion` and `phase-fusion`, asymmetric `p1` residual penalization and undirected `doc_link` hijacking in `hyper-walk`, hub amplification in `commit-walk` and `doc-expansion`, serve-time feature skew in `gam-ranker` / `res-lambda-gam`, regime-shift top-1 miscalibration in `CORD`, and verb-regex plus `> 64`-item truncation defects in `role-projection` / `exact-pack`.

## Rulings

1. **Train and persist mode-isolated, strictly causal `v4` and `v5` learning models.**
   Refining `ADR-275` and `ADR-287`, the local trainer evaluates each mode against its exact stage-1 lever set (`V4_DEFAULT_LEVERS` for `v4`, `V5_DEFAULT_LEVERS` for `v5`) from a single static context, strips non-causal `HEAD` `history_terms` and git-trailer-only body views from historical folds, persists isolated `learning_state` keys (`calibration_v4`/`calibration_v5`, `cal_adoption_v4`/`cal_adoption_v5`, `ranker_v4`/`ranker_v5`, `ranker_adoption_v4`/`ranker_adoption_v5`, `conformal_v4`/`conformal_v5`), aligns live `recencyMap`, `commitCount`, weighted `keyConceptCoverage`, and ADR `kindPrior` with training, and extends `SHRINKAGE_ETA` to include `0.125`.

2. **Preserve continuous top-1 score margins and damp intra-family correlation in both `calibrated-fusion` and `phase-fusion`.**
   Refining `ADR-276` and `ADR-286`, `v4` `calibrated-fusion` blends PAV rank-bin log-odds with continuous within-channel score margins, damps secondary channels within the same signal family by `0.5x`, preserves `.score`, and gates adoption independently via `cal_adoption_v4`. `v5` `phase-fusion` restores head-preserving score utility (`>= 15:1` head-to-tail ratio), restores core lexical `maxPhi = 2.0`, pools intra-family channels via `max + 0.35 * rest`, gates rank-discounted family consensus against decisive lexical leads, and tunes family weights by evaluating `fusePhaseChannels()` directly.

3. **Keep `HyperCodeWalk` directed and intent-gated and protect confident lexical heads across stage-1 and post-rank levers.**
   `hyper-walk` records `p1` uniformly across commit, singleton-commit, and file seeds so 1-hop commit matches are never penalized relative to lexical or semantic seeds, reduces `doc_link` weight (`0.15`) and damps `code -> meta-doc` transitions (`0.05x`) on non-docs queries, and applies lexical-confidence head guards alongside hub-damped `commit-walk` (`D_F^-0.35`, `1/m_c^1.25`). Complementary fixes protect short-query path stems in `query-terms`, damp `>= 8`-importer hubs in `doc-expansion`, scale `ccae` as a true channel weight, apply empirical-Bayes shrinkage in `translation`, separate `v4` `xQuAD` `diversify` from normalized `v5` `VRisker`, restore `v3` `kindPrior` parity and top-30 QPP span in `two-stage`, and pre-prune soft items above 64 while preserving all `K` primary `FILES` anchors and `precisionGate` parity across `v4` and `v5`.

4. **Recalibrate `CORD` top-1 probabilities with recency-weighted 7x7 IRLS and unique-commit regime-shift gating.**
   Refining `ADR-286`, `CORD` adds `bm25fTop1Margin` and `logPoolSizeNorm` covariates, applies exponential recency weighting with a `0.25` feature-variance L2 floor, and runs Empirical-Bayes recent-block intercept/temperature recalibration gated on unique-commit regime shifts (`zDiff > 3.0`), preserving `TPCR = 0` and re-activating mode-matched `conformal-brief` confidence sets when `holdoutTop1Ece <= 0.05`.

## Consequences

- Severe regressions (`ΔRR <= -0.25`) dropped by `2.4x`–`2.9x` across both evaluated repositories (`full-v4`: `5.59% -> 2.05%` internal, `3.92% -> 2.38%` external; `full-v5`: `6.62% -> 2.28%` internal, `5.88% -> 3.29%` external), while synthetic `composite@1024/@2048` returned to `1.0000 / 1.0000` with `0` saturated rank-1 drops.
- `full-v5` cleared all `7/7` internal superiority gates (`27/31` total) and `full-v4` cleared `14/16` external gates (`6/7` superiority), while `v3` remained byte-frozen and every 10k/50k scale latency bar remained green.
