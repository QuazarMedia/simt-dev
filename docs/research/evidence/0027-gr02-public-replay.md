# Plan 0027, GR02: the guarded replay on four public repositories

Run on 2026-12-25. **Verdict: stop.** Neither challenger meets the go conditions of plan 0027.
Both fail the first condition (an average gain above that of shipped `v5`, with the interval
above 0) and the second (severe-loss commits at most 2.5%). Both pass the third. By the plan's rule, M3 to M10 are
dropped and the research note is closed.

## Go conditions

Pooled over the 480 scored commits. A severe loss is a commit where any ranking task loses
0.25 or more in reciprocal rank against `v3`.

Challenger `+hyper-walk`:

| Condition | Result | Verdict |
| --- | --- | --- |
| 1. Average gain minus that of `v5` above 0, 95% interval above 0 | -0.0153 (-0.0266 to -0.0042) | fail |
| 2. Severe-loss commits at most 2.5% (12 of 480) | 13 of 480, 2.71% | fail |
| 3. No repository stratum negative against `v3` with its interval below 0 | none; lowest mean is fastify verbose-body, -0.0128 (-0.0405 to +0.0115) | pass |
| **Go** |  | **no** |

Challenger `full-v4`:

| Condition | Result | Verdict |
| --- | --- | --- |
| 1. Average gain minus that of `v5` above 0, 95% interval above 0 | +0.0039 (-0.0080 to +0.0156) | fail |
| 2. Severe-loss commits at most 2.5% (12 of 480) | 16 of 480, 3.33% | fail |
| 3. No repository stratum negative against `v3` with its interval below 0 | none; lowest mean is httpx lexical-heldout, -0.0051 (-0.0297 to +0.0199) | pass |
| **Go** |  | **no** |

## What was run

- **Protocol:** the frozen protocol of plan 0027, run once. No package code, constant or input
  changed after the first ranking.
- **Repositories:**
  - encode/httpx at `e347fb5e93b91f7cf63a575f595f33db8d90fe20`
  - honojs/hono at `602ee7762c7fe2e1152a64ab963fdd38f190c0a7`
  - charmbracelet/bubbletea at `5fa601554ac54b88b389c6a313866229d1f07bac`
  - fastify/fastify at `683453c4734ec0e15e11de66d1ce659a232a9776`
- **Panels:** `scripts/replay-guarded.mjs mine --commits 220`, which calls `mineV4Corpus` with no
  limit on masked and verbose tasks. Only the three ranking strata ran.
- **Ranking:** `scripts/qualify-retrieval.mjs`, mode `quality`, suite `v5`, arms `full-v3`,
  `full-v4`, `full-v5` and `+hyper-walk`, package decisions frozen at `35bca1de`, no embeddings.
  Selecting `full-v5` also ran its leave-one-out arms, which this report does not use.
- **Code:** evaluator and baseline checkout both at `abecab33970a632caa0862a55ce425398ffe6ba3`,
  Node 26.7.0.
- **Verdict:** `scripts/replay-guarded.mjs verdict` over the four receipts, challengers
  `+hyper-walk` and `full-v4`, shipped `full-v5` and `full-v4`. Two runs gave the same bytes.
- **Time order:** each repository's first 100 commits only train the gate. The other 120 are
  scored, and the gate is refitted every 20.

Tasks per panel:

| Repository | Identifiers masked | Lexical held-out | Long body | All | Panel sha256 |
| --- | --- | --- | --- | --- | --- |
| httpx | 219 | 220 | 126 | 565 | `7235dc0492aa24c9cf172d29694c8faab0e47c4e7bf609764d48a4ede9f7a4e9` |
| hono | 187 | 220 | 114 | 521 | `fa078f888a4e2409610bc1750fe91c429373d4d6147d3bbf8328da71d5c09774` |
| bubbletea | 212 | 220 | 149 | 581 | `5b253dc3ab940543298518efd4c4a9bf7fb8c4b7b1798cbaace0edc3259d2029` |
| fastify | 219 | 220 | 130 | 569 | `99f0a9a6d8bdbef9a29f8a90cf01e4b0b060c07a35cfc01884bf41cf1ec53182` |
| all | 837 | 880 | 519 | 2236 |  |

