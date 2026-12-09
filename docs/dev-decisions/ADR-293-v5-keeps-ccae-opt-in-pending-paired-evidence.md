---
simt-affects: ["src/index/retrieval-mode.mjs", "src/index/ccae.mjs", "src/index/training-channels.mjs"]
simt-supersedes: []
---
# ADR-293 — V5 keeps CCAE opt-in pending paired evidence

Status: accepted · 2026-12-03

## Context

With the S02 guard applied, original and guarded cross-channel consensus-anchored expansion (CCAE) both had 6 severe drops on 135 internal development queries and 4 on 66 external queries. The off arm had 4 and 3 respectively. Expansion improved internal masked-query MRR by about 0.012 and cost external verbose-query MRR by 0.029. Frozen v3 remains the default under ADR-291.

## Ruling

Use the off arm as the v5 retrieval and training baseline. The qualification harness measures guarded expansion explicitly through `+ccae` and `full-v5+ccae`. Require independent anchor families, reduce the weight of one-anchor vocabulary-gap expansion, and bound its residual contribution where the candidate has direct lexical evidence. Retain the guard only in explicit comparison arms until paired evidence justifies revisiting v5's feature set. Continue to use the promotion criteria from ADR-273 and ADR-291.

## Consequences

Existing indexes still support all retrieval modes. New v5 training examples follow the v5 baseline without CCAE. Benchmarks can compare enabled and disabled expansion over the same support state. S09 measures the complete selected stack, including models refitted using the final training rules.
