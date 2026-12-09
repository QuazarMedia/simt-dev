---
simt-affects: ["src/index/retrieval-mode.mjs", "src/index/map-v2.mjs", "src/commands/map.mjs", "src/commands/brief.mjs", "src/commands/index.mjs", "src/brief/assemble.mjs", "src/brief/multi.mjs", "src/mcp/tools-facts.mjs", "src/mcp/tools-read.mjs"]
simt-supersedes: []
---
# ADR-289 — Retrieval v5 opt-in verdict, default v3 retention, and zero-rebuild rollback

Status: accepted · 2026-12-01

## Context

`ADR-252`, `ADR-268`, `ADR-273`, and `ADR-274` require every paired stratum, multiplicity-adjusted superiority target, per-task severe regression cap (`<= 2.0%`, target `<= 1.8%`), calibration bar (`<= 0.040` top-1 ECE), and scale latency bar to clear before promoting a new retrieval mode to default. Plan 0008 `X18` evaluated the candidate `v5` engine across 876 paired tasks (12 strata × 26 arms × 3 replays) internally, 510 tasks across 3 strata on a held-out external multi-package TypeScript/JavaScript repository, and 10,000/50,000-file warm scale benchmarks.

## Rulings

1. **Retain `v3` as the default retrieval mode (`ADR-268`, `ADR-273`, `ADR-274`).**
   Default promotion of `v4` or `v5` is withheld because `X18` did not clear all promotion bars simultaneously:
   - `full-v4` achieved BH-corrected superiority across `lexical-120` (`R@10 +0.0526`, `q = 0.0367`), `lexical-heldout` (`+0.0469 / +0.0399`, `q <= 0.0367`), `identifier-masked` (`ΔMRR +0.1225`, `q = 0.0043`), `verbose-body` (`ΔMRR +0.0823`, `q = 0.0043`), `real-composite@2048` (`+0.1296`, `q = 0.0153`), and all 3 external strata (`q <= 0.024`), yet missed the severe regression cap (`5.59%` internal, `3.92%` external vs `<= 2.0%`), synthetic `composite@1024/@2048` (`0.6000/0.8000` vs `1.000`), and top-1 ECE (`0.1457` internal / `0.0624` external vs `<= 0.040`).
   - `full-v5` cleared all 10k/50k scale latency bars (5 of 7 beating stretch: 50k `map-v5` `114.0 ms`, `brief-v5` `101.1 ms`, `prompt-submit` p95 `123.0 ms`, `index-full` `26.48 s`, 1-file `index-incremental` `0.828 s`), `0` saturated rank-1 drops, `TPCR = 0`, candidate ECE `0.0106` / `0.0088`, and conformal coverage `0.9070`, yet recorded `6.62%` internal (`58/876`) and `5.88%` external (`30/510`) severe regressions (driven by `phase-fusion` margin compression, `.md`/ADR/plan `doc_link` edges in `hyper-walk`, and the `X13` `isExplicitArtifactOnlyQuery` verb regex gaps), missed synthetic `composite` `1.000`, and missed top-1 ECE `<= 0.040`.

2. **Ship the Plan 0008 zero-copy sidecar scale engine across all retrieval modes (`ADR-285`).**
   All modes (`v1`–`v5`, including default `v3`) benefit from `lexical.bmw`, `graph.csr` v2, dirty-worktree overlays, and cached fingerprint/generated-region metadata without altering `v3` output bytes.

3. **Expose `--retrieval v4` and `--retrieval v5` cleanly separated in `src/index/retrieval-mode.mjs` with zero-rebuild rollback.**
   `retrievalMode()` accepts `"v1"`, `"v2"`, `"v3"`, `"v4"`, and `"v5"` and defaults to `"v3"`. `resolveRetrievalLevers()` isolates the Plan 0007 `v4` lever set (`V4_DEFAULT_LEVERS`) from the Plan 0008 `v5` lever set (`V5_DEFAULT_LEVERS`), and switching `--retrieval v1|v2|v3|v4|v5` or `brief.retrieval` takes effect immediately on the same `.simt/local/` cache with byte-frozen `v3|v2|v1` output.

## Consequences

- Default `simt map` and `simt brief` users gain the full 10k/50k latency reduction (`v3` 50k `map` `93.3 ms`, `brief` `96.0 ms`) with zero severe-regression exposure and frozen `v3` accuracy.
- Consumers can opt into `--retrieval v4` (strongest overall real-history ranking and `real-composite@2048` gains in `X18`) or `--retrieval v5` (`PhaseGraph`, `HyperCodeWalk`, `CodeLSA`, `CCAE`, `ResLambdaGAM`, `CORD`, `VRisker`, `anchor-pack`) via CLI, MCP, or `brief.retrieval`, and roll back to `v3` immediately without rebuilding the index.
