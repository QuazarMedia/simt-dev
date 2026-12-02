# Plan 0015 — Fix All Retrieval v4 & v5 Levers to Surpass v3

Status: **closed** — 16 row(s): 16 Complete · 2026-12-02
Depends on: [Plan 0007](../research/0007-retrieval-v4-self-supervised-calibrated-set-aware-plan.md) (26/26 Complete · [benchmark report](../research/evidence/0007-benchmark-report.md)), [Plan 0008](../research/0008-retrieval-v4-breakthrough-hypergraph-spectral-residual-plan.md) (20/20 Complete · [benchmark report](../research/evidence/0008-benchmark-report.md)), `ADR-252`, `ADR-268`, `ADR-273`, `ADR-274`, `ADR-285`, `ADR-286`, `ADR-287`, `ADR-288`, `ADR-289`.
Owner: **simt-dev**. Grounded in full paired qualification reports (`876` internal tasks × 26/29 arms + `510` external `../simt-app` tasks + `10k`/`50k` scale) and line-by-line source audit of all 22 retrieval levers in `src/index/*.mjs` and `src/brief/*.mjs`.
Smallest independently valuable slice: **LF01**, which pins every lever defect identified in this audit in a deterministic diagnostic test suite and ensures paired `v4` and `v5` qualification arms evaluate cleanly against frozen `v3`. Authoring this plan does not complete any slice.

## Scope & Promotion Bars

Plan 0008 proved the zero-copy scale engine (`lexical.bmw`, `graph.csr` v2, lazy overlay, amortized sidecars — clearing every `10k`/`50k` promotion bar and 5 of 7 stretch bars), unlocked `ResLambdaGAM` adoption from `0% -> 65.2%` (`0/20` on noise), and delivered strong individual gains (`full-v4` beat `v3` with BH `q <= 0.037` on 5 internal strata and all 3 external `simt-app` strata; `+code-lsa` hit `1.60%` severe drops and `#1` `real-composite@2048 = 0.3773`). Yet `ADR-289` kept **`v3` as default** because both `v4` and `v5` missed three hard promotion bars:

1. **Severe regression ledger (`ΔRR <= -0.25`):** `full-v4` hit `5.59%` internal / `3.92%` external and `full-v5` hit `6.62%` internal / `5.88%` external vs the `<= 2.00%` hard cap (`<= 1.80%` promotion target).
2. **Synthetic composite regression:** both modes dropped `composite@1024` (`1.000 -> 0.600`) and `composite@2048` (`1.000 -> 0.800`).
3. **Top-1 calibration ECE & `v5` trailing `v4`:** `holdoutTop1Ece` was `0.1457` (`simt-dev`) / `0.0624` (`simt-app`) vs `<= 0.040` (which also silently disabled `conformal-brief` on 37/38 refits!), and `full-v5` lagged `full-v4` on `heldout`, `masked`, `verbose`, and `real-composite`.

This plan fixes **all 22 levers** in `src/index/retrieval-mode.mjs` (`14` `V4_LEVERS` + `8` `V5_ONLY_LEVERS`) so **both `--retrieval v4` and `--retrieval v5`** beat frozen `v3` across internal and external benchmarks while preserving zero runtime dependencies (`ADR-012`), POSIX-only determinism (`ADR-075`, `ADR-090`), zero-rebuild `v1`–`v5` switching, byte-frozen `v3` (`ADR-268`), and all `10k`/`50k` latency bars (`ADR-285`).

### Hard Promotion Gates (evaluated paired vs frozen `full-v3` in `LF14`)

| Gate | Target for BOTH `full-v4` and `full-v5` (and `v5 >= v4` on primary strata) |
| --- | --- |
| `lexical-120` (`n=120`) | Non-inferior MRR (`LB95 >= -0.010`), superior Recall@10 (`BH q <= 0.05`, `ΔR@10 >= +0.055`, `R@10 >= 0.590`) |
| `lexical-heldout` (`n=210`) | Superior both Recall@10 & MRR (`BH q <= 0.05`, `ΔR@10 >= +0.050`, `ΔMRR >= +0.030`) |
| `identifier-masked` (`n=150`) | Superior both Recall@10 & MRR (`BH q <= 0.05`, `ΔMRR >= +0.100`, `v5 >= +0.120`) |
| `verbose-body` (`n=150`) | Superior both Recall@10 & MRR (`BH q <= 0.05`, `ΔMRR >= +0.080`, `v5 >= +0.095`) |
| `lexical-legacy-30` (`n=30`) | Non-inferior both Recall@10 & MRR (`LB95 >= -0.010`, net positive ΔR@10) |
| Synthetic `composite` (`n=30`) | `MSC@1024 = 1.0000` and `MSC@2048 = 1.0000` (`0` regressions vs `v3`) |
| `real-composite` (`n=36`) | Superior `MSC@2048` (`BH q <= 0.05`, `Δ >= +0.120`, `FC@2048 >= 0.97`) |
| External `../simt-app` (`n=510`) | Superior on all 3 real-history strata (`BH q <= 0.05`) with severe drops `<= 2.00%` |
| Saturated strata (5 strata, `n=150`) | Non-inferior, **`0` rank-1 drops** |
| Per-task severe regression ledger | **`<= 1.80%`** internal (`<= 15/876`) and **`<= 2.00%`** external (`<= 10/510`) |
| Calibration & conformal sets | Candidate ECE `<= 0.025`, **Top-1 ECE `<= 0.040`** on both repos, `TPCR = 0`, coverage `[0.88, 0.94]` |
| Guarded residual GAM adoption | `>= 75%` real bases adopted (`η > 0`), **`0/20` (`0.0%`)** on shuffled-noise trials |
| Warm `10k` / `50k` latency & build | Preserve Plan 0008 passes: `map <= 50 / 120 ms`, `brief <= 85 / 190 ms`, `prompt-submit p95 <= 240 ms`, `index-full <= 38 s`, `index-incremental <= 1.20 s` |

## Decision Basis

| Existing decision | Constraint this plan preserves |
| --- | --- |
| `ADR-001` / `ADR-002` / `ADR-003` | Local commits only, push only on explicit approval; no out-of-scope refactors; focused tests per slice, full qualification in `LF14`. |
| `ADR-012` / `ADR-013` | Zero runtime dependencies, POSIX-only (`darwin`, `linux`); content/profiles as data, engine as code. |
| `ADR-031` | Tests run isolated with zero sibling-repo reads or checkout-name assumptions. |
| `ADR-075` / `ADR-090` | Deterministic local retrieval with zero model calls and zero network sockets unless `--embed` + local adapter is explicitly configured. |
| `ADR-252` / `ADR-268` / `ADR-273` | Promotion requires paired statistical superiority (`BH q <= 0.05`), severe-drop ledger cap, and byte-frozen `v3` rollback. |
| `ADR-285`–`ADR-289` | Zero-copy binary sidecars with transparent SQLite fallback, clean `v4`/`v5` separation in `src/index/retrieval-mode.mjs`, and opt-in until every promotion bar clears. |

## Forensic Audit of All 22 Levers (Baseline `64097e38`)

Every root cause below was verified directly in the current codebase and cross-checked against `0007-benchmark-report.md` and `0008-benchmark-report.md`:

