# Plan 0026, EM06: commit vectors on the sealed panel

Run on 2026-12-24. **Verdict: go.** Ranking files through past commit messages passes every
condition of dev:ADR-318 in `v3`. The gain is real but modest: +0.034 in mean reciprocal rank
on plain-words prompts, against a bar of +0.03.

## What was run

- **Constants** were frozen in `ea350c06`, and the decision rule in `268c90c6`, before any
  ranking read this panel. It was read once.
- **Panel:** 404 past commits of httpx (135), hono (135) and bubbletea (134), each reworded as
  a user request by a writer who saw only the commit message. With the three existing strata
  that is 1,413 prompts. One rejected rewording was dropped before the run. The digests of the
  panel files are in dev:ADR-318.
- **Pipeline:** `scripts/qualify-retrieval.mjs`, suite `v5`, one index built at the parent of
  each commit, bundled model `simt-embed-v1-int8`. All 1,413 prompts ran in all eight arms.
- **Verdict:** `scripts/plain-words.mjs verdict` over the three runs.

## Go conditions

| Condition | Result | Verdict |
| --- | --- | --- |
| Plain-words gain over `v3` at least 0.03 | +0.034 | pass |
| Its 95% interval above 0 | +0.025 to +0.043 | pass |
| No existing stratum worse than its margin | lowest bound -0.001 (verbose-body) | pass |
| Severe-loss commits at most 3% | 8 of 404, 2.0% | pass |
| Beats the no-model control | +0.020 (+0.005 to +0.034) | pass |
| Beats the same control with the lead kept | +0.025 (+0.017 to +0.033) | pass |
| Scores higher than the shipped file vector | +0.023 (+0.011 to +0.036) | pass |

The interval of the gain includes values under 0.03. The bar asks for the measured gain to
reach 0.03 and for the interval to exclude 0, and both hold.

## Every arm, against `v3` without embeddings

A severe loss is a commit where any of its prompts loses 0.25 or more in reciprocal rank.

| Arm | Plain-words | Commit subject | Identifiers masked | Long body | Severe losses |
| --- | --- | --- | --- | --- | --- |
| Shipped file vector | +0.011 (-0.002 to +0.022) | +0.005 | -0.002 | -0.005 | 28 (6.9%) |
| Commit vectors only | +0.023 (+0.016 to +0.032) | +0.012 | +0.018 | +0.009 | 4 (1.0%) |
| **Both vectors (chosen)** | **+0.034 (+0.025 to +0.043)** | **+0.013** | **+0.014** | **+0.008** | **8 (2.0%)** |
| Control: keywords added again | +0.014 (-0.000 to +0.028) | +0.014 | +0.027 | +0.011 | 26 (6.4%) |
| The same control, lead kept | +0.009 (+0.002 to +0.015) | +0.008 | +0.010 | +0.008 | 7 (1.7%) |
| `v4` with commit vectors | +0.024 (+0.003 to +0.045) | +0.026 | +0.041 | +0.021 | 56 (13.9%) |
| `v5` with commit vectors | +0.037 (+0.015 to +0.059) | +0.031 | +0.059 | +0.025 | 47 (11.6%) |

`v3` without embeddings scored 0.508, 0.742, 0.375 and 0.538 on the four strata. The `v4` and
`v5` rows are reported only. They also contain everything else that separates those modes from
`v3`, so their losses are not the commit vectors' alone.

## Where the gain is

The chosen arm, on plain-words prompts. Splits by history and message length are thirds.

| Group | Tasks | `v3` | Gain | 95% interval | Severe losses |
| --- | --- | --- | --- | --- | --- |
| httpx | 135 | 0.522 | +0.032 | +0.017 to +0.049 | 2 |
| hono | 135 | 0.456 | +0.045 | +0.028 to +0.062 | 5 |
| bubbletea | 134 | 0.546 | +0.024 | +0.013 to +0.037 | 1 |
| Up to 864 earlier commits | 135 | 0.541 | +0.027 | +0.013 to +0.041 | 3 |
| 865 to 2,018 | 135 | 0.530 | +0.030 | +0.018 to +0.045 | 1 |
| More than 2,018 | 134 | 0.452 | +0.045 | +0.028 to +0.062 | 4 |
| Message up to 60 characters | 137 | 0.409 | +0.044 | +0.030 to +0.059 | 2 |
| 61 to 146 | 134 | 0.560 | +0.020 | +0.008 to +0.033 | 1 |
| More than 146 | 133 | 0.557 | +0.037 | +0.021 to +0.055 | 5 |

The interval is above 0 in every group. History size follows the repository (all of the largest
third is hono), so those two splits are not independent. The index holds at most the last 500
commits, whatever the length of the history.

## Cost

At the head of each repository, on a 16-core Mac that was running other work. Query times are
medians of ten, with the model already loaded.

| Repository | Files / commits embedded | Index without vectors | Added by `--embed` | Query without | Query with |
| --- | --- | --- | --- | --- | --- |
| httpx | 125 / 472 | 12.8 s | 2.0 s | 75 ms | 92 ms |
| hono | 561 / 466 | 22.3 s | 7.3 s | 106 ms | 115 ms |
| bubbletea | 269 / 460 | 14.1 s | 2.9 s | 32 ms | 39 ms |

Both kinds of vector add 0.5 to 1.8 MB to the index.

## Limits

- Three open-source libraries with English messages. A repository with few commits, or with
  messages that say little, was not tested.
- The prompts are reworded commit messages, not requests that users typed.
- This measures the order of files. It does not measure whether an agent finishes more tasks.
