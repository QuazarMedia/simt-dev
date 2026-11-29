---
simt-affects: ["src/index/vectors.mjs", "src/index/map-v2.mjs", "src/index/calibrate.mjs"]
---
# ADR-278 — Dense embedding channel stays opt-in behind the named local adapter

Status: accepted · 2026-11-29

## Context

`ADR-075` and `ADR-090` established that semantic embeddings are optional and never run in the default path without a locally configured adapter. Retrieval v4 introduces calibrated log-odds fusion (`ADR-276`), which can incorporate a dense cosine channel cleanly when enabled.

## Rulings

1. **Keep the dense channel opt-in behind `embed: true` and the named local adapter.**
   When `embed` is enabled and embeddings exist, cosine similarity enters v4 calibrated fusion (`ADR-276`) as one additional calibrated channel (`dense`).
2. **Preserve zero-socket, zero-vector-read defaults.**
   When `embed` is not enabled or no adapter is configured, retrieval v4 performs no embedding socket call and no vector table read, leaving default `v4` and `v3` outputs unchanged.

## Consequences

- Repositories without an embedding adapter pay zero latency or dependency cost.
- Teams with a local embedding adapter can evaluate and use calibrated dense+lexical fusion without altering default behavior.