| # | Lever | Mode(s) | Verified Code Defect(s) & Empirical Drag | Target Slice |
| --- | --- | --- | --- | --- |
| 1 | `two-stage` | `v4`, `v5` | `src/index/map-v2.mjs:649` dropped the 2nd `* prior` for `twoStage` (lifting meta-docs 2.2–4× vs `v3`); `src/index/qpp.mjs:22,85` takes `minScore` at rank 200 instead of rank 30 when `STAGE1_CAPS.bm25f = 200`, flattening top-30 `normScore` (`-0.0229` masked MRR, `1.60%` severe). | `LF02` |
| 2 | `doc-expansion` | `v4`, `v5` | `src/index/doc-expansion.mjs:235-286` (`computeAnchorTerms`) has zero in-degree/hub damping, absorbs `docs/plans/` & `docs/reviews/` link text, keeps file's own stems/symbols, and uses BM25F weight `0.55` > `history_terms` `0.40` (removing it lifted `lex-120`/`heldout` in both modes). | `LF03` |
| 3 | `query-terms` | `v4`, `v5` | `src/index/query-terms.mjs:269` skips `pathStemVocab` on short queries (`<= 7` terms), slashing real filenames (`check`, `init`, `run`, `move`) to `0.45` boilerplate; verbose mode (`>= 8`) hard-prunes terms at 24 and over-crushes medium-IDF words (`-0.0142` verbose MRR). | `LF03` |
| 4 | `selective-expansion` | `v4` | `src/index/map-v2.mjs:587-627` & `src/index/explain.mjs:78-93` dropped `v3`'s `!directLexMatch`/`!hasScope` guards and never pass `top1Probability`, firing PRF+concept expansion on 98% of queries (`1.83%` severe, `-0.0123` heldout MRR). | `LF04` |
| 5 | `ccae` | `v5` | `src/index/ccae.mjs:149,226` multiplies hit scores by `wCcae`, which scale-invariant fusion immediately cancels (injecting full `weight: 0.70` whenever `top1Margin < 0.48`); `matchedQueryTermCount` is always `null` in native serve (train/serve skew); doc anchors expand into code queries (`2.28%` / `3.33%` severe). | `LF04` |
| 6 | `translation` | `v4`, `v5` | `src/index/translation.mjs:465-478` & `src/index/channels.mjs:121`: `selfP = 0.5` acts as an unfielded bag-of-words BM25 duplicate at `weight = 0.85` (above `commit_ir`/`code_lsa`), ignores `kindPrior`/meta-docs, and keeps `support = 1` pairs (removing it improved `full-v5` on every stratum and cut 7 severe drops). | `LF05` |
| 7 | `code-lsa` | `v5` | Cleanest new channel (`1.60%`/`1.96%` severe, `#1` `real-composite@2048 = 0.3773`), but `src/index/code-lsa.mjs:835-895` applies no `intent`/`kindPrior` damping (allowing meta-docs to outrank code) and retains generic noise terms in `bridgeTerms`. | `LF05` |
| 8 | `dense-calibrated` | `v4`, `v5` | Offline zero-socket invariant holds, but `src/index/calibrate.mjs:605` uses a 5-bin `fallbackDenseCurve` mismatched to 10-bin `RANK_BIN_EDGES`, lacks margin-preserving `phase-fusion` calibration when an adapter is named, and lacks `v5` adapter parity tests. | `LF05` |
| 9 | `commit-walk` | `v4` | Strongest real-history channel (`+0.0955` masked MRR), but `src/index/commit-walk.mjs:359-430` lacks symmetric file-degree (`D_F^-alpha`) hub damping and `channels.mjs:115` lacks a lexical-confidence head guard (`3.31%` severe, `-0.133` synthetic `composite@2048`). | `LF06` |
| 10 | `hyper-walk` | `v5` | Three bugs: (a) `src/index/hyper-walk.mjs:267,298,528` sets `p1` only on commit seeds, penalizing true 1-hop commit matches by `-0.30 * p1` while leaving lex/sem-seeded docs unpenalized (`-0.093` masked MRR vs `commit-walk`!); (b) `src/index/hyper-csr.mjs:25,218` undirected `DOC_LINK_WEIGHT = 0.55` + `0.15` walk share hijacks rank-1 code files with plans/ADRs (`15+` severe drops); (c) `wL = 0.30 / wS = 0.15` echoes lex/sem noise into `F_hist`. | `LF06` |
| 11 | `change-grammar` | `v4`, `v5` | `0.00%` severe drops and `+0.013–0.017` R@10, but `src/index/change-grammar.mjs:251-278` injects `.md`/meta-doc RHS completions on code queries when `intent !== 'docs'` and omits `lift`/support Bayesian smoothing and `kindPrior` scaling. | `LF07` |
| 12 | `diversify` | `v4` | `src/index/map-v2.mjs:870` aliases `diversify` directly to `VRisker` (`src/index/diversify.mjs`) instead of `v4`'s conservative protected-head `xQuAD` (`0.00%` severe in Plan 0007), inheriting `VRisker`'s `-0.0284` `lexical-120` R@10 drag. | `LF07` |
| 13 | `vrisker` | `v5` | `src/index/diversify.mjs:10,100,240`: unnormalized `cvarGain /= beta` (`4×` boost) with `lambda = 0.45` over ranks `4..30` lets stray low-rank `.md`/config files owning rare `role`/`sub` aspects jump into ranks `4..10` (`-0.0284` `lexical-120` R@10). | `LF07` |
| 14 | `calibrated-fusion` | `v4` | Trained on `v5` channels (`Bug #1`), quantizes continuous score margins into 10 coarse rank bins, drops `.score` from output rows, double-counts correlated channels via Naive Bayes sum, and rides blindly on `ranker_adoption_v4` instead of its own risk-budget guard. | `LF08` |
| 15 | `phase-fusion` | `v5` | #1 drag on `full-v5` on both repos (`-0.02` to `-0.055`, `+3.2%–4.9%` severe): `dbsfNormalizeScore` clips strong top-1 margins; flat `16/(15+r)` kernel gives 2.2:1 head-to-tail ratio (vs `v3`'s 28:1); caps `bm25f`/`entity`/`stem` `maxPhi` below `v3`'s `2.0`; unranked top-25 `familyConsensusCount` gives `+42%` to rank-24 noise; `tuneFamilyWeights` optimizes a mismatched proxy. | `LF09` |
| 16 | `gam-ranker` | `v4` | Shares `ranker_v4` trained exclusively on `v5`'s `fusePhaseChannels` (`src/index/training-channels.mjs:941`) instead of `v4`'s stage-1 fusion; `map-v2.mjs:895-907` omits `recencyMap`, `commitCount`, and `decisions` (making `churnNormalizedRecency` always `0` and ADR `kindPrior` wrong at serve time); unweighted serve `keyConceptCoverage`. | `LF10`, `LF11` |
| 17 | `res-lambda-gam` | `v5` | Lowest severe-drop rate (`1.14%`/`1.57%`) and `0/20` noise adoption, but real adoption (`65.2%`/`43.8%`) is `< 75%` due to serve-time `recencyMap`/`commitCount`/`keyConceptCoverage`/`decisions` skew, coarse `eta` grid missing `0.125`, and training on broken `phase-fusion`/`hyper-walk` base scores. | `LF10`, `LF11` |
| 18 | `margin-calib` | `v5` | Per-candidate ECE `0.0106`/`0.0088` and `TPCR = 0` pass stretch, but `holdoutTop1Ece = 0.1457` (`simt-dev`) / `0.0624` (`simt-app`) misses `<= 0.040` due to unweighted chronological base-rate shift on older 70% training commits, compressed `phase-fusion` margins, and missing corpus-size/lexical-margin covariates. | `LF12` |
| 19 | `conformal-brief` | `v4`, `v5` | `src/brief/conformal.mjs:171-172` returns `null` whenever `top1Ece > 0.05` (making `conformal-brief` a complete no-op on 37/38 refits in `X18`); `multi.mjs:797` sorts merged subtask rows by raw `score` rather than calibrated `rank`/`prob`; shares a single `conformal_v4` key across `v4` and `v5`. | `LF12` |
| 20 | `role-projection` | `v4`, `v5` | `src/brief/multi.mjs:274,280` omits `migrate|switch|move` (`config`) and leading `^test\b|^verify\b` (`tests`) in `isExplicitArtifactOnlyQuery`, dropping `composite@1024` to `0.6000` and `@2048` to `0.8000` (+6 severe drops); `multi.mjs:491` disabled `precisionGate` & `deduplicateSubtaskHubs` for `v4` (`isV5(retrieval)`) and conflated `precisionGate` with `anchor-pack`/`phase-fusion`. | `LF13` |
| 21 | `exact-pack` | `v4` | `src/brief/exact-pack.mjs:285` hard cap `MAX_EXACT_ITEMS = 64` silently returns `null` on 6–8 subtask composite packets (~80–95 items), falling back to greedy; tight-budget (`<= 1024 B`) variant shrinking happens only after full-size overflow rather than preserving all `K` primary anchors first. | `LF13` |
| 22 | `anchor-pack` | `v5` | `src/brief/multi.mjs:491` turned on broken `precisionGate` when `+anchor-pack` ran alone (`composite@1024: 1.000 -> 0.600`); `src/brief/exact-pack.mjs:88,285` aborts at `> 64` items instead of pre-pruning low-value non-FILES soft rows to keep all `K` primary `FILES` anchors inside the exact DP. | `LF13` |

