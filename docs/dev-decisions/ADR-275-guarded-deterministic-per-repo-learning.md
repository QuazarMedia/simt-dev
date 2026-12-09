---
simt-affects: ["src/index/training.mjs", "src/index/ranker.mjs", "src/index/translation.mjs", "src/index/change-grammar.mjs"]
---
# ADR-275 — Per-repository history learning is deterministic, quantised, and adoption-guarded

Status: accepted · 2026-11-29

## Context

Retrieval v3 used fixed global weights across all repositories. Repositories differ sharply in vocabulary, commit hygiene, and change-set coupling, yet learning per-repository parameters risks overfitting small or noisy histories, introducing floating-point non-determinism, or hiding opaque weights behind a black box.

## Rulings

1. **Learn per-repository parameters only from that repository's own history at index time.**
   Models (`translation_model`, `change_grammar`, `calibration_v4`, `ranker_v4`, `conformal_v4`) are mined exclusively from the repository's own commits and index artefacts, with no network calls, no cross-repo leakage, and no runtime dependencies (`ADR-012`, `ADR-013`).
2. **Enforce determinism and bounded quantisation.**
   Training uses rolling-origin folds (`70/30` oldest-train split), canonical sorted iteration orders, fixed round counts, and quantisation (`1e-6` for probabilities/scores, `1e-4` for lookup tables and priors) so repeated `simt index` runs and reordered inputs produce byte-identical v8 tables.
3. **Require held-out guarded adoption.**
   Every fitted ranker is evaluated on the held-out fold against v3 order; it is adopted (`ranker_adoption_v4.adopted = 1`) only when `LB95(ΔMRR) > 0` and severe regressions (`ΔRR <= -0.25`) are `<= 2%`. Otherwise `adopted = 0` is stored and v4 falls back to v3 ranking order.
4. **Keep every learned contribution inspectable.**
   `map --explain` and `simt index` report the adoption decision, channel log-odds nats, and per-feature GAM bin contributions.

## Consequences

- Repositories with noisy or small commit histories safely fall back to v3 order instead of degrading under an overfit ranker.
- Every v8 learned artefact is reproducible byte-for-byte across runs and diffable in SQLite.
