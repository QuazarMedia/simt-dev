---
simt-affects: ["src/index/calibrate.mjs", "src/index/map-v2.mjs"]
---
# ADR-276 — Retrieval v4 fusion is calibrated log-odds with QPP as a calibration covariate

Status: accepted · 2026-11-29

## Context

`ADR-264` introduced post-retrieval QPP adaptive fusion in v3 using heuristic channel weights and NQC/top-gap multipliers. Adding new v4 channels (`translation`, `commit_walk`, `dense`) requires combining heterogeneous scores on a common, interpretable probability scale rather than tuning ad-hoc weights per channel.

## Rulings

1. **Calibrate each channel by monotone PAV within QPP tertile buckets.**
   For each channel `θ`, QPP tertile `b`, and rank bin `r`, the empirical hit probability `P̂_{θ,b}(r)` is estimated with Laplace `(1, 1)` smoothing and Pool-Adjacent-Violators monotone non-increasing projection.
2. **Fuse channels in log-odds (`nats`) with bounded shrinkage.**
   `logit P(d) = logit π + Σ_θ λ_θ · (logit P̂_{θ,b}(rank_θ(d)) - logit π)`, with shrinkage `λ_θ ∈ {0.25, 0.5, 0.75, 1}` fitted by coordinate descent on held-out log-loss. QPP acts as the calibration bucket covariate `b` rather than a direct score multiplier.
3. **Degrade to v3 QPP fusion when calibration is unadopted.**
   When `calibration_v4` is absent or unadopted, `rankMapV2` falls back to v3 QPP fusion (`ADR-264`).

## Consequences

- Channel contributions in `map --explain` are expressed in comparable log-odds nats.
- New channels enter fusion through the same calibrated probability interface without manual weight retuning.
