---
simt-affects: ["src/index/retrieval-mode.mjs", "src/commands/map.mjs", "src/commands/brief.mjs", "src/commands/knowledge.mjs", "src/brief/assemble.mjs", "src/brief/multi.mjs", "src/mcp/tools-facts.mjs", "src/mcp/tools-read.mjs"]
simt-supersedes: []
---
# ADR-274 — Retrieval v4 opt-in, default-v3 retention, and zero-rebuild rollback

Status: accepted · 2026-11-29

## Context

Plan 0007 R20 (`docs/research/evidence/0007-benchmark-report.md`) evaluated retrieval v4 across 876 paired tasks on `simt-dev` (29 arms), 510 external tasks on a multi-package TypeScript/JavaScript application repository, and 10,000/50,000-file warm scale benchmarks. `full-v4` cleared 11 of 12 strata on non-inferiority, held severe regressions to `1.48%` (`<= 2%`), lost `0` saturated rank-1 tasks, improved composite MSC (`+0.0256` at 1 KiB, `+0.0298` at 2 KiB), and cleared all 10k/50k warm latency budgets (`89.0 ms` `map` p50, `156.9 ms` `brief` p50 at 50k). However, `identifier-masked` missed the non-inferiority margin (`-0.0155`, LB95 `-0.0439`) and the targeted superiority strata did not all clear simultaneously under BH correction.

## Rulings

1. **Ship `--retrieval v4` across CLI, MCP, and manifest opt-in (`brief.retrieval`).**
   `retrievalMode()` accepts `"v1"`, `"v2"`, `"v3"`, and `"v4"`. Selecting `"v4"` enables two-stage candidate generation, selective expansion, translation, commit-walk, change-grammar completion, calibrated log-odds fusion, guarded GAM reranking, protected-head diversification, conformal brief sizing, and exact leximin packing.
2. **Keep `v3` as the default (`ADR-268`) until every §2 promotion gate clears.**
   Under `ADR-273`, `retrievalMode()` continues to default to `"v3"` until `identifier-masked` and all targeted superiority strata clear BH-corrected gates simultaneously.
3. **Preserve zero-rebuild rollback across `v1`, `v2`, `v3`, and `v4` on the same v8 cache.**
   Switching `--retrieval v1|v2|v3|v4` or `brief.retrieval` takes effect immediately on the existing schema v8 SQLite cache without deleting or rebuilding it (`ADR-115`, `ADR-272`).

## Consequences

- Consumers can opt into v4 immediately via `--retrieval v4` or `"brief": { "retrieval": "v4" }`, especially for composite multi-subtask briefs where MSC gains are largest.
- Default `--retrieval v3` output remains byte-frozen against the R01 snapshot on the same v8 cache.
