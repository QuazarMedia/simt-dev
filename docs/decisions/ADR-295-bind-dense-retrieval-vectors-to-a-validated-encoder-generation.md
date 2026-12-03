---
simt-affects: ["src/index/encoder.mjs", "src/index/embed-builtin.mjs", "src/index/vector-store.mjs", "src/index/vectors.mjs", "src/index/store.mjs", "src/index/persist.mjs", "src/local/config.mjs"]
simt-supersedes: []
---
# ADR-295 — Bind dense retrieval vectors to a validated encoder generation

Status: accepted · 2026-12-04

## Context

The previous dense cache keyed rows by blob and model name. Switching adapters or replacing model and tokenizer bytes could reuse old rows under the same name. A failed batch could also commit the rows computed before the failure, and cosine scoring compared vectors of different lengths.

## Ruling

1. **Identify vectors by encoder and dimensions.** Hash the builtin model, tokenizer, configuration and inference source together with the input layout, dimensions and batch policy. For HTTP, use the resolved endpoint, configured model, model reported by the service, dimensions and optional revision. Set `local.embed.revision` when the server changes encoder weights or preprocessing behind a stable model name.

2. **Publish one compatible vector generation at a time.** Validate every batch before writing and replace a generation in one transaction. Same-generation updates reuse unchanged blobs. Rows with no identity are regenerated on the next explicit dense index build.

3. **Match query and stored vector identity before scoring.** Require the same encoder identity and dimensions, finite float32 values and a nonzero norm. A query with inadequate dense evidence uses the existing sparse ranking.

## Consequences

- `--embed` remains the explicit switch under ADR-131 and ADR-292. The same identity feeds the qualification cache and the production vector path.
