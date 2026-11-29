---
simt-affects: ["src/brief/conformal.mjs", "src/brief/exact-pack.mjs", "src/brief/assemble.mjs", "src/brief/multi.mjs", "src/mcp/tools-facts.mjs", "src/mcp/schemas.mjs"]
---
# ADR-277 — Conformal retrieval sets, confidence reporting, and exact leximin brief packing

Status: accepted · 2026-11-29

## Context

`ADR-266` introduced Nash-fair greedy brief packing and symbol-scope spans in v3. Under tight budgets or multi-subtask prompts, greedy `bytes^0.75` pricing can drop a subtask's sole evidence line, and fixed file-count cutoffs ignore whether the ranker is confident (`1-2` files) or uncertain (`> 6` files).

## Rulings

1. **Size `brief` file sets using a stored split-conformal threshold.**
   At index time, `conformal_v4` records the `(1 - α)` quantile `τ̂` (`α = 0.1`) of `1 - P̂(best gold)` on held-out tasks. At query time under `--retrieval v4`, the prediction set `{ d : P̂(d) >= 1 - τ̂ }` selects deep mode (`1-2` files with scope spans) vs breadth mode (`> 6` files).
2. **Expose `confidence` as an additive JSON field (`ADR-236`).**
   `brief --json` and MCP `brief` include `confidence: { setSize, alpha, topProbability }` when conformal state is active under `v4`, without altering existing v1–v3 keys.
3. **Pack briefs with exact leximin knapsack + Nash tie-breaking within bounds.**
   When `items <= 64`, `budget <= 8192`, and subtasks `<= 12`, `exactPack` solves a lexicographic DP maximising covered-subtask count first and Nash welfare second using exact byte costs, falling back to greedy Nash (`ADR-266`) above those bounds.

## Consequences

- Composite prompts preserve min-subtask coverage at tight byte budgets (`1 KiB` and `2 KiB`).
- Consumers and agents can inspect `confidence` on both CLI and MCP `brief` outputs.
