---
simt-affects: ["src/brief/exact-pack.mjs", "src/brief/submodular.mjs", "src/brief/multi.mjs", "src/brief/assemble.mjs", "src/brief/conformal.mjs"]
simt-supersedes: []
---
# ADR-288 — Anchor-first two-tier leximin brief packing and precision-gated role projection

Status: accepted · 2026-12-01

## Context

`ADR-266` and `ADR-277` established Nash-fair brief packing and exact leximin knapsack DP (`<= 64` items, `<= 8192` B, `<= 12` subtasks). Under tight `1,024 B` and `2,048 B` budgets on multi-subtask prompts, single-tier subtask counting allowed cheap auxiliary lines (`TESTS` or `CAUTIONS`) to satisfy a subtask's coverage slot while dropping its primary `FILES` anchor, and unconditional role projection on multi-clause prompts displaced rank-1 implementation files with tests, docs, or configs.

## Rulings

1. **Enforce anchor-first two-tier exact leximin submodular packing (`anchor-pack`).**
   Refining `ADR-266` and `ADR-277`, `v5` exact brief packing maximizes covered subtasks in strict two-tier lexicographic order: first the count of subtasks with a selected primary `FILES` anchor, second total facet coverage across subtasks, and third a 4-term submodular Nash welfare utility bounded within the exact DP state budget (`<= 4 ms`), falling back to greedy Nash (`ADR-266`) when item, budget, or subtask limits are exceeded.

2. **Gate subtask role projection by precision and deduplicate inter-subtask hubs.**
   Under `--retrieval v4` and `--retrieval v5` composite briefs, `precisionGate` protects rank-1 direct code hits from being displaced by `tests`, `docs`, or `config` projection unless the subtask is an explicit artifact-only request (and its leading clause is not a `code` task), while inter-subtask nugget deduplication suppresses repeated cross-subtask hub entries so distinct subtasks retain budget for unique evidence.

## Consequences

- In `X18` paired comparisons, `anchor-pack` lifted synthetic `composite@2048` by `+0.1667` (`0.8000` vs `0.6333` without `anchor-pack`), and `precisionGate` lifted `real-composite@2048` by `+0.118` to `+0.146` with facet coverage `FC@2048` reaching `1.0000`.
- `X18` forensics also isolated a narrow verb-regex omission in `isExplicitArtifactOnlyQuery` (`migrate` missing from the `config` verb list and leading `test` missing from the `tests` regex), which caused synthetic `composite@1024` (`0.6000`) and `@2048` (`0.8000`) to miss `1.000` (`ADR-289`).