## Waves

| Wave | Slices | Exit criterion |
| --- | --- | --- |
| **0: diagnostics and baseline harness** | LF01 | Automated diagnostic suite pins all 22 lever failure modes; paired `v4` and `v5` benchmark suites isolate cleanly against frozen `v3`. |
| **1: stage-1 lexical, expansion, semantic, graph, and post-rank levers** | LF02, LF03, LF04, LF05, LF06, LF07 | All 13 non-fusion/non-learning ranking levers (`two-stage`, `doc-expansion`, `query-terms`, `selective-expansion`, `ccae`, `translation`, `code-lsa`, `dense-calibrated`, `commit-walk`, `hyper-walk`, `change-grammar`, `diversify`, `vrisker`) fixed in disjoint lanes with targeted unit + regression tests 100% green. |
| **2: fusion, mode-isolated learning, calibration, and composite packing** | LF08, LF09, LF10, LF11, LF12, LF13 | `calibrated-fusion` (`v4`) and `phase-fusion` (`v5`) preserve top-1 margins without double-counting; `v4` and `v5` train/read isolated mode-matched models with zero serve-time feature skew; `holdoutTop1Ece <= 0.040` re-activates `conformal-brief`; `role-projection` + `exact-pack`/`anchor-pack` hit `1.000` on synthetic `composite@1024/@2048`. |
| **3: full paired qualification and scale verification** | LF14 | Paired `876`-task internal + `510`-task external `../simt-app` + `20`-trial noise + `10k`/`50k` scale benchmark report published; `v3` byte-freeze verified; clear promotion verdict settled for `v4` and `v5`. |
| **4: rulings, consumer documentation, and isolated consumer audit** | LF15, LF16 | Ratifying/superseding ADRs written via `simt decide` and indexed; byte-determinism verified across all sidecars and mode-isolated `learning_state`; `docs/guides/retrieval.md` and command docs updated and consumer-clean; isolated no-sibling full `npm test` 100% green (`ADR-031`). |

## Tracker

| ID | State | Slice | Lane | Tier | Reviewer | Depends on | SHA / Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LF01 | Complete | Diagnostic regression harness pinning all 22 lever failure modes & v4/v5 ablation arms | bench | M | S | — | 188c785d01383d8e2c6058d03ea0b2e1328f2f7d |
| LF02 | Complete | Fix `two-stage`: restore `kindPrior` parity and top-30 QPP score-span normalization | stage1 | M | S | LF01 | 1b06aaa6c7ac3e645df59cc9e093be66e04f8969 |
| LF03 | Complete | Fix `query-terms` short-query `pathStemVocab` / soft verbose weights and hub-damped `doc-expansion` | lexical | M | S | LF01 | 075dd7f9dfc3ed44e150001e655934b67655d25d |
| LF04 | Complete | Fix `selective-expansion` (`v4`) direct-match guards and `ccae` (`v5`) true weight scaling & native parity | expansion | M | S | LF01 | d3bec427cf8c072ed8443e3a6e029e61c793efca |
| LF05 | Complete | Fix `translation` cross-vocab shrinkage, `code-lsa` intent damping, and `dense-calibrated` 10-bin fallback | semantic | M | S | LF01 | 569dd92c7d0f5fb73fe4d3eadf4b6a309e68d187 |
| LF06 | Complete | Fix `commit-walk` (`v4`) hub damping + head guard and `hyper-walk` (`v5`) `p1` residual & directed `doc_link` | graph | L | S | LF01 | 8ae8def1e45a05c9a1b704c05c39c85342912739 |
| LF07 | Complete | Fix `change-grammar` intent/lift smoothing, restore `v4` `xQuAD` `diversify`, and normalize `v5` `vrisker` | postrank | M | S | LF01 | 395d7d781dd0a313776b3006bbd6813a3122a719 |
| LF08 | Complete | Fix `calibrated-fusion` (`v4`): score-margin log-odds, family correlation damping, independent adoption guard | fusion-v4 | L | S | LF02, LF04, LF05, LF06 | 2b53c9d3eea8e683e068b36aa3f66b93a94d8906 |
| LF09 | Complete | Fix `phase-fusion` (`v5`): margin-preserving kernel, `maxPhi=2.0`, family max+residual pooling, exact weight tuning | fusion-v5 | L | S | LF02, LF04, LF05, LF06 | 1a83b99a6347b1cd9653b157574f1e422aa037f8 |
| LF10 | Complete | Mode-isolated `v4` and `v5` serve-parity training pipelines and `learning_state` persistence | learn | L | S | LF03, LF07, LF08, LF09 | 48f3cb31d361a04b8ac41b792284be3c4b81718d |
| LF11 | Complete | Fix `gam-ranker` (`v4`) & `res-lambda-gam` (`v5`): live recency/decisions/weighted coverage & `0.125` shrinkage tier | learn | L | S | LF10 | 49d8570a6fdd348ec7875a10e9aa0d33087f7fd2 |
| LF12 | Complete | Fix `margin-calib` (`CORD`) recency-recalibrated top-1 ECE `<= 0.040` and re-activate `conformal-brief` | calib | L | S | LF10 | cdb58310b3c583a0e3852dd0a3ff99e4c2a3e660 |
| LF13 | Complete | Fix `role-projection` regexes + `v4`/`v5` `precisionGate` and `exact-pack`/`anchor-pack` `>64`-item anchor pruning | pack | M | S | LF01 | 16da0f0842a497f28dfd582ead9948c556b91057 |
| LF14 | Complete | Full paired qualification (`v4` & `v5` vs `v3`, `simt-dev` + `../simt-app` + `10k`/`50k` scale + noise trials) | qualify | L | S | LF11, LF12, LF13 | 2c32974e31f2b8a149b150afd2588d78c2880121 |
| LF15 | Complete | Ratify promotion/rollout ADRs via `simt decide`, regenerate decisions index, and verify byte-determinism | rollout | M | S | LF14 | b76585312fadbe2c8fb9b05c6b862dc14f44656e |
| LF16 | Complete | Update `docs/guides/retrieval.md`, regenerate command docs, and run isolated no-sibling full `npm test` (`ADR-031`) | docs | S | S | LF15 | f083b6fa5c2b5d9f4c422ea216906cc00baf25be |

