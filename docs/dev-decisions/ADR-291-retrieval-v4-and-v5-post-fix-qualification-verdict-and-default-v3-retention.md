---
simt-affects: ["src/index/retrieval-mode.mjs", "src/index/map-v2.mjs", "src/commands/map.mjs", "src/commands/brief.mjs", "src/brief/assemble.mjs", "src/mcp/tools-facts.mjs", "src/mcp/tools-read.mjs"]
simt-supersedes: []
---
# ADR-291 — Retrieval v4 and v5 post-fix qualification verdict and default v3 retention

Status: accepted · 2026-12-02

## Context

`ADR-252`, `ADR-268`, `ADR-273`, and `ADR-289` require paired statistical superiority (`BH q <= 0.05`), `<= 2.00%` severe per-task regressions (`ΔRR <= -0.25`), `1.0000` synthetic `composite` coverage, `0` saturated rank-1 drops, `<= 0.040` top-1 calibration ECE, and warm 10k/50k scale compliance across both internal and held-out external repositories before changing the default retrieval mode. Following the 22-lever repairs settled in `ADR-290`, full paired qualification ran with `0` missing observations across `876` internal tasks (12 strata × 29 `v4` arms and 26 `v5` arms × 3 replays), `547` tasks across 4 real-history strata on a held-out external multi-package TypeScript/JavaScript repository, `20`-seed shuffled-noise trials, and 10k/50k warm scale benchmarks.

## Rulings

1. **Retain `v3` as the default retrieval mode (`ADR-268`, `ADR-289`).**
   Default promotion of `v4` and `v5` remains withheld because neither candidate cleared every hard promotion gate across both repositories simultaneously:
   - `full-v5` passed `27/31` internal gates (clearing all `7/7` superiority gates: `lexical-heldout` `+0.0358 R@10 / +0.0347 MRR`, `identifier-masked` `+0.0401 / +0.0528`, `verbose-body` `+0.0466 / +0.0406`, `real-composite` `MSC@2048 +0.1042`, `composite` `1.0000 / 1.0000` with `facet@1024 +0.0489`, `0` saturated rank-1 drops) and `12/16` external gates (all 4 strata non-inferior, `4/7` superior), yet missed the `<= 2.00%` severe-drop cap (`2.28%` internal, `3.29%` external) and `lexical-120` lower-CI `-0.010` bound.
   - `full-v4` passed `14/16` external gates (`6/7` superiority gates: `lexical-heldout` `+0.0227 / +0.0492`, `identifier-masked` `+0.0178 / +0.0421`, `verbose-body` `MRR +0.0378`, `real-composite` `MSC@2048 +0.1194`) and `24/31` internal gates (`4/7` superiority, `composite` `1.0000 / 1.0000`, `0` saturated drops), yet narrowly missed the `<= 2.00%` severe-drop cap (`2.05%` internal, `2.38%` external) and `lexical-120` / `lexical-legacy-30` non-inferiority bounds.
   - Multi-base `CORD` calibration cleared candidate ECE (`0.0151`–`0.0209 <= 0.025`), `TPCR = 0`, and split-conformal coverage (`0.9074`–`0.9085` inside `[0.88, 0.94]`), and reached `0.0317` top-1 ECE at `HEAD` on the external repository (`0.0669` internal), while historical multi-base mean top-1 ECE remained `0.0625`–`0.1153` vs the `<= 0.040` bar; synthetic shuffled-noise adoption remained `0/20` (`0%`) for both modes.

2. **Ship repaired opt-in `--retrieval v4` and `--retrieval v5` with verified zero-rebuild switching and scale parity.**
   Consumers can select `--retrieval v4` or `--retrieval v5` (or set `brief.retrieval` in `simt.json`) over the shared `.simt/local/` cache without rebuilding, and switch back to byte-frozen `v3`, `v2`, or `v1` at any time. Warm 50k latency clears every budget (`index-full` `30.12 s`, 1-file `index-incremental` `0.971 s`, `map-v4` `112.64 ms`, `map-v5` `120.51 ms`, `brief-v4` `99.74 ms`, `brief-v5` `101.25 ms`, `prompt-submit` p95 `145.91 ms`).

## Consequences

- Default `simt map` and `simt brief` users remain on byte-frozen `v3` with zero severe-regression exposure and full zero-copy sidecar speed (`ADR-285`).
- Teams opting into `--retrieval v4` or `--retrieval v5` receive verified multi-point gains on real-history, vocabulary-gap, verbose-body, and multi-subtask composite prompts (`composite@1024/@2048 = 1.0000`) with `2.4x`–`2.9x` fewer severe drops than prior `v4`/`v5` builds and instant zero-rebuild rollback.
- Future qualification work targeting default promotion has an isolated, measured remaining target: reducing `ccae` severe drops (removing `ccae` alone lowered `full-v5` severe rate to `1.94%` internal / `2.38%` external, clearing `28/31` and `14/16` gates), tightening `translation`/`commit_ir` head guards, and lowering historical multi-base top-1 ECE below `0.040`.