## Guarded challengers

Gains are mean differences in reciprocal rank against `v3`, with 95% intervals from commits drawn
with replacement. The average is the mean of the three strata.

### `+hyper-walk` with the gate

| Repository | Severe losses | Identifiers masked | Lexical held-out | Long body | Average |
| --- | --- | --- | --- | --- | --- |
| httpx | 1 (0.83%) | +0.0199 (+0.0001 to +0.0412) | +0.0122 (-0.0106 to +0.0364) | +0.0208 (-0.0066 to +0.0558) | +0.0176 (+0.0008 to +0.0366) |
| hono | 0 (0.00%) | +0.0167 (-0.0047 to +0.0429) | +0.0357 (+0.0100 to +0.0645) | +0.0035 (-0.0044 to +0.0117) | +0.0186 (+0.0058 to +0.0337) |
| bubbletea | 6 (5.00%) | +0.0241 (-0.0043 to +0.0542) | +0.0231 (-0.0069 to +0.0554) | -0.0082 (-0.0430 to +0.0309) | +0.0130 (-0.0066 to +0.0343) |
| fastify | 6 (5.00%) | +0.0644 (+0.0326 to +0.0992) | +0.0046 (-0.0122 to +0.0230) | -0.0128 (-0.0405 to +0.0115) | +0.0187 (+0.0034 to +0.0344) |
| **Pooled** | 13 (2.71%) | +0.0318 (+0.0186 to +0.0459) | +0.0189 (+0.0064 to +0.0318) | -0.0016 (-0.0154 to +0.0133) | +0.0164 (+0.0080 to +0.0253) |

| Repository | Swaps made | Better | Worse | Severe losses without swaps | Average minus shipped `v5` |
| --- | --- | --- | --- | --- | --- |
| httpx | 29 | 11 | 1 | 0 | -0.0396 (-0.0616 to -0.0188) |
| hono | 32 | 10 | 0 | 0 | -0.0051 (-0.0290 to +0.0196) |
| bubbletea | 34 | 15 | 6 | 0 | -0.0177 (-0.0395 to +0.0034) |
| fastify | 27 | 10 | 6 | 0 | -0.0057 (-0.0272 to +0.0159) |
| **Pooled** | 122 | 46 | 13 | 0 | -0.0153 (-0.0266 to -0.0042) |

### `full-v4` with the gate

| Repository | Severe losses | Identifiers masked | Lexical held-out | Long body | Average |
| --- | --- | --- | --- | --- | --- |
| httpx | 4 (3.33%) | +0.0131 (-0.0083 to +0.0354) | -0.0051 (-0.0297 to +0.0199) | +0.0513 (+0.0114 to +0.0963) | +0.0198 (+0.0010 to +0.0400) |
| hono | 1 (0.83%) | +0.0351 (+0.0099 to +0.0652) | +0.0598 (+0.0271 to +0.0953) | +0.0296 (+0.0078 to +0.0559) | +0.0415 (+0.0260 to +0.0587) |
| bubbletea | 9 (7.50%) | +0.0527 (+0.0128 to +0.0926) | +0.0557 (+0.0138 to +0.0985) | +0.0628 (+0.0143 to +0.1174) | +0.0571 (+0.0284 to +0.0861) |
| fastify | 2 (1.67%) | +0.0470 (+0.0221 to +0.0753) | +0.0128 (-0.0017 to +0.0303) | +0.0145 (-0.0107 to +0.0450) | +0.0248 (+0.0116 to +0.0394) |
| **Pooled** | 16 (3.33%) | +0.0370 (+0.0221 to +0.0522) | +0.0308 (+0.0156 to +0.0472) | +0.0391 (+0.0200 to +0.0600) | +0.0356 (+0.0258 to +0.0463) |