## Slices

### LF01 — Diagnostic regression harness pinning all 22 lever failure modes & v4/v5 ablation arms

- **Files**: `test/retrieval-lever-diagnostics.test.mjs` (new), `packages/bench/src/retrieval-ablation.mjs`, `scripts/qualify-retrieval.mjs`.
- **Changes**:
  - Add deterministic unit/integration tests that reproduce and pin the exact failure mechanisms found in the 22-lever audit (e.g., `two-stage` 200-row QPP `minScore` distortion, `hyper-walk` `p1` residual penalty vs unpenalized lexical-seeded doc, `phase-fusion` flat `16/(15+r)` head compression, `ccae` scale-invariant weight cancellation, `query-terms` short-query `check`/`init` boilerplate penalty, `doc-expansion` hub `anchor_terms`, `translation` `selfP=0.5` bag-of-words domination, `vrisker` `1/beta` 4× leapfrog, `ranker` missing `recencyMap`/`decisions` at serve time, `multi.mjs` `"Migrate the configuration"` & `"Test the recovery path"` regex misses, `exact-pack` `>64`-item silent `null` abort).
  - Verify `V4_RETRIEVAL_ARMS` and `V5_RETRIEVAL_ARMS` in `packages/bench/src/retrieval-ablation.mjs` cover every lever in `V4_DEFAULT_LEVERS` and `V5_DEFAULT_LEVERS` (plus `full-v4` / `full-v5` head-to-head comparison) and report per-stratum severe-drop breakdowns by top-1 displacing channel.
- **Acceptance**:
  - `node --test test/retrieval-lever-diagnostics.test.mjs test/retrieval-v5-separation.test.mjs test/retrieval-v3-freeze.test.mjs` passes 100%.

### LF02 — Fix `two-stage`: restore `kindPrior` parity and top-30 QPP score-span normalization

- **Files**: `src/index/map-v2.mjs`, `src/index/qpp.mjs`, `test/retrieval-v4-regressions.test.mjs`, `test/retrieval-v3-freeze.test.mjs`.
- **Changes**:
  - Restore `v3`'s `(weighted / globalHigh) * prior` quadratic kind-prior suppression for non-code/meta files on code queries in `src/index/map-v2.mjs:649` (eliminating the 2.2–4× meta-doc score inflation introduced under `twoStage`), while preserving the wider Stage-1 recall pool (`STAGE1_CAPS`).
  - Fix `computeQppMetrics()` / `fuseQppChannels()` (`src/index/qpp.mjs:21-22, 85-95`) when `items.length > 30` (under `two-stage`): compute `span` against the `min(30, items.length)` tail score (`tailMin`) clamped at `[0, 1]` rather than the rank-200 minimum, while leaving `items.length <= 30` (`v3`) **byte-identical**!
  - Guard `stage1Limit` so `v3` output bytes never shift by a single bit.
- **Acceptance**:
  - `+two-stage` preserves top-30 score discrimination identically to `v3` while keeping Stage-1 deep recall (`200` candidates) and keeping `test/retrieval-v3-freeze.test.mjs` 100% byte-identical.
  - `node --test test/retrieval-v4-regressions.test.mjs test/retrieval-v3-freeze.test.mjs test/retrieval-lever-diagnostics.test.mjs` passes 100%.

### LF03 — Fix `query-terms` short-query `pathStemVocab` / soft verbose weights and hub-damped `doc-expansion`

- **Files**: `src/index/query-terms.mjs`, `src/index/doc-expansion.mjs`, `src/index/bm25f.mjs`, `test/index-query-terms.test.mjs`, `test/index-doc-expansion.test.mjs`, `test/retrieval-v3-freeze.test.mjs`.
- **Changes**:
  - **`query-terms` (`src/index/query-terms.mjs`):**
    - Populate `pathStemVocab` on **both short and verbose** queries (remove the `if (isVerbose)` guard at line 269 so `csrView.hasStem(term)` and SQLite path-stem lookups protect filenames like `check`, `init`, `run`, `move`, `change` on `<= 7`-term queries).
    - Never apply boilerplate damping to any token in `identVocab`, `pathStemVocab`, `scopeSet`, or with `fIdf >= 0.45`; tighten short-regime weights to `[0.80, 1.00]`.
    - In verbose mode (`>= 8` terms), raise the non-boilerplate weight floor from `0.15 -> 0.35`, sort verbose locality FTS samples by BM25 score (not arbitrary row order), and replace destructive hard zero-pruning at `VERBOSE_PRUNE_THRESHOLD = 24` with soft down-weighting (`0.15`), pruning to `0` only tokens that are both `SCATTERED_PROSE` and `df > 0.25 * N`.
  - **`doc-expansion` (`src/index/doc-expansion.mjs`, `src/index/bm25f.mjs`):**
    - Add hub/in-degree damping to `computeAnchorTerms()`: skip importer-stem injection for files with `inDegree >= 8` (preventing core utility hubs from absorbing dozens of caller stems), ignore `docs/plans/` and `docs/reviews/` link sources when populating code-file `anchor_terms`, exclude tokens already present in the file's own `path_tokens`/`symbol_names`, and cap `anchor_terms` per file at `max(4, floor(16 / sqrt(1 + inDeg / 4)))`.
    - Rebalance `BM25F_WEIGHTS` for the two expansion columns (`history_terms: 0.25`, `anchor_terms: 0.25`, `b: 0.75`) so doc expansion aids vocabulary-gap recall without overriding direct lexical hits (`V3_BM25F_WEIGHTS` unchanged).
- **Acceptance**:
  - Unit tests assert `"fix check init"` never down-weights `check`/`init` when `src/commands/check.mjs` exists, verbose queries retain domain terms beyond token 24, hub files with `>= 8` importers do not absorb caller stems, and `v3` stays byte-frozen.
  - `node --test test/index-query-terms.test.mjs test/index-doc-expansion.test.mjs test/retrieval-v3-freeze.test.mjs` passes 100%.

### LF04 — Fix `selective-expansion` (`v4`) direct-match guards and `ccae` (`v5`) true weight scaling & native parity

