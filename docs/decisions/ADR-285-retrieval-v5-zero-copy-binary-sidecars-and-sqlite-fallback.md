---
simt-affects: ["src/index/bmw-format.mjs", "src/index/bmw-index.mjs", "src/index/csr-snapshot.mjs", "src/index/csr-v2-sections.mjs", "src/index/csr-view.mjs", "src/index/csr-overlay.mjs", "src/index/csr-patch.mjs", "src/index/hyper-csr.mjs", "src/index/hyper-patch.mjs", "src/index/code-lsa.mjs", "src/index/code-lsa-patch.mjs", "src/index/live.mjs", "src/index/persist.mjs", "src/index/sqlite-read.mjs", "src/resolve/fingerprint-cache.mjs", "src/brief/assemble.mjs"]
simt-supersedes: []
---
# ADR-285 — Retrieval v5 zero-copy binary sidecars, incremental overlays, and SQLite fallback

Status: accepted · 2026-12-01

## Context

`ADR-272` introduced `graph.csr` alongside `index.sqlite` so warm graph queries avoid full-table SQLite scans at 50,000 files. Under Plan 0008, lexical BM25F scoring, entity and suffix lookups, conceptual coupling, heterogeneous commit hypergraph diffusion, latent semantic SVD projections, generated-region detection, and repository fingerprinting remained on SQLite row scans or per-invocation filesystem walks, leaving 50,000-file warm `map` at `204.8 ms`, `brief` at `415.7 ms`, `prompt-submit` p95 at `506.1 ms`, and 1-file incremental reindexing above one second.

## Rulings

1. **Extend `.simt/local/` with deterministic, atomically written binary sidecars.**
   `simt index` writes and maintains four zero-dependency (`ADR-012`), 8-byte aligned little-endian binary sidecars under `.simt/local/` alongside `index.sqlite` (`ADR-115`, `ADR-272`):
   - `lexical.bmw` and incremental `lexical.delta` (magic `SIMTBMW1`, Block-Max WAND postings and double-windowed BMMS exact BM25F section/field lengths);
   - `graph.csr` v2 (magic `SIMTCSR2`, adding open-addressed FNV-1a entity, stem, and suffix hash directories, reverse adjacency and per-file symbol-edge indexes, and precomputed top-16 conceptual neighbors);
   - `hyper.csr` (magic `SIMTHCG1`, degree-normalized heterogeneous commit, symbol, change-grammar, and document-link hypergraph CSR);
   - `latent.svd` (magic `SIMTSVD1`, deterministic rank-64 SPPMI-SVD quantized matrices and morphological subword bridge).

2. **Accelerate warm reads with lazy dirty-worktree overlays and cached metadata.**
   Queries open read-only views directly over the binary sidecars and apply lazy dirty-worktree overlays without materializing full 50,000-file JS object graphs. Repository fingerprinting reads `.simt/local/fingerprint.json` and `brief` reuses cached `generatedRegions` metadata stamped in `index.sqlite` / `graph.csr` when the index is current. One-file updates amortize sidecar maintenance via `lexical.delta`, targeted `graph.csr` / `hyper.csr` patches, and `latent.svd` fold-in.

3. **Preserve transparent SQLite fallback and regenerable cache semantics.**
   Every binary sidecar and JSON cache under `.simt/local/` is purely derived from the repository and `index.sqlite`, validated by `build` and `tree` stamps, written atomically via temporary file + rename, and never committed. Whenever a sidecar is missing, corrupt, or stale against `index.sqlite` `meta`, readers fall back transparently to SQLite without failing.

4. **Share the sidecar scale engine across every retrieval mode.**
   The `lexical.bmw`, `graph.csr` v2, dirty-overlay, and fingerprint/generated-region caches accelerate `v1`, `v2`, `v3`, `v4`, and `v5` uniformly without changing `v1`–`v3` ranking semantics.

## Consequences

- At 50,000 files on the Plan 0008 qualification suite (`X18`), the shared sidecar engine cuts default `v3` warm p50 `map` from `204.8 ms` to `93.3 ms` (`map-v5`: `114.0 ms`), `brief` from `415.7 ms` to `96.0 ms` (`brief-v5`: `101.1 ms`), `prompt-submit` p95 from `506.1 ms` to `123.0 ms`, and 1-file incremental reindexing to `0.828 s`.
- Deleting `.simt/local/` sidecars leaves `simt map`, `simt brief`, and `simt check` functional via SQLite fallback, and `simt index` regenerates them deterministically byte-for-byte.
