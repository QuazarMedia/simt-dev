# Plan 0016 S09 benchmark report (sparse v4, sparse v5 and optional dense requalified on internal, external and sealed panels)

Run on macOS arm64 (`darwin`) with Node `v26.7.0`.
Candidate evaluator: `16900b7d7661a80d499305162b3a359d446e2ce9` (this slice's worktree HEAD, including the `test/rules` suite split).
Baseline for every paired comparison: `b5c9ad154529198185621b6e22b74122b018a5b1` (the frozen Plan 0015 baseline both suites pin, `packages/bench/data/freeze.json`).
Sweep window: `2026-12-07T02:37:12Z` → `2026-12-07T06:51:37Z` (4 h 14 m 25 s), eight sequential runs, all eight `exit=0`. A first attempt at `02:35:04Z` was stopped after 2 minutes when the panel checkouts were found at different `HEAD`s than the pins; only the cache prefix existed, so the restarted sweep reused nothing but preindexed bases.

Every quality run uses a 1,000-resample paired bootstrap against frozen `full-v3`, a non-inferiority margin of `0.010`, and Benjamini–Hochberg at `q <= 0.05`. All six quality runs report `0` missing observations, seed `1366761510`, and the same evaluator and baseline.

| Run | Window | Wall |
| --- | --- | ---: |
| `internal-v4` | 02:37:12 → 03:33:48 | 56 m 36 s |
| `external-v4` | 03:33:48 → 05:23:27 | 1 h 49 m 39 s |
| `sealed-v4` | 05:23:27 → 05:55:47 | 32 m 20 s |
| `internal-v5` | 05:55:47 → 06:13:10 | 17 m 23 s |
| `external-v5` | 06:13:10 → 06:35:21 | 22 m 11 s |
| `sealed-v5` | 06:35:21 → 06:46:11 | 10 m 50 s |
| `scale-v4` | 06:46:11 → 06:48:52 | 2 m 41 s |
| `scale-v5` | 06:48:52 → 06:51:37 | 2 m 45 s |

## Panels

| Panel | Source | Tasks | Strata | Unique base commits | Manifest `sha256` |
| --- | --- | ---: | --- | ---: | --- |
| Internal | `packages/bench/data/v4-tasks.json` (`e6af30a6…`) plus 180 tasks built at run time by `buildRetrievalCorpus(b5c9ad15, { includeV3: true })` | 876 | 12 | 288 | `8d4b33c25cc417fa5c468a4f42b9404a236c12e33c30aa1d74cd017c97c17a87` |
| External | frozen `../simt-app` panel, baseline `e4131f13c381436335435c51cd39ecdbb880036e` | 547 | 4 | 210 | `f0b9baff1792d8b012fa0f9755aeb68f0d617cc6cbed20e217755a7d9925f068` |
| Sealed confirmation | `../simt-echo` at `e4fa94438e18ce6616bfa8ede050c0a73dd4c620`, mined by `mineV4Corpus` R02 defaults | 547 | 4 | 210 | `a5248b242b2296761d66409528478f5a8af122c3ded7bce0ae41b580ffbf12e6` |

The internal denominator is the 696-task frozen manifest (`identifier-masked` 150, `lexical-120` 120, `lexical-heldout` 210, `lexical-legacy-30` 30, `real-composite` 36, `verbose-body` 150) plus the 180 generated tasks (`composite`, `vocabulary-gap`, `zero-overlap-symptom`, `error-literal`, `scale-50k`, `impact-governance`, 30 each); the builder's 30 `lexical` tasks are excluded because the frozen strata replace them. The external and sealed panels are `lexical-heldout` 210, `identifier-masked` 150, `verbose-body` 150, `real-composite` 37. The sealed panel shares no gold path with the internal or external panels; only the positional `real-composite-NNN` ids coincide.

Checkout drift is inert. At run time `../simt-app` was at `3f97339dcf7057b92c259021cd661e628a008f80` and `../simt-echo` at `b691d862102b7e398529cadec968c0ae9117b3ae`, neither equal to its pinned panel baseline; `loadV4Corpus` verifies the manifest's `baseline` object exists in the checkout (`git cat-file -e`) and never reads `HEAD`, so the run qualifies the archived task set, not whatever the checkout happens to contain. `--corpus-manifest` was passed on all four non-internal runs.

## Method

```sh
node scripts/qualify-retrieval.mjs "$baseline" "$out/internal-v4" quality --suite v4
node scripts/qualify-retrieval.mjs "$baseline" "$out/external-v4" quality --suite v4 --corpus-repo "$external" --corpus-manifest "$panels/external.json"
node scripts/qualify-retrieval.mjs "$baseline" "$out/sealed-v4" quality --suite v4 --corpus-repo "$sealed" --corpus-manifest "$panels/sealed.json"
node scripts/qualify-retrieval.mjs "$baseline" "$out/internal-v5" quality --suite v5
node scripts/qualify-retrieval.mjs "$baseline" "$out/external-v5" quality --suite v5 --corpus-repo "$external" --corpus-manifest "$panels/external.json"
node scripts/qualify-retrieval.mjs "$baseline" "$out/sealed-v5" quality --suite v5 --corpus-repo "$sealed" --corpus-manifest "$panels/sealed.json"
node scripts/qualify-retrieval.mjs "$baseline" "$out/scale-v4" scale --suite v4
node scripts/qualify-retrieval.mjs "$baseline" "$out/scale-v5" scale --suite v5
```

`SIMT_CACHE_DIR` is shared across the sweep; index bases are namespaced by a digest of `{corpus, evaluator, fielded, encoder}`, so v5 reuses v4's preindexed SQLite bases for the same panel (`707` completed bases in total) while panels, and sparse versus dense, never share a namespace. The `v4` suite has 30 arms (29 evaluated: 14 single levers, `full-v4`, `full-v4+dense`, and 13 leave-one-out arms); `v5` has 28 arms (27 evaluated: 8 single levers, `full-v4`, `full-v4+dense`, `full-v5`, `full-v5+dense`, `full-v5+ccae`, and 14 leave-one-out arms). Determinism shows in the numbers: `full-v4`, evaluated as its own suite on the internal panel and again inside the v5 suite, produces identical gate outcomes and deltas in both runs.

**Replay count — deviation.** The harness exposes no replay-count option: one run evaluates each task once per arm, and the plan's "three replays" is not expressible through `scripts/qualify-retrieval.mjs`. Each panel and suite was therefore swept once. The independent `full-v4` evaluation inside the v5 suite is the reproducibility check that stands in for the repeats; a literal three-run repeat would need two more full sweeps (roughly seven hours on this machine) and is not included here.

## Automated gates (31 internal, 16 external)

Each evaluated arm gets 31 gates on the internal panel and 16 on each real-history panel, exactly as the plan requires. `full-v3` is the paired reference and carries no gates. The harness's run-level `gates.cleared` is the conjunction over every arm, so it is `false` for any ablation sweep in which one arm misses one gate; the per-arm count is the result that matters.

A gate passes only when the bootstrap non-inferiority (or superiority) test holds at the declared margin and survives BH, so a gate can fail even where its BH `q` is below `0.05`; the recorded `value` is the lower 95 % bound of the favourable paired delta, which is why a negative value can sit beside a positive point estimate. The point estimates, intervals and `q` values are in the paired tables below. For the ledger gate the value is the severe share (`ΔRR <= -0.25`), and for the saturated gate it is the count of tasks that lost rank 1 in a saturated stratum.

## Gate outcomes by arm

Every evaluated arm, per panel: gates passed out of the applicable set, and the severe-regression share. Failing-gate detail for each arm is in `gates.json`; the headline arms' failures are enumerated in the verdicts.


### `v4` suite

| Arm | internal gates | external gates | sealed gates | severe internal | severe external | severe sealed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `full-v3` | — | — | — | — | — | — |
| `+two-stage` | 19/31 | 4/16 | 5/16 | 0.57% | 1.28% | 0.91% |
| `+selective-expansion` | 17/31 | 4/16 | 3/16 | 1.71% | 3.29% | 2.74% |
| `+translation` | 16/31 | 5/16 | 4/16 | 0.80% | 0.91% | 0.55% |
| `+commit-walk` | 18/31 | 6/16 | 6/16 | 3.08% | 2.38% | 3.29% |
| `+change-grammar` | 19/31 | 6/16 | 5/16 | 0.46% | 0.18% | 0.55% |
| `+query-terms` | 17/31 | 6/16 | 6/16 | 0.80% | 1.28% | 0.55% |
| `+doc-expansion` | 16/31 | 7/16 | 5/16 | 0.68% | 0.18% | 0.55% |
| `+calibrated-fusion` | 17/31 | 7/16 | 5/16 | 0.80% | 0.91% | 0.55% |
| `+gam-ranker` | 18/31 | 7/16 | 5/16 | 0.46% | 0.18% | 0.55% |
| `+diversify` | 18/31 | 7/16 | 5/16 | 0.46% | 0.18% | 0.55% |
| `+conformal-brief` | 23/31 | 9/16 | 9/16 | 0.11% | 0.00% | 0.00% |
| `+exact-pack` | 23/31 | 8/16 | 9/16 | 0.11% | 0.18% | 0.00% |
| `+role-projection` | 23/31 | 10/16 | 9/16 | 0.23% | 0.00% | 0.00% |
| `+dense-calibrated` | 14/31 | 7/16 | 1/16 | 2.40% | 1.65% | 2.56% |
| `full-v4` | 19/31 | 13/16 | 7/16 | 3.08% | 3.84% | 3.84% |
| `full-v4+dense` | 19/31 | 14/16 | 8/16 | 3.42% | 3.66% | 4.39% |
| `full-v4-no-two-stage` | 19/31 | 9/16 | 7/16 | 3.54% | 3.66% | 4.02% |
| `full-v4-no-selective-expansion` | 20/31 | 12/16 | 7/16 | 3.42% | 3.66% | 2.74% |
| `full-v4-no-translation` | 19/31 | 13/16 | 7/16 | 2.85% | 4.39% | 3.84% |
| `full-v4-no-commit-walk` | 15/31 | 4/16 | 1/16 | 2.63% | 4.02% | 2.74% |
| `full-v4-no-change-grammar` | 16/31 | 11/16 | 6/16 | 3.08% | 3.84% | 3.84% |
| `full-v4-no-query-terms` | 18/31 | 10/16 | 5/16 | 3.08% | 5.12% | 4.57% |
| `full-v4-no-doc-expansion` | 19/31 | 13/16 | 7/16 | 2.97% | 3.84% | 4.02% |
| `full-v4-no-calibrated-fusion` | 20/31 | 13/16 | 7/16 | 2.97% | 3.47% | 3.84% |
| `full-v4-no-gam-ranker` | 19/31 | 13/16 | 7/16 | 3.08% | 3.84% | 3.84% |
| `full-v4-no-diversify` | 19/31 | 13/16 | 8/16 | 3.08% | 3.84% | 3.84% |
| `full-v4-no-conformal-brief` | 19/31 | 13/16 | 7/16 | 3.08% | 3.84% | 3.84% |
| `full-v4-no-exact-pack` | 20/31 | 13/16 | 7/16 | 2.97% | 3.84% | 3.84% |
| `full-v4-no-role-projection` | 18/31 | 11/16 | 7/16 | 3.20% | 3.84% | 3.84% |

### `v5` suite

| Arm | internal gates | external gates | sealed gates | severe internal | severe external | severe sealed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `full-v3` | — | — | — | — | — | — |
| `full-v4` | 19/31 | 13/16 | 7/16 | 3.08% | 3.84% | 3.84% |
| `full-v4+dense` | 19/31 | 14/16 | 8/16 | 3.42% | 3.66% | 4.39% |
| `+hyper-walk` | 22/31 | 7/16 | 7/16 | 2.63% | 2.01% | 3.29% |
| `+code-lsa` | 17/31 | 6/16 | 3/16 | 1.14% | 0.55% | 1.83% |
| `+ccae` | 18/31 | 7/16 | 6/16 | 0.91% | 1.65% | 1.10% |
| `+phase-fusion` | 16/31 | 2/16 | 3/16 | 1.14% | 3.11% | 1.83% |
| `+res-lambda-gam` | 18/31 | 7/16 | 5/16 | 0.46% | 0.37% | 0.55% |
| `+margin-calib` | 18/31 | 7/16 | 5/16 | 0.46% | 0.18% | 0.55% |
| `+vrisker` | 17/31 | 6/16 | 5/16 | 0.46% | 0.18% | 0.55% |
| `+anchor-pack` | 23/31 | 8/16 | 9/16 | 0.11% | 0.18% | 0.00% |
| `full-v5` | 27/31 | 14/16 | 10/16 | 2.05% | 2.56% | 2.38% |
| `full-v5+dense` | 23/31 | 15/16 | 9/16 | 2.63% | 2.74% | 2.56% |
| `full-v5+ccae` | 27/31 | 15/16 | 9/16 | 2.63% | 2.74% | 2.19% |
| `full-v5-no-two-stage` | 27/31 | 14/16 | 7/16 | 2.05% | 2.56% | 2.38% |
| `full-v5-no-translation` | 29/31 | 15/16 | 10/16 | 2.05% | 2.74% | 2.38% |
| `full-v5-no-change-grammar` | 25/31 | 13/16 | 8/16 | 2.05% | 2.56% | 2.38% |
| `full-v5-no-query-terms` | 27/31 | 14/16 | 8/16 | 1.94% | 1.83% | 2.01% |
| `full-v5-no-doc-expansion` | 30/31 | 13/16 | 9/16 | 1.94% | 2.56% | 2.74% |
| `full-v5-no-conformal-brief` | 27/31 | 14/16 | 10/16 | 2.05% | 2.56% | 2.38% |
| `full-v5-no-role-projection` | 25/31 | 12/16 | 10/16 | 2.05% | 2.56% | 2.38% |
| `full-v5-no-hyper-walk` | 17/31 | 6/16 | 3/16 | 2.05% | 3.11% | 2.74% |
| `full-v5-no-code-lsa` | 24/31 | 11/16 | 8/16 | 2.17% | 3.11% | 2.38% |
| `full-v5-no-phase-fusion` | 24/31 | 15/16 | 7/16 | 2.63% | 2.93% | 3.11% |
| `full-v5-no-res-lambda-gam` | 27/31 | 14/16 | 9/16 | 2.05% | 2.74% | 2.38% |
| `full-v5-no-margin-calib` | 27/31 | 14/16 | 10/16 | 2.05% | 2.56% | 2.38% |
| `full-v5-no-vrisker` | 27/31 | 13/16 | 9/16 | 2.05% | 2.56% | 2.38% |
| `full-v5-no-anchor-pack` | 27/31 | 14/16 | 10/16 | 2.05% | 2.38% | 2.38% |
## Paired results vs frozen `full-v3`

Favourable delta and its 95 % paired-bootstrap interval, with the BH-adjusted `q` for the non-inferiority and superiority tests. `q_NI` is the non-inferiority `q`; `q_Sup` the superiority `q`. A positive delta means the candidate is better. Rows are the metrics the gates act on; every other metric the harness measured (including `ndcgAt10`, `budgetFit@1024/2048/4096`, `facetCompleteness` and `minSubtaskCoverage@4096`) is in `observations.json`.


### Internal panel (`simt-dev`, 876 tasks)

`v4` suite — `full-v4` and `full-v4+dense` against frozen `full-v3`:

| Stratum | Metric | `full-v3` | `full-v4` Δ [95% CI] `q_NI` / `q_Sup` | `full-v4+dense` Δ [95% CI] `q_Sup` |
| --- | --- | ---: | --- | --- |
| `identifier-masked` | `recallAt10` | 0.3874 | +0.0144 [-0.0104, +0.0422] 0.0337 / 0.3481 | -0.0057 [-0.0302, +0.0163] 1.0000 |
| `identifier-masked` | `reciprocalRank` | 0.2584 | +0.0589 [+0.0269, +0.0946] 0.0014 / 0.0081 | +0.0616 [+0.0292, +0.0984] 0.0130 |
| `lexical-120` | `recallAt10` | 0.5438 | +0.0252 [-0.0075, +0.0594] 0.0233 / 0.2125 | +0.0296 [-0.0096, +0.0721] 0.2237 |
| `lexical-120` | `reciprocalRank` | 0.5818 | +0.0246 [-0.0137, +0.0610] 0.0437 / 0.2739 | +0.0077 [-0.0293, +0.0426] 0.8369 |
| `lexical-heldout` | `recallAt10` | 0.7253 | +0.0173 [-0.0039, +0.0385] 0.0068 / 0.2013 | +0.0267 [+0.0013, +0.0537] 0.0788 |
| `lexical-heldout` | `reciprocalRank` | 0.6956 | +0.0235 [-0.0020, +0.0513] 0.0080 / 0.1265 | +0.0162 [-0.0095, +0.0456] 0.3539 |
| `lexical-legacy-30` | `recallAt10` | 0.3942 | -0.0267 [-0.0722, +0.0094] 0.8091 / 1.0000 | -0.0281 [-0.0627, +0.0046] 1.0000 |
| `lexical-legacy-30` | `reciprocalRank` | 0.5110 | +0.0176 [-0.0153, +0.0594] 0.0649 / 0.4449 | +0.0072 [-0.0159, +0.0371] 0.8092 |
| `verbose-body` | `recallAt10` | 0.7216 | +0.0334 [+0.0006, +0.0712] 0.0091 / 0.0933 | +0.0321 [-0.0018, +0.0663] 0.1177 |
| `verbose-body` | `reciprocalRank` | 0.5728 | +0.0420 [+0.0098, +0.0754] 0.0028 / 0.0278 | +0.0358 [+0.0039, +0.0692] 0.0549 |
| `real-composite` | `minSubtaskCoverage@2048` | 0.2315 | +0.1227 [+0.0000, +0.2407] 0.0191 / 0.0938 | +0.1019 [-0.0208, +0.2222] 0.1795 |
| `real-composite` | `meanSubtaskRecall@2048` | 0.5338 | +0.1582 [+0.0934, +0.2253] 0.0014 / 0.0081 | +0.1605 [+0.0895, +0.2319] 0.0130 |
| `composite` | `minSubtaskCoverage@1024` | 1.0000 | -0.1333 [-0.2667, -0.0333] 0.9880 / 1.0000 | -0.0333 [-0.1000, +0.0000] 1.0000 |
| `composite` | `minSubtaskCoverage@2048` | 1.0000 | +0.0000 [+0.0000, +0.0000] 0.0014 / 1.0000 | +0.0000 [+0.0000, +0.0000] 1.0000 |
| `composite` | `facetCompleteness@1024` | 0.7711 | -0.0200 [-0.0611, +0.0167] 0.7572 / 1.0000 | +0.0156 [-0.0344, +0.0678] 0.8092 |

`v5` suite — `full-v5` and `full-v5+dense` against frozen `full-v3`:

| Stratum | Metric | `full-v3` | `full-v5` Δ [95% CI] `q_NI` / `q_Sup` | `full-v5+dense` Δ [95% CI] `q_Sup` |
| --- | --- | ---: | --- | --- |
| `identifier-masked` | `recallAt10` | 0.3874 | +0.0375 [+0.0026, +0.0724] 0.0058 / 0.0649 | +0.0381 [+0.0034, +0.0745] 0.0535 |
| `identifier-masked` | `reciprocalRank` | 0.2584 | +0.0476 [+0.0180, +0.0777] 0.0012 / 0.0108 | +0.0478 [+0.0181, +0.0780] 0.0118 |
| `lexical-120` | `recallAt10` | 0.5438 | +0.0256 [-0.0214, +0.0723] 0.0660 / 0.3367 | +0.0171 [-0.0291, +0.0633] 0.5532 |
| `lexical-120` | `reciprocalRank` | 0.5818 | +0.0243 [-0.0096, +0.0591] 0.0249 / 0.2597 | +0.0242 [-0.0110, +0.0618] 0.2964 |
| `lexical-heldout` | `recallAt10` | 0.7253 | +0.0390 [+0.0131, +0.0681] 0.0012 / 0.0108 | +0.0454 [+0.0167, +0.0767] 0.0072 |
| `lexical-heldout` | `reciprocalRank` | 0.6956 | +0.0219 [-0.0010, +0.0449] 0.0091 / 0.0959 | +0.0219 [-0.0040, +0.0486] 0.1608 |
| `lexical-legacy-30` | `recallAt10` | 0.3942 | +0.0094 [-0.0063, +0.0268] 0.0123 / 0.2895 | +0.0052 [-0.0125, +0.0243] 0.6301 |
| `lexical-legacy-30` | `reciprocalRank` | 0.5110 | +0.0038 [-0.0036, +0.0131] 0.0012 / 0.5125 | +0.0041 [-0.0065, +0.0199] 0.7294 |
| `verbose-body` | `recallAt10` | 0.7216 | +0.0466 [+0.0183, +0.0786] 0.0012 / 0.0081 | +0.0515 [+0.0218, +0.0841] 0.0072 |
| `verbose-body` | `reciprocalRank` | 0.5728 | +0.0470 [+0.0211, +0.0737] 0.0012 / 0.0081 | +0.0524 [+0.0275, +0.0797] 0.0072 |
| `real-composite` | `minSubtaskCoverage@2048` | 0.2315 | +0.1273 [+0.0347, +0.2315] 0.0024 / 0.0244 | +0.0903 [-0.0278, +0.2083] 0.2066 |
| `real-composite` | `meanSubtaskRecall@2048` | 0.5338 | +0.1566 [+0.0860, +0.2307] 0.0012 / 0.0081 | +0.1427 [+0.0718, +0.2234] 0.0072 |
| `composite` | `minSubtaskCoverage@1024` | 1.0000 | +0.0000 [+0.0000, +0.0000] 0.0012 / 1.0000 | +0.0000 [+0.0000, +0.0000] 1.0000 |
| `composite` | `minSubtaskCoverage@2048` | 1.0000 | +0.0000 [+0.0000, +0.0000] 0.0012 / 1.0000 | +0.0000 [+0.0000, +0.0000] 1.0000 |
| `composite` | `facetCompleteness@1024` | 0.7711 | -0.0011 [-0.0378, +0.0378] 0.3197 / 1.0000 | +0.0511 [+0.0144, +0.0900] 0.0244 |


### External panel (`../simt-app`, 547 tasks)

`v4` suite — `full-v4` and `full-v4+dense` against frozen `full-v3`:

| Stratum | Metric | `full-v3` | `full-v4` Δ [95% CI] `q_NI` / `q_Sup` | `full-v4+dense` Δ [95% CI] `q_Sup` |
| --- | --- | ---: | --- | --- |
| `identifier-masked` | `recallAt10` | 0.2827 | +0.0139 [-0.0076, +0.0343] 0.0194 / 0.1573 | +0.0124 [-0.0081, +0.0325] 0.1523 |
| `identifier-masked` | `reciprocalRank` | 0.2537 | +0.0416 [+0.0107, +0.0733] 0.0016 / 0.0048 | +0.0364 [+0.0059, +0.0678] 0.0196 |
| `lexical-heldout` | `recallAt10` | 0.6180 | +0.0256 [+0.0072, +0.0441] 0.0016 / 0.0150 | +0.0322 [+0.0106, +0.0542] 0.0107 |
| `lexical-heldout` | `reciprocalRank` | 0.6636 | +0.0386 [+0.0121, +0.0629] 0.0016 / 0.0048 | +0.0457 [+0.0186, +0.0732] 0.0069 |
| `verbose-body` | `recallAt10` | 0.7268 | +0.0227 [-0.0081, +0.0552] 0.0194 / 0.1319 | +0.0386 [+0.0090, +0.0696] 0.0168 |
| `verbose-body` | `reciprocalRank` | 0.7487 | +0.0413 [+0.0061, +0.0788] 0.0030 / 0.0213 | +0.0536 [+0.0194, +0.0896] 0.0069 |
| `real-composite` | `minSubtaskCoverage@2048` | 0.3086 | +0.1059 [+0.0225, +0.2072] 0.0016 / 0.0103 | +0.1712 [+0.0631, +0.2928] 0.0048 |
| `real-composite` | `meanSubtaskRecall@2048` | 0.6744 | +0.0661 [+0.0297, +0.1044] 0.0016 / 0.0048 | +0.0903 [+0.0471, +0.1351] 0.0048 |

`v5` suite — `full-v5` and `full-v5+dense` against frozen `full-v3`:

| Stratum | Metric | `full-v3` | `full-v5` Δ [95% CI] `q_NI` / `q_Sup` | `full-v5+dense` Δ [95% CI] `q_Sup` |
| --- | --- | ---: | --- | --- |
| `identifier-masked` | `recallAt10` | 0.2827 | +0.0209 [+0.0005, +0.0442] 0.0024 / 0.0411 | +0.0223 [+0.0014, +0.0468] 0.0304 |
| `identifier-masked` | `reciprocalRank` | 0.2537 | +0.0321 [+0.0111, +0.0549] 0.0015 / 0.0030 | +0.0286 [+0.0067, +0.0520] 0.0166 |
| `lexical-heldout` | `recallAt10` | 0.6180 | +0.0349 [+0.0121, +0.0601] 0.0015 / 0.0030 | +0.0349 [+0.0076, +0.0609] 0.0120 |
| `lexical-heldout` | `reciprocalRank` | 0.6636 | +0.0384 [+0.0163, +0.0636] 0.0015 / 0.0030 | +0.0233 [+0.0008, +0.0476] 0.0360 |
| `verbose-body` | `recallAt10` | 0.7268 | +0.0378 [+0.0075, +0.0756] 0.0024 / 0.0140 | +0.0468 [+0.0180, +0.0817] 0.0053 |
| `verbose-body` | `reciprocalRank` | 0.7487 | +0.0227 [-0.0039, +0.0503] 0.0080 / 0.0767 | +0.0450 [+0.0169, +0.0752] 0.0053 |
| `real-composite` | `minSubtaskCoverage@2048` | 0.3086 | +0.1014 [+0.0225, +0.2005] 0.0024 / 0.0087 | +0.1126 [+0.0293, +0.2095] 0.0120 |
| `real-composite` | `meanSubtaskRecall@2048` | 0.6744 | +0.0646 [+0.0300, +0.1012] 0.0015 / 0.0030 | +0.0661 [+0.0310, +0.1015] 0.0034 |


### Sealed confirmation panel (`../simt-echo`, 547 tasks)

`v4` suite — `full-v4` and `full-v4+dense` against frozen `full-v3`:

| Stratum | Metric | `full-v3` | `full-v4` Δ [95% CI] `q_NI` / `q_Sup` | `full-v4+dense` Δ [95% CI] `q_Sup` |
| --- | --- | ---: | --- | --- |
| `identifier-masked` | `recallAt10` | 0.5318 | +0.0306 [-0.0183, +0.0783] 0.0694 / 0.2746 | +0.0350 [-0.0100, +0.0811] 0.1399 |
| `identifier-masked` | `reciprocalRank` | 0.2679 | +0.0325 [+0.0048, +0.0577] 0.0064 / 0.0360 | +0.0441 [+0.0142, +0.0741] 0.0150 |
| `lexical-heldout` | `recallAt10` | 0.7911 | +0.0052 [-0.0138, +0.0264] 0.0694 / 0.5018 | +0.0089 [-0.0104, +0.0277] 0.2797 |
| `lexical-heldout` | `reciprocalRank` | 0.7595 | -0.0042 [-0.0236, +0.0137] 0.3051 / 0.9280 | +0.0000 [-0.0221, +0.0244] 0.6756 |
| `verbose-body` | `recallAt10` | 0.8118 | -0.0339 [-0.0702, -0.0003] 0.9261 / 1.0000 | -0.0105 [-0.0412, +0.0193] 1.0000 |
| `verbose-body` | `reciprocalRank` | 0.6475 | +0.0408 [+0.0074, +0.0770] 0.0051 / 0.0343 | +0.0436 [+0.0052, +0.0835] 0.0426 |
| `real-composite` | `minSubtaskCoverage@2048` | 0.3131 | +0.1532 [+0.0586, +0.2658] 0.0020 / 0.0048 | +0.1599 [+0.0608, +0.2703] 0.0040 |
| `real-composite` | `meanSubtaskRecall@2048` | 0.6976 | +0.0721 [+0.0315, +0.1149] 0.0020 / 0.0048 | +0.0743 [+0.0338, +0.1171] 0.0040 |

`v5` suite — `full-v5` and `full-v5+dense` against frozen `full-v3`:

| Stratum | Metric | `full-v3` | `full-v5` Δ [95% CI] `q_NI` / `q_Sup` | `full-v5+dense` Δ [95% CI] `q_Sup` |
| --- | --- | ---: | --- | --- |
| `identifier-masked` | `recallAt10` | 0.5318 | +0.0147 [-0.0322, +0.0602] 0.1479 / 0.3737 | +0.0247 [-0.0231, +0.0688] 0.2073 |
| `identifier-masked` | `reciprocalRank` | 0.2679 | +0.0434 [+0.0216, +0.0665] 0.0014 / 0.0034 | +0.0437 [+0.0200, +0.0673] 0.0027 |
| `lexical-heldout` | `recallAt10` | 0.7911 | +0.0090 [-0.0097, +0.0279] 0.0250 / 0.2383 | +0.0097 [-0.0088, +0.0289] 0.2073 |
| `lexical-heldout` | `reciprocalRank` | 0.7595 | +0.0108 [-0.0096, +0.0292] 0.0250 / 0.2383 | +0.0107 [-0.0093, +0.0301] 0.2073 |
| `verbose-body` | `recallAt10` | 0.8118 | +0.0013 [-0.0061, +0.0099] 0.0046 / 0.5381 | +0.0083 [-0.0139, +0.0316] 0.2850 |
| `verbose-body` | `reciprocalRank` | 0.6475 | +0.0219 [+0.0000, +0.0465] 0.0046 / 0.0461 | +0.0430 [+0.0153, +0.0756] 0.0065 |
| `real-composite` | `minSubtaskCoverage@2048` | 0.3131 | +0.1712 [+0.0811, +0.2770] 0.0014 / 0.0034 | +0.1982 [+0.1014, +0.3041] 0.0027 |
| `real-composite` | `meanSubtaskRecall@2048` | 0.6976 | +0.0711 [+0.0364, +0.1132] 0.0014 / 0.0034 | +0.0914 [+0.0492, +0.1338] 0.0027 |

## Verdicts

No candidate arm clears every applicable gate on any panel, and every candidate fails the `<= 2.00 %` severe-regression ledger on all three. The default retrieval mode therefore stays `v3`; `src/index/retrieval-mode.mjs` is unchanged, no promotion ADR is written, and no ruling is superseded. `docs/guides/retrieval.md` is unchanged as well: it carries no qualification verdict for these numbers (searched for `verdict`, `promote` and `retain`), and no default or switch moved. The verdicts below are separate for the reason the plan asks for them: the three modes fail differently, and only one of them is close.

### Sparse `v4` — not qualified; retain `v3`

- **Internal, 19/31.** Non-inferiority is not established for `identifier-masked` `R@10` (Δ `+0.0144`, CI `[-0.0104, +0.0422]`, missing the `-0.010` margin by `0.0004`), `lexical-120` `MRR` (Δ `+0.0246`, CI `[-0.0137, +0.0610]`), `lexical-legacy-30` `R@10` (Δ `-0.0267`, CI `[-0.0722, +0.0094]`), `lexical-legacy-30` `MRR` (Δ `+0.0176`, CI `[-0.0153, +0.0594]`) and `vocabulary-gap` `MRR` (95 % lower bound `-0.0500`). It also loses one saturated rank-1 task, and its `composite` `MSC@1024` falls from `1.0000` to `0.8667` (Δ `-0.1333`, CI `[-0.2667, -0.0333]`) — an accept-criterion miss the automated gate set does not cover, because the composite gates target 2,048 bytes. Severe ledger `27/876` (`3.08 %`) against a cap of 17.
- **External, 13/16.** No non-inferiority miss. The two superiority claims it does not support are `identifier-masked` `R@10` (Δ `+0.0139`, CI `[-0.0076, +0.0343]`, `q_Sup 0.1573`) and `verbose-body` `R@10` (Δ `+0.0227`, CI `[-0.0081, +0.0552]`, `q_Sup 0.1319`). Severe ledger `21/547` (`3.84 %`) against a cap of 10.
- **Sealed, 7/16.** Non-inferiority is not established for `identifier-masked` `R@10` (Δ `+0.0306`, CI `[-0.0183, +0.0783]`, `q_NI 0.0694`), `lexical-heldout` `R@10` (Δ `+0.0052`, CI `[-0.0138, +0.0264]`, `q_NI 0.0694`), `lexical-heldout` `MRR` (Δ `-0.0042`, CI `[-0.0236, +0.0137]`, `q_NI 0.3051`) and `verbose-body` `R@10` (Δ `-0.0339`, CI `[-0.0702, -0.0003]`, `q_NI 0.9261`). Severe ledger `21/547` (`3.84 %`).

Only the sealed `verbose-body` `R@10` interval lies wholly below zero (CI `[-0.0702, -0.0003]`); the internal `lexical-legacy-30` `R@10` point estimate is negative but its interval crosses zero (`[-0.0722, +0.0094]`). The rest are failures to establish non-inferiority at the margin, not demonstrated losses. Either way the gate contract is not met, and the ledger misses on all three panels independently block promotion.

### Sparse `v5` — not qualified; retain `v3`, closest candidate

- **Internal, 27/31.** `lexical-120` `R@10` non-inferiority is not established (Δ `+0.0256`, CI `[-0.0214, +0.0723]`, `q_NI 0.0660`); `identifier-masked` `R@10` superiority is not established (`q_Sup 0.0649`); `lexical-heldout` `MRR` superiority is not established (`q_Sup 0.0959`); severe ledger `18/876` (`2.05 %`) is one task over the 17-task cap. It does restore `composite` `MSC@1024/@2048` to `1.0000 / 1.0000`, loses no saturated rank-1 task, and removes the `lexical-legacy-30` regression that `v4` carries.
- **External, 14/16.** Only the `verbose-body` `MRR` superiority claim (`q_Sup 0.0767`) and the severe ledger `14/547` (`2.56 %`, cap 10) fail; every non-inferiority gate passes.
- **Sealed, 10/16.** Non-inferiority is not established for `identifier-masked` `R@10` (Δ `+0.0147`, CI `[-0.0322, +0.0602]`, `q_NI 0.1479`); `lexical-heldout` `R@10` and `MRR` and `verbose-body` `R@10` superiority claims are unsupported (`q_Sup 0.2383`, `0.2383`, `0.5381`); severe ledger `13/547` (`2.38 %`).

`v5` dominates `v4` on every panel — 27 vs 19 internal gates, 14 vs 13 external, 10 vs 7 sealed — and the gap is structural, not noise: `v5` removes the internal `lexical-legacy-30` loss and the synthetic-composite loss. What still blocks it is the severe ledger on all three panels and a sealed `identifier-masked` non-inferiority bound that is not established at 150 tasks, not a coverage failure. On this evidence the honest disposition is to keep `v5` opt-in and treat the ledger as the next slice's target, not to promote.

### Optional dense — not qualified; keep it off

- **`full-v4+dense`, 19/31 internal, 14/16 external, 8/16 sealed.** It adds a `real-composite` `MSC@2048` non-inferiority failure internally (Δ `+0.1019`, CI `[-0.0208, +0.2222]`, lower bound below the `-0.010` margin) and lifts the severe ledger to `30/876` (`3.42 %`), `20/547` (`3.66 %`) and `24/547` (`4.39 %`). It buys internal `identifier-masked` `MRR` `+0.0616` over `v3`, but the sparse `v4` `identifier-masked` `R@10` gain of `+0.0144` becomes `-0.0057`.
- **`full-v5+dense`, 23/31 internal, 15/16 external, 9/16 sealed.** It loses four internal gates against sparse `v5` — adding `lexical-120` `MRR`, `lexical-legacy-30` `R@10` and `real-composite` `MSC@2048` non-inferiority misses — and lifts the ledger to `23/876` (`2.63 %`), `15/547` (`2.74 %`) and `14/547` (`2.56 %`).
- Dense never repairs a sparse failure: it improves some rank metrics (external `v4+dense` clears 14/16 against 13/16) but raises the severe ledger on every panel and costs the extra encoder path. It stays disabled by default.

## Scale audit

Both modes clear every declared scale bar on this machine. The table reports the candidate (`v4` or `v5`) against `v3` on the same cache, with the Plan 0015 summary budget and the original Plan 0008/0015 targets as separate columns.

| Measurement | `v4` | `v5` | Plan 0015 budget | Plan 0008/0015 target | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| 10k warm `map` p50 | `27.0 ms` | `27.0 ms` | — | `<= 50 ms` | PASS / PASS |
| 10k warm `brief` p50 | `29.9 ms` | `30.1 ms` | — | `<= 85 ms` | PASS / PASS |
| 10k `prompt-submit` p95 | `49.3 ms` | `52.1 ms` | — | — | recorded |
| 50k warm `map` p50 | `85.7 ms` | `82.6 ms` | `<= 180 ms` | `<= 120 ms` | PASS / PASS |
| 50k warm `brief` p50 | `86.0 ms` | `83.8 ms` | `<= 180 ms` | `<= 190 ms` | PASS / PASS |
| 50k `prompt-submit` p95 | `114.5 ms` | `111.1 ms` | — | `<= 240 ms` | PASS / PASS |
| 50k `index-full` | `16.45 s` | `16.33 s` | — | `<= 38 s` | PASS / PASS |
| 50k single-file `index-incremental` | `0.824 s` | `0.828 s` | — | `<= 1.20 s` | PASS / PASS |
| 50k `map` over `v3` | `102.6` vs `87.5 ms` | `106.4` vs `85.0 ms` | — | — | `+15.1 / +21.4 ms` |
| 50k `brief` over `v3` | `90.9` vs `88.5 ms` | `89.5` vs `86.4 ms` | — | — | `+2.4 / +3.2 ms` |

At 50k the non-gated commands are recorded for the ledger: `impact` `720 / 707 ms`, `check` `702 / 700 ms`, `gate` `878 / 873 ms`, `why` `29.9 / 29.7 ms`; at 10k `check` is `267 / 263 ms` and `gate` `245 / 244 ms`, which is the cost of the v4/v5 path over v3's `153 / 160 ms`. Those are not declared bars and are reported so the next slice can see them.

## Ledger and ties

| Arm | internal severe (`n=876`) | external severe (`n=547`) | sealed severe (`n=547`) | saturated rank-1 losses |
| --- | ---: | ---: | ---: | ---: |
| `full-v4` | `27` (`3.08 %`) | `21` (`3.84 %`) | `21` (`3.84 %`) | `1` internal |
| `full-v4+dense` | `30` (`3.42 %`) | `20` (`3.66 %`) | `24` (`4.39 %`) | `0` |
| `full-v5` | `18` (`2.05 %`) | `14` (`2.56 %`) | `13` (`2.38 %`) | `0` |
| `full-v5+dense` | `23` (`2.63 %`) | `15` (`2.74 %`) | `14` (`2.56 %`) | `0` |

Every comparison row the harness produced — including the `inconclusive` ones, which are ties by construction — is archived in `observations.json`; no run dropped a task or an arm, and no gate is `unmeasured` (3,528 rows, all `pass` or `fail`).

## Checks run on this tree

- `node --test test/retrieval-v3-freeze.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v5-determinism.test.mjs test/retrieval-noninferiority.test.mjs` — 13 tests, 13 pass, 0 fail.
- `npm run lint` — exit 0 (`node bin/simt.mjs graph lint`, structural checks only, two pre-existing registry warnings).
- `node bin/simt.mjs check` — exit 0 (pre-existing `decision-authority-warning` advisories only; no line-limit or generated-region failure).
- `npm test` from `/tmp/simt-s09-suite-geZr1s`, a copy with no sibling repositories and `node_modules` present (ADR-031): exit 0 — 3,495 passing, 0 failing.

## Archive

Machine-readable artifacts sit beside this report in `docs/research/evidence/0016-s09/`:

| File | Contents | Size |
| --- | --- | ---: |
| `internal-876.json` | archived effective internal manifest, 876 tasks, `baseline b5c9ad15…` | 416 KiB |
| `external-547.json` | archived external manifest, 547 tasks, `baseline e4131f13…` | 382 KiB |
| `sealed-547.json` | archived sealed manifest, 547 tasks, `baseline e4fa944…` | 304 KiB |
| `gates.json` | all 3,528 gate rows across the six quality runs, with arm, gate, value and verdict | 464 KiB |
| `observations.json` | per-run seed, every arm's stratum summary and all of its comparison rows (paired count, CI, `q`, verdict) | 2.7 MiB |
| `runs.json` | run commands, seeds, sweep `status.log`, raw-receipt `sha256`s and both scale reports | 15 KiB |

Raw receipts (`.simt/local/s09/out/<run>/quality.json` and `scale.json`) are not committed; `runs.json` records their digests so a rerun can be checked against them:

| Run | `sha256` of `quality.json` |
| --- | --- |
| `internal-v4` | `b682d1a7e84009e3166eeab8f56403da85fc99fc3a522bd01c42a40e9b0d31ea` |
| `external-v4` | `ab70769cbde8a201071158492f2b7bfee4728d87911e9ad33e0970676fa1025c` |
| `sealed-v4` | `15158c6e09603af04b988b5f3016b49c3d77818ace06568f4e22d9f5fd7d85d3` |
| `internal-v5` | `edbbb61def5d2238615d4e247016c0407736417dc40f503ef4c779fbc5f0deb7` |
| `external-v5` | `32ddee5e3b7282310997beb89c0dd6630e03143405fe7dd3c9e3b008d5126e11` |
| `sealed-v5` | `e2c954a098132315aca7236b4a9c946e15e46306118a20c8e737c88e705a0171` |
| `scale-v4` (`scale.json`) | `b147c9f7e261a7f27a4be45e7432813ba9c62406c4b71e146786f3d8fbb33659` |
| `scale-v5` (`scale.json`) | `1f50e8a03c704bc28bbe286a53bdba2c3ab92995ad6b08ca75148a43c51a29ce` |