- **Files**: `src/index/explain.mjs`, `src/index/ccae.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `src/index/training-channels.mjs`, `test/index-selective-expansion.test.mjs`, `test/index-ccae.test.mjs`.
- **Changes**:
  - **`selective-expansion` (`v4`, `src/index/explain.mjs`, `src/index/map-v2.mjs`):**
    - Compute joint lexical confidence from `lexicalNqc(feedbackInput)` AND `computeTop1Margin(feedbackInput)` (plus `top1Probability` when supplied), suppressing PRF and concept expansion when `top1Margin >= 0.28 && nqc >= 0.40` or `hasScope`, and attenuating `expansionWeight` by `0.25×` when `directLexMatch` holds — keeping vocabulary-gap activation high while stopping confident lexical queries from drifting.
  - **`ccae` (`v5`, `src/index/ccae.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `src/index/training-channels.mjs`):**
    - Propagate `ccaeResult.weight` into `channels.mjs` as a **true channel-weight multiplier** (`weight: (ctx) => 0.70 * (ctx.ccaeWeight ?? 0)` instead of multiplying hit scores that scale-invariant fusion cancels!).
    - Suppress CCAE cleanly when `exactAnchor || hasScope || directLexMatch || top1Margin >= 0.25`, require `support >= 2` when `anchors.length >= 2` (high-precision consensus terms only), exclude meta-doc anchors (`isMeta`) when `intent !== 'docs'`, and compute `matchedQueryTermCount` identically in both `runCcaeExpansion` (native SQLite top-1 row) and `runCcaeExpansionSync` (training) so train/serve parity is exact.
- **Acceptance**:
  - Tests verify CCAE channel weight scales monotonically with `1 - cLex` and suppresses on `directLexMatch` / `top1Margin >= 0.25`, native and sync CCAE emit identical anchors/terms/weights, and `selective-expansion` preserves top-1 rank on scoped/direct lexical queries.
  - `node --test test/index-selective-expansion.test.mjs test/index-ccae.test.mjs` passes 100%.

### LF05 — Fix `translation` cross-vocab shrinkage, `code-lsa` intent damping, and `dense-calibrated` 10-bin fallback

- **Files**: `src/index/translation.mjs`, `src/index/code-lsa.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `src/index/calibrate.mjs`, `test/index-translation.test.mjs`, `test/index-code-lsa.test.mjs`, `test/index-dense-calibrated.test.mjs`.
- **Changes**:
  - **`translation` (`v4`, `v5`, `src/index/translation.mjs`, `src/index/channels.mjs`):**
    - Apply empirical-Bayes support shrinkage `p_eff = p * (support / (support + 2))` in `fitTranslationModel()` / `scoreTranslationModel()` and require `support >= 2` when corpus commits `>= 30`, pruning noisy 1-commit translation pairs.
    - Lower `TRANSLATION_SELF_P` (`0.50 -> 0.20`), require at least one non-identity translation pair (`c !== w`) OR weight `path_tokens`/`symbol_names` above raw `body` flood, pass `termWeights` and `kindPriorFor(path, intent)` into `scoreTranslationModel`, and right-size channel weight in `channels.mjs` (`0.85 -> 0.45`, `maxPhi: 1.15`) so `translation` stops acting as a high-weight unfielded BM25 duplicate.
  - **`code-lsa` (`v5`, `src/index/code-lsa.mjs`):**
    - Pass `intent` and `kindPriorFor` (plus `isMeta`) into `queryCodeLsa()` / `searchCodeLsa()` so code queries damp non-code/meta-doc latent hits (preventing `.md`/plan files from entering top-3 on code queries while keeping docs first-class when `intent === 'docs'`), and filter `CODE_NOISE`/`COMMIT_NOISE` from `--explain` `bridgeTerms`.
  - **`dense-calibrated` (`v4`, `v5`, `src/index/calibrate.mjs`, `test/index-dense-calibrated.test.mjs`):**
    - Align `fallbackDenseCurve` with all `RANK_BIN_EDGES.length + 1` bins (monotone non-increasing from `min(0.95, baseRate * 4)` to `baseRate * 0.9`), preserve cosine-score margins under `phase-fusion`, and add a `v5` adapter-present + offline-zero-socket parity test.
- **Acceptance**:
  - Tests verify 1-commit translation pairs shrink cleanly, code-intent `translation` and `code-lsa` damp meta-docs, `dense-calibrated` maps all 11 rank bins cleanly under both `v4` and `v5`, and offline zero-socket invariant holds.
  - `node --test test/index-translation.test.mjs test/index-code-lsa.test.mjs test/index-dense-calibrated.test.mjs` passes 100%.

### LF06 — Fix `commit-walk` (`v4`) hub damping + head guard and `hyper-walk` (`v5`) `p1` residual & directed `doc_link`

- **Files**: `src/index/commit-walk.mjs`, `src/index/hyper-csr.mjs`, `src/index/hyper-walk.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `test/index-commit-walk.test.mjs`, `test/index-hyper-walk.test.mjs`.
- **Changes**:
  - **`commit-walk` (`v4`, `src/index/commit-walk.mjs`, `src/index/channels.mjs`):**
    - Add symmetric file-degree hub damping (`D_F^-0.35`, with median-scaled degree floor `dMin`) and superlinear commit-size damping (`1 / m_c^1.25`) to `runCommitWalk()` so high-churn repository hubs cannot soak up walk probability mass.
    - Add a **lexical-confidence head guard** in `channels.mjs` for `commit_walk` (attenuating weight `0.60 -> 0.25` when `exactAnchor || (directLexMatch && top1Margin >= 0.30)` while keeping full `0.65` weight on low-margin / vocabulary-gap / masked / verbose queries).
  - **`hyper-walk` (`v5`, `src/index/hyper-csr.mjs`, `src/index/hyper-walk.mjs`):**
    - **Fix the `p1` residual bug (`hyper-walk.mjs:267, 298, 528`):** record `p1[f]` uniformly across ALL initial seed sources (`commits`, `singletonCommits`, AND `files`) — and compute `residual = p3 - 0.25 * p1LexSem` (never penalizing true 1-hop commit-matched files relative to lexical/semantic seeds!).
    - **Make `doc_link` edges directed and intent-gated (`hyper-csr.mjs:25, 218-241`, `hyper-walk.mjs:335, 369`):** lower `DOC_LINK_WEIGHT` (`0.55 -> 0.15`), exclude `docs/plans/`, `docs/reviews/`, and `docs/research/` from auto-linked doc hubs on code queries, pass `intent` & `isMeta` into `runHyperCodeWalk()`, and damp `code -> meta-doc` `doc_link` transitions by `0.05×` (walk share `0.15 -> 0.04`) whenever `intent !== 'docs'`, while keeping `doc_link` full strength for `intent === 'docs'`.
    - Rebalance multi-seed weights to commit-dominant (`wC = 0.80`, `wL = 0.15`, `wS = 0.05`, using `wL`/`wS` primarily when commit seeds are sparse `< 5`), apply the same lexical-confidence head guard, and preserve byte-identical `SIMTHCG1` sidecar determinism.
- **Acceptance**:
  - Regression tests prove (1) direct 1-hop commit matches are NEVER penalized below lexical-seeded neighbors in `hyper-walk`, (2) code-intent queries with linked plan/ADR `.md` files never rank those meta-docs above the target code file, (3) `commit-walk` damps high-churn hubs and respects confident lexical heads, and (4) `hyper.csr` stays byte-deterministic.
  - `node --test test/index-commit-walk.test.mjs test/index-hyper-walk.test.mjs test/retrieval-v5-determinism.test.mjs` passes 100%.

### LF07 — Fix `change-grammar` intent/lift smoothing, restore `v4` `xQuAD` `diversify`, and normalize `v5` `vrisker`

