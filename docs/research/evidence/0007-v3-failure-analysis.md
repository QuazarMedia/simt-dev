# Plan 0007 evidence — where retrieval v3 misses on mined commits

Read-only diagnostic run at `b5c9ad15` on macOS arm64 with Node `v26.13.1`. Each task is a
commit mined from this repository's history: the subject line is the query, the gold set is
the non-test files the commit modified, and ranking runs on a checkout of the commit's parent
(`task.base`), indexed with `reindex(dir, { fielded: true })` and ranked with `rankMapV2`
under the full-v3 options (`commitIr`, `conceptMap`, `qppFusion`, `sdm`, `hitsWalk`) and
`explain: true`. Metrics are `gradeRanking` from `packages/bench/src/retrieval-metrics.mjs`.
The diagnostic scripts were throwaway; slice `R04` turns this trace into a reproducible
`qualify-retrieval.mjs forensics` mode.

## Samples

| Sample | Mined from | Tasks | v2 Recall@10 / MRR | v3 Recall@10 / MRR |
| --- | --- | ---: | ---: | ---: |
| A — the Plan 0006 stratum | baseline `8c38faf` | 30 | 0.380 / 0.491 | **0.398 / 0.516** |
| B | `b5c9ad15` | 30 | 0.470 / 0.550 | 0.554 / 0.554 |
| C | `b5c9ad15` | 120 | 0.475 / 0.545 | 0.552 / 0.605 |

Sample A reproduces the published figures to six decimals. The benchmark mines its lexical
tasks from whichever baseline checkout it is given, so the task set — and the number — moves
with the baseline; A and B share no reason to agree.

## Recall collapses with change-set size (A)

| Gold files | Tasks | v3 Recall@10 | v3 MRR |
| --- | ---: | ---: | ---: |
| 1 | 8 | 0.75 | 0.70 |
| 2 | 2 | 0.50 | 0.51 |
| 3–4 | 4 | 0.31 | 0.20 |
| 5–9 | 14 | 0.24 | 0.44 |
| 10+ | 2 | 0.20 | 1.00 |

Sample C has the same shape: 0.63–0.74 at 1–4 gold files, 0.41 at 5–9, 0.24 at 10+.

## Failure taxonomy (A, the 14 tasks with v3 RR < 0.5)

Rule-based flags over the recorded output; a task can carry several.

| Category | Flagged | Primary |
| --- | ---: | ---: |
| Broad change-set (gold ≥ 5 files) | 8 | 8 |
| Gold outside the top 30 or unranked | 3 | 3 |
| Gold is non-code (`md`, `yml`, `json`, `css`) | 4 | 2 |
| `commit_ir` lifts an unrelated file above the gold | 3 | 0 |
| Top-1 is a hub with more importers than the gold | 3 | 0 |
| Query vocabulary absent from the gold's path and content | 1 | 0 |

Sample C (40 tasks with RR < 0.5) adds: non-code gold 12, entity hijack by a common word 4,
`commit_ir` pull 6, docs file at top-1 3, and one benchmark-harness module at top-1 on 7
tasks because its vocabulary ("QPP", "SDM", "fusion") covers many queries.

## Mechanisms

1. **The lexical list is cut to 30 before fusion** (`LIMIT = 30`, `src/index/map-v2.mjs`).
   Of 148 gold files in A, 49 have a raw BM25F hit but no `bm25f` vote — median raw rank
   59 — and 18 more are past the raw 200. Of the 32 gold files v3 never ranks, 30 share a
   non-stopword query term with their own path or content: the ceiling is candidate depth,
   not vocabulary.
2. **Pseudo-relevance feedback and the concept map never run on real queries.** All 150
   tasks in A and C report `feedback.reason = "direct-lexical"`, so `conceptExpansions` is
   empty everywhere and leaving `conceptMap` out changes no ranking.
3. **`commit_ir` is the dependable gain.** Removing it costs 0.038 mean RR on A (helps 5,
   hurts 3) and 0.035 on C (helps 31, hurts 9); it is among the top-1's channels on 20/30
   and 69/120 tasks.
4. **QPP fusion is unstable.** Its sign flips between samples: on A it helps 7 and hurts 7
   (removing it raises mean RR by 0.005); on C it helps 35 and hurts 27 (removing it lowers
   mean RR from 0.605 to 0.577). It accounts for 4 of A's 8 and 17 of C's 21 tasks where v3
   is worse than v2.
5. **Documentation gold is nearly unreachable.** In A, 40 of 53 `md` gold files miss the top
   30 (code: 32 of 84). `stemBoosts` and the file-graph allow-list drop meta-docs outside a
   docs intent, so a doc that a code change also edits can arrive only through BM25F.

## Candidate ceiling

| Sample | Gold files never in the top 30 | `md` | `mjs` |
| --- | ---: | ---: | ---: |
| A | 78 / 148 (53%) | 40 / 53 | 32 / 84 |
| B | 72 / 184 (39%) | 12 / 23 | 50 / 145 |
| C | 236 / 636 (37%) | 55 / 127 | 144 / 416 |

## Limits of this evidence

- A has 30 tasks: one task moves a mean by about 0.03. C is the better effect-size sample,
  but it is mined from `b5c9ad15`, and a baseline-mined 120 was not run.
- Taxonomy flags are automatic, not hand-labelled.
- Leave-one-out and single-flag runs toggle options inside `rankMapV2` on a graph loaded with
  every artefact present.
