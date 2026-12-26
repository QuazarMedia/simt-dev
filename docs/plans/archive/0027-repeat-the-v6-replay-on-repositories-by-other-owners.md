# Plan 0027 — Repeat the v6 replay on repositories by other owners

Status: **closed** — 2 row(s): 2 Complete · 2026-12-25

## 1. Scope

Lanes: replay, measure

This plan is milestone M1 of [the v6 research note](../../research/archive/2026-12-21-retrieval-v6-a-guarded-challenger-over-the-v3-ranking.md).
It rebuilds the note's replay, runs it on four public repositories, and says whether `v6` is worth
building. It adds no retrieval mode and changes no ranking.

## 2. Decision basis

- The note's sections "The proposed design" and "How the replay was done" define the method.
- dev:ADR-183: a bar declared after the numbers is not a bar. The protocol below was committed
  before any of these repositories was ranked for it.
- dev:ADR-306 and dev:ADR-307 define a severe loss and its cap.
- dev:ADR-317 ruling 2: `v4` and `v5` are not scored again on the simt-social panel. The check in
  GR01 only re-reads that panel's archived lists.
- dev:ADR-318 already measured on these four repositories, for commit vectors. No part of `v6` was
  chosen on them.

### Frozen protocol

| Repository | Commit | Changes code and documents together, newest 220 usable commits |
| --- | --- | --- |
| encode/httpx | `e347fb5e93b91f7cf63a575f595f33db8d90fe20` | 42 |
| honojs/hono | `602ee7762c7fe2e1152a64ab963fdd38f190c0a7` | 6 |
| charmbracelet/bubbletea | `5fa601554ac54b88b389c6a313866229d1f07bac` | 6 |
| fastify/fastify | `683453c4734ec0e15e11de66d1ce659a232a9776` | 31 |

- **Panel:** `mineV4Corpus` over the newest 220 usable commits of each, with every masked and
  verbose task it can mine. Only the three ranking strata run.
- **Arms:** `full-v3`, `full-v4`, `full-v5` and `+hyper-walk`, suite `v5`, package decisions frozen
  at `35bca1de`.
- **Challengers:** `+hyper-walk` and `full-v4`, each with the note's gate unchanged. The gate takes
  the first 100 commits of each repository as training only and refits every 20.
- **Go** needs one challenger to meet all three conditions on the pooled scored commits:
  1. its average RR gain minus that of `full-v5` is above 0, with the 95% interval above 0;
  2. at most 2.5% of commits are a severe loss on ranking tasks;
  3. no repository has a ranking stratum whose mean against `full-v3` is negative with its interval
     below 0.
- **Otherwise stop.** M3 to M10 are dropped and the research note is closed.
- No constant, input or repository changes after the first ranking.

**Added after GR01 and before any of the four repositories was ranked.** Read literally, the note's
gate gives `v4` as the challenger 4 severe-loss commits on simt-social and gains of +0.0654, +0.0116
and +0.0602, where the note has 3, +0.0639, +0.0131 and +0.0544. Both shipped modes match the note
exactly. GR01 searched 122 combinations of other readings, and two match all four figures. Both take
the two leads as a share of the challenger's top score, and read the history support of `v3`'s first
file from the challenger's list. One then swaps at or above the lowest accepted training probability;
the other doubles the L2 penalty.

- **The literal gate decides.** It is what the note specifies.
- **Both reconstructions are reported beside it and decide nothing**, because they were found by
  matching a result. If either would reverse the verdict, the report says so.

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: rebuild** | GR01 |
| **1: measure** | GR02 |

## 4. Tracker

| ID | Slice | Lane | Tier | Files | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GR01 | rebuild the guarded replay and reproduce the archived figures | replay | M | `packages/bench/src/guarded-replay.mjs`, `scripts/replay-guarded.mjs`, `test/bench-guarded-replay.test.mjs` | — | Complete | 50c3b287232bab2f61aa8e45115224e9171c0b85 |
| GR02 | run the replay on four public repositories and decide go or stop | measure | M | `docs/research/evidence/0027-gr02-public-replay.md` | GR01 | Complete | bbd345bc921ab972ff924bf08e16085ccc890d71 |

### GR01 — rebuild the guarded replay and reproduce the archived figures

Pure functions for the bounded merge, history support, the seven-input swap gate, its threshold,
the walk-forward evaluation and the three go conditions. A script with two commands: `mine` writes
a pinned panel, and `verdict` reads finished runs and prints the report as JSON. Reuse the
existing metric, bootstrap and receipt helpers.

**Accept.** A property test over generated lists shows that a merge without a swap never loses 0.25
or more in RR. Over the archived simt-social receipt, with the first 100 commits as training, 325
commits are scored; `v5` and `v4` as shipped have 34 and 43 severe-loss commits; and `v4` as the
challenger matches the note's 3 severe-loss commits and its gains of +0.0639, +0.0131 and +0.0544.
Any difference left is reported with its cause, and nothing is tuned to remove it. Two runs give
the same bytes.

**Files.** `packages/bench/src/guarded-replay.mjs`, `scripts/replay-guarded.mjs`, `test/bench-guarded-replay.test.mjs`

**Verify.** `node --test test/bench-guarded-replay.test.mjs`

### GR02 — run the replay on four public repositories and decide go or stop

Run the frozen protocol once and write the report.

**Accept.** The report gives severe-loss commits and the gain per stratum, for each repository and
pooled, for both challengers and for `v4` and `v5` as shipped. It states each go condition's result
and the verdict that follows from them.

**Files.** `docs/research/evidence/0027-gr02-public-replay.md`

**Verify.** `node bin/simt.mjs plan lint`