- **Files**: `src/index/change-grammar.mjs`, `src/index/diversify.mjs`, `src/index/map-v2.mjs`, `test/index-change-grammar.test.mjs`, `test/index-diversify.test.mjs`, `test/index-vrisker.test.mjs`.
- **Changes**:
  - **`change-grammar` (`v4`, `v5`, `src/index/change-grammar.mjs`):**
    - Pass `intent` and `isMeta` into `completeChangeSet()` / `applySetCompletion()` so code-intent queries damp meta-doc RHS completions (`docs/plans/`, `docs/reviews/`, ADRs) unless `intent === 'docs'`, and apply Bayesian support/lift smoothing `conf * (support / (support + 2)) * min(1, Math.log2(lift) / 2)` so low-support rules cannot outrank high-confidence `{x}` templates.
  - **`diversify` (`v4`) vs `vrisker` (`v5`) (`src/index/diversify.mjs`, `src/index/map-v2.mjs`):**
    - Separate `diversifyXquad()` (conservative protected-head `xQuAD`, `lambda = 0.15`, `ranks 4..20`, zero severe drops as validated in Plan 0007) for `leverOn('diversify')` (`v4`) from `diversifyRankedList()` (`VRisker`) for `leverOn('vrisker')` (`v5`).
    - Fix `VRisker` (`src/index/diversify.mjs`): normalize `cvarGain` into `[0, 1]` by dividing by `maxPossibleCvarGain` (removing the unnormalized `1 / beta = 4×` explosion!), lower `lambda` (`0.45 -> 0.20`), tighten `windowEnd` (`30 -> 20`), and exclude non-intent meta-doc/config files from creating novel `role`/`sub` aspects on code queries so stray rank-25 files cannot displace rank-4..10 gold files.
- **Acceptance**:
  - Tests prove `v4` `diversify` and `v5` `vrisker` strictly lock ranks `1..3`, never promote a rank-25 `.md` file into top-10 on a code query, and preserve `cvarGain ∈ [0, 1]`.
  - `node --test test/index-change-grammar.test.mjs test/index-diversify.test.mjs test/index-vrisker.test.mjs` passes 100%.

### LF08 — Fix `calibrated-fusion` (`v4`): score-margin log-odds, family correlation damping, independent adoption guard

- **Files**: `src/index/calibrate.mjs`, `src/index/map-v2.mjs`, `test/index-calibrate.test.mjs`, `test/retrieval-v4-regressions.test.mjs`.
- **Changes**:
  - Upgrade `fuseCalibratedChannels()` (`src/index/calibrate.mjs`) so `v4` calibrated fusion stops throwing away continuous score margins:
    - Blend each channel's PAV rank-bin log-odds `nats_rank` with a continuous within-channel relative-margin log-odds term `gamma_m * (normScore_top30 - 0.5)` so a massive rank-1 BM25F/entity lead is preserved instead of flattened into bin `0`.
    - Apply **within-family correlation damping** (`F_lex`, `F_hist`, `F_sem`, `F_graph`): within each family, keep the strongest channel's positive log-odds at `1.0×` and damp secondary correlated channels in the same family by `0.5×` (eliminating Naive Bayes double-counting between `commit_ir` + `commit_walk`, `bm25f` + `stem`, etc.).
    - Preserve `.score` (`max` raw channel score) on returned rows (`{ path, rank, score, prob }`), never silently dropping it.
    - Gate `calibrated-fusion` adoption on its **own** held-out check (`calAdoption`: `severeDropRate <= 0.015`, `deltaMrrLower95 >= -0.002`, `deltaR10Lower95 >= 0` vs `fuseQppChannels` on the same `v4` channels) rather than riding on `ranker_adoption_v4`!
- **Acceptance**:
  - Tests assert `fuseCalibratedChannels()` strictly preserves clear top-1 score margins, damps duplicate-family channels, preserves `.score`, and refuses adoption when a synthetic calibration degrades held-out MRR or exceeds `1.5%` severe drops.
  - `node --test test/index-calibrate.test.mjs test/retrieval-v4-regressions.test.mjs` passes 100%.

### LF09 — Fix `phase-fusion` (`v5`): margin-preserving kernel, `maxPhi=2.0`, family max+residual pooling, exact weight tuning

- **Files**: `src/index/phase-fusion.mjs`, `src/index/ranker-guard.mjs`, `test/index-phase-fusion.test.mjs`.
- **Changes**:
  - Fix all four mathematical root causes in `src/index/phase-fusion.mjs`:
    1. **Margin-preserving score utility:** replace clipping `dbsfNormalizeScore` + flat `16/(15+r)` kernel with a **head-preserving score-dominant utility** (`utility = lambda * scoreNorm + (1 - lambda) * (1 / (1 + i / 4))` with `lambda >= 0.70` for scored channels `bm25f`/`commit_ir`/`code_lsa`/`translation`/`hyper_walk` and `scoreNorm = 0.65 * (raw / maxScore) + 0.35 * dbsfTop30(raw)` without top-1 saturation clipping), restoring `>= 15:1` head-to-tail discrimination matching/beating `v3`!
    2. **Restore lexical QPP headroom:** raise `PHASE_MAX_PHI` for `bm25f`, `entity`, and `stem` back to `2.0` (matching `v3`), while keeping secondary/noisy channels capped (`hyper_walk: 1.0`, `ccae: 0.9`, `translation: 1.15`, `code_lsa: 1.25`).
    3. **Within-family anti-double-counting:** aggregate channels inside each orthogonal family `{F_lex, F_hist, F_sem, F_graph}` via `max_contrib + 0.35 * sum(remaining_contribs)` so `commit_ir` + `hyper_walk` (or `translation` + `code_lsa`) reinforce without 2× additive inflation.
    4. **Rank-discounted, margin-gated family consensus:** count family support only for items in top-`10` weighted by `1 / (1 + rank / 3)` (continuous effective consensus `c_eff ∈ [0, 4]`), attenuated when `F_lex` already has a decisive top-1 margin (`>= 0.35`), so three weak rank-24 hits never multiply by `1.42×` to overtake a rank-1 lexical match.
  - Fix `tuneFamilyWeights()` (`src/index/ranker-guard.mjs:153`) to evaluate candidate `familyWeights` by invoking `fusePhaseChannels()` directly on each holdout example's channel lists (eliminating the linear-proxy mismatch).
- **Acceptance**:
  - Tests prove (1) a strong rank-1 `bm25f` lead (`score 20 vs 5`) is never overturned by three rank-15/rank-24 hits in secondary families, (2) two correlated channels in the same family produce strictly less combined energy than two orthogonal families of equal strength, (3) `tuneFamilyWeights` scores identically to `fusePhaseChannels`, and (4) `phase-fusion` explain fields (`normScore`, `rankKernel`, `phi`, `family`, `contrib`, `familyConsensusCount`) stay intact.
  - `node --test test/index-phase-fusion.test.mjs` passes 100%.

### LF10 — Mode-isolated `v4` and `v5` serve-parity training pipelines and `learning_state` persistence

