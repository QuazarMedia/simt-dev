---
simt-affects: ["src/index/commit-vectors.mjs", "src/index/commit-dense.mjs", "src/index/map.mjs", "packages/bench/src/plain-words.mjs", "packages/bench/src/retrieval-contract.mjs", "scripts/qualify-retrieval.mjs"]
simt-supersedes: [{ adr: "ADR-224", ruling: 1, source: "dev", digest: "sha256:4f0e44d520e48d0a575c720139ea23ca689067f4868146efbea7e3e9ff2bd335" }]
---
# ADR-318 — Embeddings rank files through past commit messages

Status: accepted · 2026-12-24

## Context

The embedding channel compares a prompt with one vector per file, built from the path and the
start of the file. Used alone it scores a mean reciprocal rank of 0.15 to 0.22. dev:ADR-224
ruling 1 asks it to raise recall@10 by 10 points before it could ship on. The best arm
measured since gained about 3 points on `v3`, so no channel of this kind could pass.

Plan 0026 section 2 measured another use of the same model on 126 past commits of two
repositories, reworded as user requests. Comparing the prompt with past commit messages, and
crediting the files those commits changed, raised `v3`'s mean reciprocal rank from 0.381 to
0.420 (+0.038, 95% interval +0.005 to +0.073). Its severe losses were 4 of 126, above the 3%
cap of dev:ADR-307. The weights were chosen on that data, so it is not a qualification.

The owner accepted the opt-in, the bar and the panel below on 2026-12-22.

## Rulings

1. **A commit's embedded text is its raw subject, a newline and its body.** The body is cut
   where the keyword commit index cuts it. The commits are the ones that index holds. A
   vector is keyed by commit SHA and bound to one encoder generation (dev:ADR-295).
2. **A file is credited by the commits that changed it.** A commit's similarity is its
   cosine's distance from the mean of the scan, in standard deviations. The closest commits
   are weighted by a power of that distance and by the age decay and size penalty of the
   keyword commit channel. A file scores mostly by its best commit and partly by its second.
   The channel runs only when embeddings are requested (ADR-341).
3. **The bar for the channel is measured on plain-words prompts.** These are past commits
   reworded as user requests by a writer who sees only the commit message. On them the
   channel must raise mean reciprocal rank over `v3` without embeddings by at least 0.03, with
   the 95% interval above 0. No existing stratum may be worse than its margin (dev:ADR-306
   ruling 3), and severe-loss commits stay within 3% (dev:ADR-307). This replaces the
   10-point recall bar.
4. **The bar is a release gate, not a runtime switch.** `simt map --recall` reports its
   figures against the bar and never changes a default. `--embed` never consults the verdict.
   Changing the shipped default takes its own record. These parts of dev:ADR-224 ruling 1 are
   kept.
5. **The panel that decides holds repositories by at least two other owners.** It shares no
   commit with the data the channel was designed or tuned on. It runs once, with constants
   frozen in an earlier commit (dev:ADR-306 ruling 6).

## Consequences

- `plain-words` joins the benchmark with reciprocal rank as its primary endpoint and a
  declared spread of 0.20. A gain of 0.03 at 80% power needs about 350 tasks.
- A repository with little history, or with commit messages that say little, gets little from
  the channel.
- If the channel misses the bar, no surface opts in to it.

## Rejected

- **Keep the 10-point recall bar.** No arm measured comes near it, so it decides nothing.
- **Judge the channel on commit-message prompts alone.** They share their vocabulary with the
  code and the history, which hides the case embeddings are for.
