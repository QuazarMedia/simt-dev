---
simt-affects: ["packages/embed/package.json", "src/index/embed-builtin.mjs", "src/index/store.mjs", "src/index/map.mjs", "src/index/persist.mjs", "src/local/client.mjs", "src/local/config.mjs", "src/commands/local.mjs", "src/commands/repoindex.mjs", "scripts/qualify-retrieval.mjs", "docs/guides/retrieval.md", "docs/guides/workspace-shapes.md", "CHANGELOG.md"]
simt-supersedes: []
---
# ADR-292 — builtin embedding is a bundled model channel, and the shipped build says when it is absent

Status: accepted · 2026-12-03

## Context

`local.embed` gained a second mode: `builtin` runs `simt-embed-v1-int8` (all-MiniLM-L6-v2,
INT8, 384 dimensions) in-process through `onnxruntime-node`, with the model and its
tokenizer in `packages/embed/models/`. No socket is opened, which is what makes the mode
different from the OpenAI-compatible endpoint the HTTP mode already had.

The adapter is not in the shipped bytes. The npm tarball is built from `package.json`
`files`, which does not list `packages/`; the single-file SEA payload is the same list; and
`@simt-dev/embed` is `private: true` with a `file:` devDependency. A 23 MB model in a 2.1 MB
tarball would also be a different packaging story than the one this repository tells.

Nothing said any of that. The mode was accepted config, this repository's own `simt.json`
declared it, and a consumer who copied that line got a channel that could not load — answered,
at the time, with zero vectors that the index cached as answers.

## Rulings

1. **Builtin mode is a checkout channel.** It ships in the source tree under `packages/embed`
   and is reachable only where that package is installed as a devDependency. It is not in the
   npm tarball, the SEA binary, or a Homebrew/PyPI install, and the tarball stays at its
   current size.

2. **An absent adapter is reported, never substituted.** Every call answers `null` (or a
   build state of `unavailable`) with the reason and its cause, the index writes no vector,
   `simt index --embed` fails with that reason and a remedy chosen for the cause, `simt local
   doctor` reports `unavailable` with the same remedy, and a manifest naming a model this
   build does not bundle is refused by name. A zero vector is not an answer and must never
   satisfy the embedding cache.

3. **The model's configuration is the model's identity.** Special-token ids, truncation
   length and vocabulary come from `tokenizer.json`; `config.json` supplies the hidden size.
   Reading an id as a vocabulary key was the defect this record follows (ids 7886/9402 in
   place of [CLS]/[SEP]).

4. **A stored vector measures the model in the batch it ran in.** The INT8 session is not
   shape- or batch-invariant: the same text at 128 and 32 padded positions measures cosine
   0.9944, and a row's vector moves by about 0.6% when a row of a different length shares the
   batch. Changing batch composition or length bucketing is a reindex and a measured recall
   number, not a free speedup.

5. **An empty dense channel is unmeasured, not zero.** `measureRecall` reports the vector and
   query counts and returns `embedDelta: null` with a reason when no stored vector carries a
   signal; `scripts/qualify-retrieval.mjs` refuses an embed arm whose index holds none. The
   bar is a release gate (ADR-224), so a channel that did not run cannot be the number that
   clears or blocks it.

## Consequences

- `docs/guides/retrieval.md` states the channel, its 128-token truncation and the batch
  caveat; `docs/guides/workspace-shapes.md` names it as checkout-only.
- `test/embed-tokenizer.test.mjs` asserts ids rather than shapes, and
  `test/embed-builtin.test.mjs` asserts the unavailable contract and the index state it
  produces.
- Publishing `@simt-dev/embed` as an installable package is a new decision with its own size
  and registry story; nothing in this record assumes it.

## Rejected

- **Shipping the model in the npm tarball.** Rejected: 23 MB against a 2.1 MB tarball, a
  native `onnxruntime-node` binary per platform, and the core package's empty dependency set.
- **Falling back to the HTTP endpoint when the adapter is missing.** Rejected: it would send
  repository text to a server nobody configured.
- **Zero vectors as "nothing to do".** Rejected: they are indistinguishable from an answer
  and were cached as one, so the channel never retried.
- **Bucketing to the batch maximum now.** Rejected for this record: 4.1x throughput measured,
  but every stored vector changes; it needs a reindex and a recall measurement (ruling 4).