- **Files**: `src/index/training.mjs`, `src/index/training-channels.mjs`, `src/index/ranker.mjs`, `src/index/ranker-guard.mjs`, `src/index/calibrate.mjs`, `src/index/map-v2.mjs`, `test/index-training.test.mjs`, `test/retrieval-v5-separation.test.mjs`.
- **Changes**:
  - Parameterize `createCausalServeEvaluator()` / `buildTrainingSet()` to build **mode-exact** stage-1 examples for both modes cleanly from the **same** single static context & causal checkpoints (avoiding duplicate FTS/symbol/graph work so `index-full` stays well under `30 s`!):
    - **`mode: 'v4'`:** evaluates `V4_DEFAULT_LEVERS` (`selective-expansion`, `commit-walk`, `translation`, `query-terms`, `doc-expansion`, `fuseQppChannels` -> `fuseCalibratedChannels`) and persists `calibration_v4`, `ranker_v4`, `ranker_adoption_v4`, `conformal_v4`.
    - **`mode: 'v5'`:** evaluates `V5_DEFAULT_LEVERS` (`hyper-walk`, `code-lsa`, `ccae`, `translation`, `query-terms`, `doc-expansion`, `fusePhaseChannels`) and persists `calibration_v5`, `ranker_v5`, `ranker_adoption_v5`, `conformal_v5`.
  - Update `readRankerSupportBatch()` (`src/index/ranker-guard.mjs`) and `readConformalState()` (`src/brief/conformal.mjs`) to accept `{ mode: 'v4' | 'v5' }`, reading `*_v5` for `v5` (with transparent fallback to `*_v4` on older caches) and `*_v4` strictly for `v4`.
  - Guarantee zero future leakage on both modes and deterministic canonical JSON serialization in `learning_state`.
- **Acceptance**:
  - Tests assert `v4` training contains zero `code_lsa`/`ccae`/`hyper_walk` leakage, `v5` training matches live `rankMapV2(..., { retrieval: 'v5' })` scores within `1e-5`, `v4` and `v5` persist independent `learning_state` keys, and repeated builds are byte-identical.
  - `node --test test/index-training.test.mjs test/retrieval-v5-separation.test.mjs test/retrieval-v5-determinism.test.mjs` passes 100%.

### LF11 — Fix `gam-ranker` (`v4`) & `res-lambda-gam` (`v5`): live recency/decisions/weighted coverage & `0.125` shrinkage tier

- **Files**: `src/index/ranker.mjs`, `src/index/ranker-guard.mjs`, `src/index/map-v2.mjs`, `src/index/csr-snapshot.mjs`, `src/index/csr-view.mjs`, `test/index-ranker.test.mjs`, `test/index-res-lambda-gam.test.mjs`.
- **Changes**:
  - **Eliminate all 3 serve-time feature-skew bugs in `map-v2.mjs:895-907` & `ranker.mjs:686-707`:**
    1. Persist lightweight per-file `(latestCommitAge, commitCount)` metadata in `learning_state` (or `file_recency` summary built during `reindex()` — zero extra SQLite queries at serve time, read inside `readRankerSupportBatch()`!) and pass `recencyMap` + `commitCountMap` into `applyGamRanker()` so `churnNormalizedRecency` matches training identically.
    2. Pass `termWeights` into `applyGamRanker()` so serve-time `keyConceptCoverage` uses the exact same weighted formula `hitW / wSum` as `training.mjs:219-228`.
    3. Pass `decisions.get(row.path)` as the 4th argument to `kindPriorFn(row.path, intent, isTestPath(row.path, root), decisions.get(row.path))` so ADRs/decisions receive exact training parity.
  - **Improve guarded adoption (`>= 75%` real, `0%` noise):**
    - Add `0.125` to `SHRINKAGE_ETA` (`[0.0, 0.125, 0.25, 0.5, 0.75, 1.0]`) so conservative repositories adopt small safe residuals instead of falling all the way to `0`.
    - Make `deltaMax` top-1-margin-aware (`deltaMax = clamp(0.15, 0.65, 0.55 * (1 - 0.5 * top1Margin)) * max(0.25, stdTop10)`), preventing the residual ranker from overturning clear rank-1 margins while keeping full authority on close ambiguous heads.
    - Validate both `v4` (`gam-ranker`) and `v5` (`res-lambda-gam`) against their respective mode-matched stage-1 baselines AND frozen `v3` (`v3Ok`).
- **Acceptance**:
  - Feature-parity test asserts `buildFeatureVector()` at serve time matches `training.mjs` feature-for-feature (`<= 1e-6`) across all 12 GAM features including `churnNormalizedRecency`, `keyConceptCoverage`, and `kindPrior` for ADRs; shuffled-noise test confirms `0/20` (`0%`) adoption on both `v4` and `v5`.
  - `node --test test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs` passes 100%.

### LF12 — Fix `margin-calib` (`CORD`) recency-recalibrated top-1 ECE `<= 0.040` and re-activate `conformal-brief`

- **Files**: `src/index/calibrate.mjs`, `src/brief/conformal.mjs`, `src/brief/assemble.mjs`, `src/brief/multi.mjs`, `test/index-calibrate.test.mjs`, `test/index-cord-calib.test.mjs`, `test/brief-conformal.test.mjs`.
- **Changes**:
  - **Eliminate chronological regime-shift miscalibration in `fitChannelCalibration()` (`src/index/calibrate.mjs`):**
    - Weight chronological OOF rows by exponential recency (`w_i = 2^(-age_i / 120)`) inside `fitPlattMarginLogistic()` so older, smaller-repo commit regimes do not bias current top-1 hit probabilities upward.
    - Add two low-variance scale-free covariates to `extractTop1Features()` (`[margin_1_2, peakedness, famConsensus/4, tier1Anchor, bm25fTop1Margin, logPoolSizeNorm]`, solved via deterministic 7×7 IRLS Newton-Raphson with L2 regularization tuned via chronological OOF log-loss).
    - Perform a strictly causal 2-parameter post-OOF **recent-block intercept + temperature recalibration** on the newest training OOF block (never touching the holdout fold!) with Empirical-Bayes shrinkage toward the recent block's hit rate — preserving `TPCR === 0` identically via `cordScaleProbabilities()`.
  - **Re-activate and harden `conformal-brief` (`src/brief/conformal.mjs`, `src/brief/assemble.mjs`, `src/brief/multi.mjs`):**
    - Read mode-matched `conformal_v4` / `conformal_v5` (with fallback to `conformal_v4`), keeping `top1Ece <= 0.05` guard active (now passing cleanly once `holdoutTop1Ece <= 0.040`!).
    - In `src/brief/multi.mjs:797`, merge and sort multi-subtask rows by calibrated `prob` / fused `rank` (not raw `score`) before calling `conformalPredictionSet()`, and avoid collapsing `focused` in `assemble.mjs` when `confSet.mode === 'deep'` drops a secondary subtask anchor.
- **Acceptance**:
  - Unit + synthetic temporal-shift tests verify `fitChannelCalibration()` achieves `holdoutTop1Ece <= 0.040`, `holdoutEce <= 0.025`, `TPCR === 0`, and split-conformal coverage inside `[0.88, 0.94]`; `readConformalState()` returns non-null and `brief --json` emits `{ setSize, alpha, topProbability }` under both `v4` and `v5`.
  - `node --test test/index-calibrate.test.mjs test/index-cord-calib.test.mjs test/brief-conformal.test.mjs` passes 100%.

### LF13 — Fix `role-projection` regexes + `v4`/`v5` `precisionGate` and `exact-pack`/`anchor-pack` `>64`-item anchor pruning

