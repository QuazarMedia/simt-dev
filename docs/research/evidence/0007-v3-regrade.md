# Plan 0007 evidence — real v3 composite and impact-governance regrade (R01)

Run on macOS arm64 (`darwin`) with Node `v26.13.1` against the pinned `8c38faf35a8c45ca7f38757b9132c909cdfa77ef` baseline checkout after fixing `scripts/qualify-retrieval.mjs` to pass `retrieval: 'v3'` (rather than `'v2'`) to `assembleBrief`, `impact`, and `why` for the `full-v3` arm (`brief-v3` in scale evaluation also updated from `'v2'` to `'v3'`).

## Regraded `composite` stratum (30 tasks, 3 replays)

| Budget | Metric | `baseline-v1` | `full-v2` | `+nash-pack` (v2) | Prior reported `full-v3` (actually v2) | Real `full-v3` (`retrieval: 'v3'`) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1024 | `minSubtaskCoverage` | 0.066667 | 0.833333 | 0.833333 | 0.833333 | **1.000000** |
| 1024 | `meanSubtaskRecall` | 0.202778 | 0.979167 | 0.979167 | 0.979167 | **1.000000** |
| 1024 | `facetCompleteness` | 0.214444 | 0.733333 | 0.811111 | 0.798889 | **0.771111** |
| 1024 | `budgetFit` | 1.000000 | 1.000000 | 1.000000 | 1.000000 | **1.000000** |
| 2048 | `minSubtaskCoverage` | 0.066667 | 0.933333 | 0.900000 | 0.900000 | **1.000000** |
| 2048 | `meanSubtaskRecall` | 0.272222 | 0.991667 | 0.987500 | 0.987500 | **1.000000** |
| 2048 | `facetCompleteness` | 0.346667 | 0.898889 | 0.911111 | 0.911111 | **0.905556** |
| 2048 | `budgetFit` | 1.000000 | 1.000000 | 1.000000 | 1.000000 | **1.000000** |
| 4096 | `minSubtaskCoverage` | 0.066667 | 0.933333 | 0.933333 | 0.933333 | **1.000000** |
| 4096 | `meanSubtaskRecall` | 0.272222 | 0.991667 | 0.991667 | 0.991667 | **1.000000** |
| 4096 | `facetCompleteness` | 0.346667 | 0.916667 | 0.916667 | 0.916667 | **0.916667** |
| 4096 | `budgetFit` | 1.000000 | 1.000000 | 1.000000 | 1.000000 | **1.000000** |

Note: routing `full-v3` composite subtasks through `retrieveSubtasks(..., { v3: true })` lifts `minSubtaskCoverage` from `0.833333 / 0.900000 / 0.933333` to `1.000000` at all three budgets, recovering `composite-025` as well as every other synthetic composite task.

## Regraded `impact-governance` stratum (30 tasks, 3 replays)

| Metric | `baseline-v1` | `full-v2` | `v2-candidate` | Real `full-v3` (`retrieval: 'v3'`) |
| --- | ---: | ---: | ---: | ---: |
| `precisionAt10` | 0.600000 | 1.000000 | 1.000000 | **1.000000** |
| `recallFull` | 0.750000 | 1.000000 | 1.000000 | **1.000000** |
| `hubNoiseRatio` | 0.400000 | 0.000000 | 0.000000 | **0.000000** |
| `governancePrecision` | 1.000000 | 0.666667 | 0.666667 | **0.666667** |
| `governanceRecall` | 1.000000 | 0.666667 | 0.666667 | **0.666667** |

Note: `impact` and `why` produce identical structural accuracy (`recallFull = 1.000000`, `hubNoiseRatio = 0.000000`) under `v3` and `v2`. On `governancePrecision` and `governanceRecall`, both `full-v2` and `full-v3` currently score `0.666667` (2 of 3 expected items) on the current `HEAD` due to rule/ADR selection behavior on the synthetic governance fixture.

## `lexical` reference check (30 mined commits from `8c38faf`)

| Metric | `baseline-v1` | `full-v2` | `full-v3` |
| --- | ---: | ---: | ---: |
| `recallAt10` | 0.313574 | 0.380267 | **0.398335** |
| `reciprocalRank` | 0.456377 | 0.491242 | **0.516250** |
| `ndcgAt10` | 0.309242 | 0.321382 | **0.369745** |

## Golden v3 freeze

`test/retrieval-v3-freeze.test.mjs` freezes a 40-query panel spanning `lexical`, `vocabulary-gap`, `zero-overlap-symptom`, `error-literal`, `entity`, `docs-governance`, and `composite` strata against `test/fixtures/retrieval-v3/freeze.json` (`rankMapV2` rankings, `--explain` channel tables, and `brief --json` packets under `--retrieval v3`).