| Repository | Swaps made | Better | Worse | Severe losses without swaps | Average minus shipped `v5` |
| --- | --- | --- | --- | --- | --- |
| httpx | 37 | 11 | 4 | 0 | -0.0375 (-0.0610 to -0.0160) |
| hono | 58 | 19 | 1 | 0 | +0.0178 (-0.0072 to +0.0432) |
| bubbletea | 91 | 36 | 11 | 0 | +0.0263 (+0.0042 to +0.0493) |
| fastify | 20 | 8 | 2 | 0 | +0.0003 (-0.0206 to +0.0208) |
| **Pooled** | 206 | 74 | 18 | 0 | +0.0039 (-0.0080 to +0.0156) |

## `v4` and `v5` as shipped

The same scored commits, with no merge and no gate.

### Shipped `v4`

| Repository | Severe losses | Identifiers masked | Lexical held-out | Long body | Average |
| --- | --- | --- | --- | --- | --- |
| httpx | 10 (8.33%) | +0.0046 (-0.0228 to +0.0311) | -0.0101 (-0.0442 to +0.0216) | +0.0628 (+0.0210 to +0.1104) | +0.0191 (-0.0040 to +0.0425) |
| hono | 6 (5.00%) | +0.0201 (-0.0153 to +0.0559) | +0.0400 (-0.0023 to +0.0828) | +0.0336 (+0.0116 to +0.0598) | +0.0312 (+0.0081 to +0.0532) |
| bubbletea | 14 (11.67%) | +0.0580 (+0.0140 to +0.1005) | +0.0534 (+0.0099 to +0.0970) | +0.0488 (-0.0054 to +0.1058) | +0.0534 (+0.0213 to +0.0855) |
| fastify | 10 (8.33%) | +0.0580 (+0.0259 to +0.0919) | +0.0003 (-0.0286 to +0.0283) | +0.0115 (-0.0179 to +0.0440) | +0.0233 (+0.0055 to +0.0417) |
| **Pooled** | 40 (8.33%) | +0.0356 (+0.0179 to +0.0534) | +0.0209 (+0.0031 to +0.0394) | +0.0370 (+0.0166 to +0.0593) | +0.0312 (+0.0196 to +0.0438) |

### Shipped `v5`

| Repository | Severe losses | Identifiers masked | Lexical held-out | Long body | Average |
| --- | --- | --- | --- | --- | --- |
| httpx | 6 (5.00%) | +0.0606 (+0.0283 to +0.0955) | +0.0239 (-0.0091 to +0.0577) | +0.0873 (+0.0382 to +0.1425) | +0.0573 (+0.0318 to +0.0845) |
| hono | 9 (7.50%) | +0.0428 (-0.0046 to +0.0927) | +0.0134 (-0.0270 to +0.0525) | +0.0150 (-0.0000 to +0.0335) | +0.0237 (-0.0015 to +0.0482) |
| bubbletea | 16 (13.33%) | +0.0362 (-0.0040 to +0.0760) | +0.0589 (+0.0215 to +0.0980) | -0.0029 (-0.0598 to +0.0518) | +0.0307 (+0.0040 to +0.0583) |
| fastify | 14 (11.67%) | +0.0764 (+0.0381 to +0.1169) | +0.0108 (-0.0220 to +0.0451) | -0.0137 (-0.0543 to +0.0276) | +0.0245 (+0.0011 to +0.0474) |
| **Pooled** | 45 (9.38%) | +0.0545 (+0.0344 to +0.0742) | +0.0267 (+0.0090 to +0.0458) | +0.0139 (-0.0076 to +0.0367) | +0.0317 (+0.0192 to +0.0448) |

## Sensitivity (reported only, decides nothing)

