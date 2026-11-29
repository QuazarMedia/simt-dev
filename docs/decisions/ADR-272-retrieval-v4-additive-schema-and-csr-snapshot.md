---
simt-affects: ["src/index/persist.mjs", "src/index/csr-snapshot.mjs", "src/index/live.mjs", "src/index/store.mjs"]
---
# ADR-272 — Index schema v8 adds retrieval v4 tables, FTS columns, and a graph.csr sidecar

Status: accepted · 2026-11-29

## Context

`ADR-115` established additive schema migration on the SQLite cache so newer
features can evolve without breaking rollback (`--retrieval v3|v2|v1`). On
50,000-file repositories, hydrating `sources`, `nodes`, `edges`, `symbol_edges`,
`file_hits`, and `cochange` from SQLite rows on every warm `map` or `brief`
invocation dominates latency, while retrieval v4 adds learned and structural
tables (`translation_model`, `commit_graph`, `change_grammar`, `calibration`,
`ranker`, `conformal`) and document-expansion FTS columns (`history_terms`,
`anchor_terms`).

## Rulings

1. **Keep SQLite schema version 8 with additive migrations.** New v4 tables and
   optional `fts` columns (`history_terms`, `anchor_terms`) are added via
   idempotent `create table if not exists` / `alter table` checks stamped in
   `meta`, never breaking `v3`, `v2`, or `v1` readers on the same cache.
2. **Write `.simt/index/graph.csr` alongside `index.sqlite` on `simt index`.**
   The binary snapshot encodes paths, file metadata, HITS scores, import edges,
   cochange rows, symbols, and symbol edges in aligned little-endian typed arrays
   with a header stamped by `build` and `tree` digests.
3. **Hydrate lazily and fall back cleanly.** Readers open `.simt/index/graph.csr`
   with a single read and validate its `build` and `tree` stamps against
   `index.sqlite` `meta`. Missing or stale snapshots fall back transparently to
   the existing SQLite path, and live worktree edits overlay dirty files on top.
4. **Preserve zero runtime dependencies (`ADR-012`).** Both the binary CSR
   format and all additive SQLite tables use only Node built-in modules and
   `node:sqlite`.

## Consequences

- Warm 50k graph queries avoid full-table SQLite scans and JS object hydration
  for untouched nodes.
- `--retrieval v3|v2|v1` continues to produce byte-identical outputs on caches
  containing v4 tables, columns, and `graph.csr`.
