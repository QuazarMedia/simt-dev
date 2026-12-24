---
simt-affects: ["src/index/commit-vectors.mjs", "src/index/commit-dense.mjs", "src/index/channels.mjs", "src/index/map.mjs", "packages/bench/src/plain-words.mjs", "packages/bench/src/retrieval-contract.mjs", "scripts/qualify-retrieval.mjs"]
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
6. **The first result found without vectors keeps the lead.** The channel may change every
   position but the first. It reads the 30 closest commits, raises each distance to the fourth
   power, returns at most 40 files and is fused at weight 0.70, with its agreement boost capped
   at 1.25. In `v3` the file vector stays, at weight 1.5. There is no confidence escape.
7. **The no-model control is reported twice.** It is the keyword commit channel at the same
   weight, once without the guard of ruling 6 and once with it. The channel passes only if it
   beats both on plain-words prompts, with each 95% interval above 0. If it beats only one, the
   owner decides.

## How the constants were chosen

EM05 compared a fixed set on the development panel: 210 commits, 70 each from three
repositories, each with up to four prompts. The gain is in mean reciprocal rank on plain-words
prompts over `v3` without embeddings. A severe loss is a commit where any prompt loses 0.25.

| Ranking | Gain | 95% interval | Severe losses |
| --- | --- | --- | --- |
| File vector, as shipped | +0.043 | +0.022 to +0.063 | 5.2% |
| Commit vectors at 0.70 | +0.083 | +0.054 to +0.117 | 7.1% |
| Commit vectors at 0.35 | +0.060 | +0.037 to +0.085 | 3.8% |
| Both vectors, 0.70 | +0.119 | +0.082 to +0.160 | 7.6% |
| Commit vectors at 0.70, lead kept | +0.053 | +0.038 to +0.070 | 1.0% |
| Commit vectors at 0.35, lead kept | +0.037 | +0.027 to +0.049 | 0.0% |
| **Both vectors, 0.70, lead kept** | **+0.066** | **+0.049 to +0.085** | **1.0%** |
| Both vectors, 0.35, lead kept | +0.052 | +0.039 to +0.069 | 0.0% |

- A threshold of 0.6 on the confidence of the commit ranking changed no figure. It was reached
  on 4 of 804 prompts.
- Beside guarded commit vectors the file vector added +0.013 (+0.006 to +0.021), so it stays.
- The chosen ranking beat the control by +0.035 (+0.021 to +0.049) when both kept the lead, and
  by +0.009 (-0.015 to +0.032) when only the channel did. That is why ruling 7 asks for both.
- The lead-kept rows were computed from saved rankings of the real pipeline. The chosen one was
  then run again with the guard in place: +0.067 (+0.050 to +0.085), 1.0% severe losses.

EM06 reads this sealed panel, which no ranking had read when these constants were frozen:

| Repository | Plain-words tasks | SHA-256 of the panel file |
| --- | --- | --- |
| httpx | 135 | `e75fea9e4cd687c99b4c2b79fb46e240df0ab72279fbb56c4a717d84ff2c588a` |
| hono | 135 | `d0fa819e0439857d615eb0288c7a2638aa6a363cefdecb6755382af3b1fd6b5f` |
| bubbletea | 134 | `90795f06e6d4f33461b1f0d0aa38c2818bdc11723db0404b4644627c1f995e00` |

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