The plan names two reconstructed gates, found by matching a figure of the research note. Both
take the two leads as a share of the challenger's top score, and read the history support of
`v3`'s first file from the challenger's list. A then swaps at or above the lowest accepted
training probability. B doubles the L2 penalty.

Each was built in a scratch copy of `guarded-replay.mjs` that was not committed. On the archived
simt-social receipt, with `full-v4` as challenger, both gave the note's 3 severe-loss commits and
gains of +0.0639 (identifiers masked), +0.0131 (lexical held-out) and +0.0544 (long body). The
literal gate gave 4, +0.0654, +0.0116 and +0.0602, as the plan records.

`+hyper-walk`, pooled. The repository order is httpx, hono, bubbletea, fastify.

| Gate | Severe losses | By repository | Masked | Held-out | Long body | Average | Average minus `v5` | Swaps / better / worse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Literal gate (decides) | 13 (2.71%) | 1, 0, 6, 6 | +0.0318 | +0.0189 | -0.0016 | +0.0164 (+0.0080 to +0.0253) | -0.0153 (-0.0266 to -0.0042) | 122 / 46 / 13 |
| Reconstruction A: swap at or above | 13 (2.71%) | 1, 0, 6, 6 | +0.0285 | +0.0168 | -0.0016 | +0.0146 (+0.0063 to +0.0232) | -0.0171 (-0.0284 to -0.0058) | 105 / 41 / 13 |
| Reconstruction B: L2 penalty 6 | 13 (2.71%) | 1, 0, 6, 6 | +0.0296 | +0.0178 | -0.0016 | +0.0153 (+0.0069 to +0.0239) | -0.0164 (-0.0274 to -0.0053) | 113 / 43 / 13 |

`full-v4`, pooled:

| Gate | Severe losses | By repository | Masked | Held-out | Long body | Average | Average minus `v5` | Swaps / better / worse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Literal gate (decides) | 16 (3.33%) | 4, 1, 9, 2 | +0.0370 | +0.0308 | +0.0391 | +0.0356 (+0.0258 to +0.0463) | +0.0039 (-0.0080 to +0.0156) | 206 / 74 / 18 |
| Reconstruction A: swap at or above | 13 (2.71%) | 3, 1, 8, 1 | +0.0359 | +0.0318 | +0.0408 | +0.0362 (+0.0263 to +0.0467) | +0.0045 (-0.0072 to +0.0161) | 190 / 72 / 15 |
| Reconstruction B: L2 penalty 6 | 15 (3.12%) | 3, 2, 8, 2 | +0.0370 | +0.0308 | +0.0408 | +0.0362 (+0.0262 to +0.0469) | +0.0045 (-0.0072 to +0.0161) | 201 / 74 / 17 |

**Neither reconstruction reverses the verdict.** Under both, each challenger passes and fails the
same conditions as under the literal gate.

## Independent check

A separate throwaway script recomputed shipped `v4` and `v5` straight from the four receipts,
ordering commits with `git rev-list --first-parent`. For each repository and pooled, the
severe-loss commits, the gain of each stratum and the average equal those above (gains within
0.000001).

## Observations

These are not go conditions and do not change the verdict.

- The merge without swaps had 0 severe-loss commits with `+hyper-walk` and 0 with `full-v4`.
  Every severe loss of a guarded challenger here comes with a swap.
- Guarded, severe-loss commits are 13 (2.71%) and 16 (3.33%). Shipped, they are
  40 (8.33%) for `v4` and 45 (9.38%) for `v5`.
- `+hyper-walk` is one commit over the cap. It would still fail on the first condition.

## Limits

- Four open-source libraries and frameworks, 120 scored commits each. A repository's interval
  rests on 120 commits.
- The prompts are built from commit messages, not typed by users.
- Composite prompts did not run.
- This measures the order of files, not whether an agent finishes more tasks.
- The gate was trained on 100 to 200 earlier commits per repository. Longer histories were not
  tried.
- The receipts and panels are not in this repository.