- **Files**: `src/brief/multi.mjs`, `src/brief/exact-pack.mjs`, `src/brief/render.mjs`, `test/brief-role-projection.test.mjs`, `test/brief-exact-pack.test.mjs`, `test/brief-anchor-pack.test.mjs`.
- **Changes**:
  - **`role-projection` (`src/brief/multi.mjs`):**
    - Fix `isExplicitArtifactOnlyQuery()` (`lines 274, 280`): include `migrate|switch|move|replace` in the `config` verb list (`"Migrate the configuration..."`) and leading `^test\b|^verify\b|^check\b` in the `tests` regex (`"Test the recovery path..."`), while preserving the conventional-commit and multi-clause code-first guards so real code commits never misclassify.
    - Decouple `precisionGate` (`line 491`) from `anchor-pack`/`phase-fusion` and tie it directly to `useRoleProjection` (`const precisionGate = useRoleProjection`) so **both `v4` and `v5`** benefit from precision-gated grammar projection + `deduplicateSubtaskHubs`, while standalone `+anchor-pack` / `+phase-fusion` never mutate role projection unexpectedly.
  - **`exact-pack` (`v4`) & `anchor-pack` (`v5`) (`src/brief/exact-pack.mjs`, `src/brief/render.mjs`):**
    - Remove the silent `> 64`-item abort (`exact-pack.mjs:285`): when `hard.length + soft.length > MAX_EXACT_ITEMS`, deterministically pre-prune soft candidates down to `MAX_EXACT_ITEMS - hard.length` by **retaining all primary `FILES` anchors for all `K` subtasks first**, then top-utility per-subtask `TESTS`/`FILES`, then highest marginal density soft rows — ensuring 6–8 subtask packets actually run the exact two-tier leximin DP instead of silently falling back to greedy!
    - In `buildCompactPacket()` (`src/brief/render.mjs`), ensure tight budgets (`<= 1024 B`, `>= 4` subtasks) try compact path-only `FILES` variants whenever any subtask lacks a primary `FILES` anchor so `composite@1024` and `composite@2048` both hold `1.0000`.
- **Acceptance**:
  - Regression tests verify 6- and 8-subtask prompts (`"Migrate the configuration..."`, `"Test the recovery path..."`, `> 80` candidate items) run `method: 'exact'` and cover `100%` of subtasks at `1024 B` and `2048 B`, and standalone `+anchor-pack` does not alter role projection.
  - `node --test test/brief-role-projection.test.mjs test/brief-exact-pack.test.mjs test/brief-anchor-pack.test.mjs` passes 100%.

### LF14 — Full paired qualification (`v4` & `v5` vs `v3`, `simt-dev` + `../simt-app` + `10k`/`50k` scale + noise trials)

- **Files**: `docs/research/evidence/0015-benchmark-report.md` (new), targeted tuning/bugfixes in `src/index/` or `src/brief/` only if a concrete regression surfaces during qualification.
- **Changes**:
  - Run the complete paired qualification suite on an idle machine:
    1. Internal `simt-dev` (`876` tasks × 12 strata × all `--suite v4` AND `--suite v5` arms × 3 replays, `0` missing observations).
    2. External held-out `../simt-app` (`510` tasks × 3 real-history strata × `full-v3`, `full-v4`, `full-v5`, and key single-lever/LOO arms).
    3. `20`-seed deterministic shuffled-noise adoption trials for both `v4` and `v5` (`0/20` required).
    4. `10,000`-file and `50,000`-file warm scale (`index-full`, 1-file `index-incremental`, `map-v3/v4/v5`, `brief-v3/v4/v5`, `prompt-submit`, `measureMapPhases`).
  - Verify `test/retrieval-v3-freeze.test.mjs` remains 100% byte-identical.
  - Publish `docs/research/evidence/0015-benchmark-report.md` with full tables (95% CIs, BH `q`-values, per-lever verdicts across all 22 levers, severe-drop ledger, calibration/conformal tables, and `10k`/`50k` latency tables) and an honest gate verdict for both `v4` and `v5`.
- **Acceptance**:
  - Zero missing observations across all arms and repos; report cites exact commands, SHAs, and every metric (both passes and any remaining misses) honestly; `test/retrieval-v3-freeze.test.mjs` passes 100%.

### LF15 — Ratify promotion/rollout ADRs via `simt decide`, regenerate decisions index, and verify byte-determinism

- **Files**: `docs/decisions/ADR-*.md` (created via `node bin/simt.mjs decide`), `docs/decisions-index.md` (regenerated via `node bin/simt.mjs rules decisions --yes`), `src/index/retrieval-mode.mjs` (default flip ONLY if every hard promotion gate in `LF14` cleared), `test/retrieval-v5-determinism.test.mjs`, `test/decisions-index.test.mjs`, `test/shipped-decisions.test.mjs`.
- **Changes**:
  - Author decision record(s) via `node bin/simt.mjs decide` settling:
    1. Mode-isolated `v4`/`v5` training, margin-preserving fusion (`calibrated-fusion` & `phase-fusion`), directed non-meta `HyperCodeWalk`, and recency-recalibrated `CORD` top-1 calibration.
    2. Rollout verdict grounded strictly in `LF14`: if `full-v5` (or `full-v4`) clears **every** hard promotion bar on both `simt-dev` and `../simt-app`, supersede `ADR-268`/`ADR-289` with explicit `simt-supersedes` and promote it to default while keeping `--retrieval v3|v4|v5|v2|v1` zero-rebuild rollback; otherwise retain `v3` as default and document the exact verified opt-in gains.
  - Extend `test/retrieval-v5-determinism.test.mjs` to assert byte-identical rebuilds across mode-isolated `learning_state` (`*_v4` and `*_v5`), `hyper.csr`, `latent.svd`, `commit-graph.csr`, `lexical.bmw`, and `graph.csr`, plus CLI/MCP parity across `v1`–`v5`.
  - Regenerate `docs/decisions-index.md` via `node bin/simt.mjs rules decisions --yes`.
- **Acceptance**:
  - `node --test test/retrieval-v5-determinism.test.mjs test/decisions-index.test.mjs test/shipped-decisions.test.mjs test/retrieval-v5-separation.test.mjs` passes 100%.

### LF16 — Update `docs/guides/retrieval.md`, regenerate command docs, and run isolated no-sibling full `npm test` (`ADR-031`)

- **Files**: `docs/guides/retrieval.md`, `docs/commands/*` & `skills/simt-commands/SKILL.md` (regenerated via `node bin/simt.mjs docs commands --yes` if CLI defaults or telemetry changed), `docs/plans/0015-retrieval-v4-v5-lever-fixes.md`.
- **Changes**:
  - Update `docs/guides/retrieval.md` with consumer-clean instructions reflecting the `LF14`/`LF15` rollout decision, upgraded `v4`/`v5` behavior, active `conformal-brief` diagnostics, and cited `ADR-NNN` numbers (checking rendered consumer text against every `AGENTS.md` rule: no `simt-dev`-only paths, commands, or estate repo names).
  - Run `node bin/simt.mjs docs commands --yes`, `npm run lint`, and `node bin/simt.mjs check`.
  - Run the **full `npm test` suite from an isolated temporary copy with zero sibling directories** (`ADR-031`), then delete the temp copy and record exact results in the tracker.
- **Acceptance**:
  - `node --test test/docs.test.mjs test/shipped.test.mjs test/api.test.mjs test/pack-imports.test.mjs test/spec.test.mjs` passes 100%.
  - Full `npm test` from an isolated zero-sibling consumer copy passes 100% (`0` failures).
  - `node bin/simt.mjs check` and `npm run lint` exit `0`.
