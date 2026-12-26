# Review 0006 — Retrieval v4 and v5 path to qualification

Status: **closed** — 45 row(s): 42 Complete, 3 Accepted · 2026-12-26

Verdict: **BLOCK**. v4 and v5 cannot replace v3 yet, and the S09 evidence cannot say how far each is from qualifying. S09's no-go mixes real ranking defects with measurement and learning defects. The learning layer is effectively off, the ledger misattributes its losses, the v3 reference moved, and several gates are too underpowered to pass at the effects v5 already shows. One ranking change is verified on the internal panel (RV15), and one plausible fix was tested and rejected (RV16). Fix measurement and learning first, then the ranking defects. After that, requalify on a fresh sealed panel under a power-analysed contract.

Reviewed baseline: `345f574e` on `main`, compared with the S09 evaluator and its archived results in [the Plan 0016 benchmark report](../../research/evidence/0016-benchmark-report.md) and `docs/research/evidence/0016-s09/`.

## 1. Scope

- This review covers the code Plan 0016 qualified: the stage-1 channels and their guards, v4 calibrated fusion and v5 phase fusion, the per-repository learning stack (PAV calibration, CORD, the monotone GAM, family weights and conformal sets), the dense channel, and the qualification harness with its statistics.
- It answers one question: what stops v4 or v5 from replacing v3, and what is the shortest path to a qualification that could pass?
- **Observed** means this review exercised the result: a replay of the S09 harness at the reviewed baseline, a staged fixture, a recomputation from the archived p-values and intervals, or a simulation run against the shipped functions. **Source** means the behaviour follows from the cited code and needs a regression test during implementation.
- The S09 run kept no per-task rankings, so the review rebuilt the qualification indexes for the 287 internal bases at the reviewed baseline and replayed `full-v3`, `full-v4` and `full-v5` on the internal panel.
  - The replay reproduces S09's internal gate counts: v4 19/31, v5 27/31.
  - v4's severe count fell from 27 in S09 to 23; v5's stayed at 18.
  - Per-base adoption figures and the lever counterfactuals come from the rebuilt indexes.
  - The external and sealed panels were not replayed.
- Priority: P0 blocks adoption or trust, P1 blocks the release, P2 is cleanup or qualification.

### Headline evidence

| Arm (S09) | Internal gates | External gates | Sealed gates | Severe internal | Severe external | Severe sealed |
| --- | --- | --- | --- | --- | --- | --- |
| `full-v4` | 19/31 | 13/16 | 7/16 | 3.08% | 3.84% | 3.84% |
| `full-v5` | 27/31 | 14/16 | 10/16 | 2.05% | 2.56% | 2.38% |
| `full-v5-no-query-terms` | 27/31 | 14/16 | 8/16 | 1.94% | 1.83% | 2.01% |
| `full-v5-no-doc-expansion` | 30/31 | 13/16 | 9/16 | 1.94% | 2.56% | 2.74% |

- v5 misses the 2% severe cap on the internal panel by one task: 18 of 876 tasks, against a cap of 17.5. On the external and sealed panels it misses by three to four tasks.
- For v5's observed effects, the expected number of failing non-inferiority and superiority gates is 4.3 internal, 3.6 external and 6.4 sealed. S09 observed 3, 1 and 5. Most of v5's gate misses are what a true small gain produces on strata of 120–210 tasks; they are not losses (RV04).
- **Learning is effectively off.** Across all 287 rebuilt internal bases, the guards adopted calibration on at most 1 base and the ranker on at most 6. Calibration's MRR gain was significant on 190 of those bases in v4 (RV10). The same guards accept noise in any repository whose holdout size is a power of two (RV07).
- **The ledger misattributes its losses.** It blamed translation for 13 of v4's 23 severe rows. Switching translation off alone restores none of them; switching commit-walk off restores 11 of 20 (RV01).
- **The v3 reference moved.** It changed between plans on a frozen manifest, and S09's own v3 figures cannot be reproduced from its recorded commit (RV03).
- **The cap ignores gains.** At the reviewed baseline, v4 has 69 severe gains (ΔRR ≥ +0.25) against 23 severe losses, and v5 has 52 against 18. The 2% cap counts only the losses (RV04).
- v4's real-panel losses and gains mostly come from commit-walk. Switching it off alone restores 11 of 20 severe losses, but guarding it on confident queries removed 17 severe gains (RV16, RV30). Correlated history channels also outvote a confident lexical leader on the synthetic composite stratum. Pooling history evidence by family only behind a confident leader takes v4 from 19 to 21 gates and from 23 to 21 severe losses, keeps its gains and leaves v3 byte-identical (RV15).

## 2. Decision basis

- [dev:ADR-273](../../dev-decisions/ADR-273-retrieval-v4-non-inferiority-and-regression-ledger.md) sets the qualification contract: BH-corrected non-inferiority at a 0.010 margin on every stratum, superiority on the targeted strata, at most 2% severe regressions and no saturated rank-1 loss. Ruling 3 requires the ledger to name the channel with the largest log-odds change on the top-1. RV01 brings the implementation in line with that ruling. RV04 needs a new record that supersedes the contract's statistical design.
- dev:ADR-275 and [dev:ADR-294](../../dev-decisions/ADR-294-require-causal-learning-evidence-for-retrieval-confidence.md) set the learning guards and the causal evidence that confidence requires. RV10 and RV13 need a new ruling: the current thresholds cannot be met at the holdout sizes the guards actually see.
- dev:ADR-290 sets v5's family pooling at `max + 0.35·rest`. RV19 either restores that ruling or amends it.
- [dev:ADR-291](../../dev-decisions/ADR-291-retrieval-v4-and-v5-post-fix-qualification-verdict-and-default-v3-retention.md) keeps v3 as the default and promises default users a byte-frozen v3. RV03 makes that promise testable on real panels.
- dev:ADR-295 binds dense vectors to an encoder generation. RV22 extends that identity to the runtime and to the input policy.
- ADR-013 still holds: every fix stays inside the retrieval engine and adds no product-specific heuristic that a score cannot explain.

## 3. Tracker

| ID | Slice | Priority | Lane | Tier | Files | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| RV01 | Attribute ledger displacement inside the candidate's own fusion | P0 | qualification | M | `packages/bench/src/retrieval-ablation.mjs`, `src/index/explain.mjs` | — | Complete | a839887f4b81a34aa1996d1f507e754bb3c2c05e |
| RV02 | Archive per-task receipts and per-base adoption with every run | P0 | qualification | M | `scripts/qualify-retrieval.mjs` | — | Complete | 3f90ae3ad8a10a506c206ced947422a9dadb20de |
| RV03 | Hold v3 to a pinned reference on the real panels | P0 | qualification | M | `scripts/qualify-retrieval.mjs`, `test/retrieval-v3-freeze.test.mjs` | RV02 | Complete | 6872945b52a23ed5130ad88f53f99d990233c9e6 |
| RV04 | Revise the qualification contract for statistical power | P1 | qualification | L | `packages/bench/src/retrieval-ablation.mjs` | RV01,RV02 | Complete | db24e6595c1504a40aa03eda2564325bf0d937cf |
| RV05 | Make the scale audit exercise the history-learned channels | P1 | qualification | M | `scripts/qualify-scale.mjs` | — | Complete | 3bb70579965d63a454f3e9ddaa3e17d6d811765d |
| RV06 | Cut qualification wall time without weakening its checks | P2 | qualification | M | `scripts/qualify-retrieval.mjs`, `scripts/qualify-index.mjs`, `packages/bench/src/retrieval-ablation.mjs` | RV02 | Complete | b8ab41a6b6f83a1c5c93791cfbee70490f66d3f1 |
| RV07 | Draw every adoption bootstrap from the shared generator | P0 | learning | S | `src/index/ranker-guard.mjs`, `src/measure/stats.mjs` | — | Complete | 79c053981709b1e42632006f3b77b06d5563d254 |
| RV08 | Fit learned curves and the ranker only on reachable candidates | P0 | learning | M | `src/index/ranker.mjs`, `src/index/calibrate.mjs`, `src/index/training.mjs` | — | Complete | 2642a444b344d6e85ba2c48b9ca5269cf093f1c4 |
| RV09 | Judge adoption on the order that is served | P0 | learning | M | `src/index/ranker-guard.mjs`, `src/index/ranker.mjs` | RV08 | Complete | a38adeaa2abfcd4d6bd59e55c9ab297c274859e3 |
| RV10 | Give the adoption guards the power to accept real gains | P1 | learning | L | `src/index/ranker-guard.mjs`, `src/index/calibrate.mjs` | RV04,RV07,RV09 | Complete | 352133ed5a767a306b2f069ec61a09a5de1585e1 |
| RV11 | Select family weights on data the guard has not seen | P1 | learning | M | `src/index/ranker-guard.mjs` | RV09 | Complete | 35b7578712e4ff19d51cc56549ca5fd7d4b52451 |
| RV12 | Remove train and serve skew from features, lists and pools | P1 | learning | L | `src/index/training-channels.mjs`, `src/index/training-context.mjs`, `src/index/calibrate.mjs`, `src/brief/conformal.mjs` | RV08 | Complete | aa75cb40cce02b24caed798e427f67ea5d4276b2 |
| RV13 | Make the confidence evidence gates attainable | P1 | learning | M | `src/brief/conformal.mjs`, `src/index/confidence-evidence.mjs`, `src/index/causal-pool.mjs` | RV07,RV10,RV15 | Complete | 8b34ab8c52c9e0a89468957310419d2dd21a944c |
| RV14 | Smooth recent-block shrinkage and serve the newest commits | P2 | learning | S | `src/index/cord-calibrate.mjs`, `src/index/served-refit.mjs`, `src/index/ranker.mjs` | RV10,RV15 | Complete | 839b397cbac726afc5396e21429c48a2edc76827 |
| RV15 | Pool correlated history evidence in v4 fusion | P0 | ranking | M | `src/index/qpp.mjs`, `src/index/map-v2.mjs`, `src/index/cord-calibrate.mjs` | — | Complete | 2dc648b9229c208cfda1e0639c9bc36b0eb682d4 |
| RV16 | Guard the lexical leader on its margin alone | P1 | ranking | M | `src/index/channels.mjs`, `src/index/map-v2.mjs` | — | Complete | 06a55d617af96805c0807276c3757d5138acb81a |
| RV17 | Seed hyper-walk from the guarded commit set | P0 | ranking | S | `src/index/map-v2.mjs`, `src/index/hyper-walk.mjs` | — | Complete | 0a38f03ec6b956bfca56b182c89b433154ef70c4 |
| RV18 | Keep query-term reweighting from replacing a confident leader | P1 | ranking | M | `src/index/query-terms.mjs`, `src/index/graph-read.mjs` | RV16 | Complete | 301aa6b4031c678f4e62e7feec9e63e40c71bba5 |
| RV19 | Bring phase fusion back to its ruling | P1 | ranking | M | `src/index/phase-fusion.mjs`, `src/index/channels.mjs`, `src/index/commit-ir.mjs` | RV16 | Complete | d3fe783ea9081a24728384be743d7c0154fb7169 |
| RV20 | Remove no-op levers and unordered SQL limits | P2 | ranking | S | `src/index/retrieval-mode.mjs`, `src/index/query-terms.mjs`, `src/index/ccae.mjs` | — | Complete | 7908147642b745e5a5e14863785389ea3405501e |
| RV21 | Gate the dense channel by its own confidence | P1 | ranking | M | `src/index/channels.mjs`, `src/index/map-v2.mjs`, `src/index/qpp.mjs`, `src/index/phase-fusion.mjs` | RV15,RV19 | Complete | 67f83446d02fef516232b08b5cd3a79c4f7c7010 |
| RV22 | Encode each input alone and bind the runtime version | P1 | dense | M | `packages/embed/src/inference.mjs`, `packages/embed/src/identity.mjs` | — | Complete | 0d1105937c670a93c636925f34cc226ae616a1aa |
| RV23 | Re-embed changed files on every reindex path | P1 | dense | S | `src/watch/runner.mjs`, `src/index/open.mjs`, `src/index/persist.mjs` | — | Complete | 1623383f5b3463ca6479c437e60a692e6cb14f15 |
| RV24 | Load and score vectors without per-query sorting and copying | P2 | dense | M | `src/index/embed-build.mjs`, `src/index/vectors.mjs`, `src/index/vector-values.mjs`, `src/index/live.mjs` | RV22 | Complete | 4a299f0e5db16348050953cc4fb3138679074ddd |
| RV25 | Bound per-query token work to ranked candidates | P1 | ranking | M | `src/index/map-v2.mjs`, `src/index/query-terms.mjs` | RV18,RV20,RV27 | Complete | ceb2828c9621a6728ddee2c20a0a9aea5e5190a3 |
| RV26 | Requalify v4 and v5 on a fresh sealed panel | P1 | qualification | M | `docs/research/evidence/` | RV03,RV05,RV11,RV12,RV13,RV21,RV22,RV23,RV25,RV28,RV30,RV40,RV41,RV42,RV43,RV44 | Complete | 03e2f503fd8125894d862c27603c0735c401e89c |
| RV27 | Make the byte-identical query-path SQL and tokenising wins | P1 | ranking | M | `src/index/lexical-store.mjs`, `src/index/translation.mjs`, `src/index/map-v2.mjs` | RV15,RV16,RV17 | Complete | ab7f49038e6dc4757ccfea500163be5e24bc0f28 |
| RV28 | Score v4 and v5 expansion terms from the BMW sidecar | P1 | ranking | M | `src/index/prf.mjs`, `src/index/map-v2.mjs` | RV27 | Complete | 76412223fd349d719f7626b9553f3b8067637e93 |
| RV29 | Cache build-derived walk structures by build identity | P2 | ranking | S | `src/index/commit-walk.mjs`, `src/index/hyper-walk.mjs`, `src/index/code-lsa.mjs` | RV17 | Complete | fcd3988cd676668556cca61df10e043801029c14 |
| RV30 | Let the ranker learn when to trust commit-walk evidence | P1 | learning | L | `src/index/ranker.mjs`, `src/index/training-channels.mjs` | RV08,RV09,RV10,RV12 | Accepted | Measured, not landed: walk features adopted fewer rankers, added v4 severe losses and loosened the guard on noise |
| RV31 | Finish train and serve parity for the learned channels | P1 | learning | L | `src/index/training-channels.mjs`, `src/index/training-context.mjs`, `src/index/calibrate.mjs`, `src/brief/conformal.mjs` | RV12 | Complete | b6afbcf989164f944b87812bc00427bd32d3569b |
| RV32 | Rule on the classifier kinds that moved v3 | P1 | qualification | S | `docs/dev-decisions/`, `src/brief/kind.mjs` | RV03 | Complete | 90be43f2e488def0b524104ea30d1264d0ee0998 |
| RV33 | Make the remaining learned inputs causal | P2 | learning | L | `src/index/training-channels.mjs`, `src/index/training-context.mjs`, `src/index/calibrate.mjs`, `src/brief/conformal.mjs` | RV31 | Complete | 14a7f8fab8bc4ae2376ede4b85d23e5638df8a8b |
| RV34 | Build bases incrementally and bound the cache | P1 | qualification | M | `scripts/qualify-index.mjs`, `scripts/qualify-retrieval.mjs`, `scripts/qualify-cache-key.mjs` | RV06 | Complete | 2ff90d8a9de800f0b8a700e628070cbaacf32d29 |
| RV35 | Build history terms, the concept map and query embeddings causally | P3 | learning | L | `src/index/training-context.mjs`, `src/index/training-history.mjs`, `src/index/training-concepts.mjs`, `src/index/training-embedding.mjs`, `src/index/persist.mjs` | RV33 | Complete | 774e047266a71793e63a0e0f4b77be59257f6dae |
| RV36 | Make learned state independent of how the index was built | P1 | learning | M | `src/index/training.mjs`, `src/index/ranker.mjs`, `src/index/store.mjs` | — | Complete | 99c455abb5ff5b76dc441636e2fdc8fc6aae9fb9 |
| RV37 | Rank dense and sparse runs on the same working tree | P0 | qualification | S | `scripts/qualify-dense.mjs`, `scripts/qualify-index.mjs`, `scripts/qualify-retrieval.mjs` | — | Complete | fe5508b1131b67495ed1ab0285017ca4e116f072 |
| RV38 | Keep shard workers from pruning the cache | P1 | qualification | S | `scripts/qualify-retrieval.mjs` | RV34 | Complete | d70be968da2b0a14f808571cc137067d1c563df0 |
| RV39 | Diagnose the native-runtime failures under load | P2 | qualification | S | `test/finetune-loop.test.mjs`, `packages/embed/src/inference.mjs`, `src/index/embed-builtin.mjs` | — | Accepted | blocked: needs a recurrence: 103 attempts did not reproduce it; read the raw gate log when it fails — Accepted as a known risk: 103 attempts did not reproduce it; if it recurs, read the raw log in .simt/local/gate |
| RV40 | Keep the ranker from reading an absent feature as evidence | P1 | learning | M | `src/index/ranker.mjs`, `src/index/training.mjs` | RV10 | Complete | 51f9e54a3bba50d0b1a83d135cc593a9513dfcaf |
| RV41 | Adopt learned state only for a gain worth serving | P1 | learning | M | `src/index/adoption-guard.mjs` | RV40 | Accepted | no change: dev:ADR-308's rule stands; see Outcome |
| RV42 | Train the v4 ranker on the base scores it is served over | P2 | learning | M | `src/index/training.mjs`, `src/index/ranker.mjs` | RV14 | Complete | 6aeea55e54dc3c4cbc3adf90e175e9d606e6eb7a |
| RV43 | Freeze the package decisions a qualification run indexes | P1 | qualification | M | `scripts/qualify-retrieval.mjs`, `scripts/qualify-cache-key.mjs`, `scripts/qualify-v3-reference.mjs`, `src/decisions/source.mjs` | RV03 | Complete | ec42e2476ad95fa62daeb89e37a27500f1926544 |
| RV44 | Repin the v3 reference over frozen package decisions | P1 | qualification | S | `docs/research/evidence/v3-reference-internal.json.gz`, `test/qualify-v3-reference.test.mjs`, `docs/dev-decisions/` | RV43 | Complete | 5ae9ce93605a1e1b138131eefe080ccfd540f35a |
| RV45 | Make CodeLSA's word bridge independent of query history | P1 | ranking | S | `src/index/morph.mjs`, `test/index-code-lsa.test.mjs` | — | Complete | 6e4cb4bdab96473065adff49d50997f3879b5bf3 |

Lanes own disjoint files, so two lanes can run at once.

- **qualification** owns the harness and its statistics.
- **learning** owns the fitted state and calibrated fusion.
- **ranking** owns the query path, its channels, QPP and phase fusion, and every query-path performance slice.
- **dense** owns the encoder, vector persistence and vector loading.

RV15 is the only slice that crosses lanes: it reclassifies translation in the family table in `src/index/cord-calibrate.mjs`, which RV13 and RV14 also edit, so both depend on it.

- The order puts measurement first: the bootstrap fix (RV07) and causal attribution (RV01) precede anything judged by them.
- `simt decide` numbers records at the time it runs, so RV04, RV10 and RV13 file their records in that order.

The ranking slices change scores that the learned state was fitted on. Reindex a base before measuring a ranking change with learning enabled, and record which fusion version fitted the state. Accept every ranking slice on the real panel with severe gains and losses both reported. The review's own test of a plausible guard fix lost more than it saved (RV16).

### RV01 — Attribute ledger displacement inside the candidate's own fusion

**Observed.** [`largestChannelDelta`](../../../packages/bench/src/retrieval-ablation.mjs#L181) names the channel with the largest difference between the baseline arm's raw value and the candidate arm's raw value for the candidate's top-1. The two arms record different units:

- v3 and v4 record raw channel scores, because [`explainRanks`](../../../src/index/explain.mjs) spreads the row.
- v5 records phase-fusion contributions.
- Calibrated fusion records nats.

On a staged fixture this produced two false attributions:

- v5 was charged with "stem −16.29", because v3's raw stem score of 16.46 sat against v5's contribution of 0.169.
- v4 was charged with "translation 31.88" from translation's raw score alone.

A synthetic case in which the rival won only through `commit_walk` and code-lsa was charged to `bm25f`. The Plan 0015 and Plan 0016 attributions ("translation 10/18", "stem 8/20", "commit_ir 7/20") steered S02 and S03 and are not causal. dev:ADR-273 ruling 3 requires the change on the top-1 in log-odds.

**Observed on the internal panel.** The review replayed every severe row at the reviewed baseline. For each row it switched off one ranking lever at a time and recorded which removals restore the gold to v3's reciprocal rank. Two `real-composite` rows per arm have a reciprocal rank of 0 in both v3 and the candidate, so they carry no signal and are left out.

| Lever whose removal alone restores the gold | v4 rows (of 20) | v5 rows (of 16) |
| --- | --- | --- |
| commit-walk | 11 | — |
| query-terms | 4 | 1 |
| translation | 2 (removing two-stage or query-terms also restores both) | 1 |
| hyper-walk | — | 4 |
| phase-fusion | — | 3 |
| doc-expansion | 1 | 1 |
| code-lsa (v5 only) | — | 1 |
| no single lever | 5 | 8 |

The ledger's own attribution for the same rows reads translation 13, commit_ir 3 and commit_walk 1 for v4, and stem 7 and commit_ir 5 for v5. Neither stem nor commit_ir is a lever that can be switched off alone. In the five v4 rows and eight v5 rows that no single lever restores, the loss comes from levers acting together, or from the common two-stage pipeline itself.

**Change.** Inside the candidate arm, record each channel's fused contribution to the wrong top-1 and to the best-ranked gold file, and name the largest positive difference. Add a counterfactual attribution for severe rows: re-rank with one lever off at a time and name the levers whose removal restores the gold rank. Report both in the ledger, and show the evidence units explicitly.

**Accept.** Each arm's observations carry per-path contributions in one unit. Fixture rows that the stem and translation artefacts mislabelled are attributed to the channel that actually moved the rival above gold. A counterfactual column exists for every severe row, and it reproduces the table above at the reviewed baseline.

**Files.** `packages/bench/src/retrieval-ablation.mjs`, `src/index/explain.mjs`.

**Verify.** `node --test test/retrieval-ablation.test.mjs test/retrieval-lever-diagnostics.test.mjs`.

### RV02 — Archive per-task receipts and per-base adoption with every run

**Observed.** The S09 run archived the task manifests, the gates and per-arm summaries; despite its name, `docs/research/evidence/0016-s09/observations.json` holds summaries, not per-task observations. The run kept no per-task rankings, no gold reciprocal ranks per arm, no fused contributions and no per-base adoption decisions. Its working tree and cache were deleted. Every causal question in this review needed a replay of the 287 internal bases. `quality.json` holds the ledger rows but not the rankings that produced them.

**Change.** Write a compressed receipt per panel and arm alongside the gates. Each task gets:

- the top 20 paths with fused scores and contributions;
- gold reciprocal rank and recall;
- the active levers and the reasons each guard fired.

Each base gets every adoption decision: calibration, CORD, ranker, family weights and conformal. Record the decision, its reason and the statistics it was judged on. Keep the receipt small enough to archive with the evidence report, and name its digest in the report. RV03 and RV06 also add to `scripts/qualify-retrieval.mjs`, so write the receipt in a module of its own, as the index build and base cache already are.

**Accept.** One qualification run reproduces this review's analyses, from ledger attribution to the adoption rate per mode, without rebuilding an index. The receipt for 876 tasks and three arms is under 10 MB compressed.

**Files.** `scripts/qualify-retrieval.mjs`.

**Verify.** `node --test test/retrieval-ablation.test.mjs test/bench-v4-strata.test.mjs`.

### RV03 — Hold v3 to a pinned reference on the real panels

**Observed.** On the same frozen manifest, `v4-tasks.json` (unchanged since 2026-11-29), v3 moved between Plan 0015 and S09:

| Stratum | Metric | Plan 0015 v3 | S09 v3 |
| --- | --- | --- | --- |
| internal verbose-body | MRR | 0.5980 | 0.5728 |
| internal lexical-heldout | R@10 | 0.7301 | 0.7253 |
| internal lexical-120 | R@10 | 0.5355 | 0.5438 |
| external verbose-body | MRR | 0.7684 | 0.7487 |

The review replayed v3 on the same manifest at the reviewed baseline and traced the movement:

| Run | verbose-body MRR | lexical-heldout R@10 | identifier-masked MRR |
| --- | --- | --- | --- |
| Plan 0015 | 0.5980 | 0.7301 | — |
| S09 (evaluator `16900b7d`) | 0.5728 | 0.7253 | 0.2584 |
| Reviewed baseline | 0.6043 | 0.7301 | 0.2543 |
| Reviewed baseline, `src/brief/kind.mjs` from `16900b7d` | 0.5981 | 0.7301 | 0.2543 |
| Reviewed baseline, the whole source tree from `16900b7d` | 0.5981 | 0.7301 | 0.2543 |

- **The new classifier kinds move v3.** `src/brief/kind.mjs` gained the research, chore and writing kinds after S09, and it feeds v3's walk intent. Those kinds alone account for the change from 0.5981 to 0.6043. No commit since S09 touches the index code.
- **S09's own v3 cannot be reproduced.** Running S09's query-time code through the same harness on the same manifest gives 0.5981, not 0.5728. S09's two internal runs agree with each other. The remaining difference therefore comes from something its receipts do not pin: index-time code outside the index modules, or the environment.

The `full-v3` arm runs the candidate checkout's own v3 code, so every paired comparison is against a v3 that moves with shared code. Comparisons from plan to plan are therefore confounded; v4's internal ledger went from 18 to 27 severe tasks across the same interval. [The freeze test](../../../test/retrieval-v3-freeze.test.mjs) pins v3 only on a synthetic fixture.

**Change.** Snapshot the v3 top-k rankings of the internal panel at a pinned reference, then compare each run's `full-v3` arm with that snapshot. Report drift per stratum as its own gate, separate from the paired v4 and v5 comparison. A change that moves v3 must say so and carry its own decision, as dev:ADR-291 requires. Keep the paired comparison against the moving v3, because that is the decision the default user faces.

**Accept.** A change to shared code that alters a v3 ranking on the real panel fails a named check that lists the tasks it moved. RV32 rules on the `kind.mjs` change. A replay from a run's receipts reproduces that run's v3 summary exactly.

**Files.** `scripts/qualify-retrieval.mjs`, `test/retrieval-v3-freeze.test.mjs`.

**Verify.** `node --test test/retrieval-v3-freeze.test.mjs test/retrieval-v3-compat.test.mjs`.

**Outcome.** RV03 landed in `15c4dfd3`. That commit message records only the tests, so here is the end-to-end evidence, from real panel runs:

- **The gate on the real panel.** The first run checked against a pinned reference, at `8429bb82` and pinned by RV32, compared 780 v3 rankings and moved none.
- **Replay from receipts.** Two internal panel runs were replayed from their receipts: one at `c1b6636c`, one at `8429bb82` with RV04 applied. Each reproduced its run's `full-v3` summary in all 12 strata: reciprocal rank and recall@10 match to within 4.4 × 10⁻⁸, the receipt's six-place rounding, with the same measured counts.

### RV04 — Revise the qualification contract for statistical power

**Observed.** These figures are recomputed from the archived p-values and intervals.

- **BH runs over every reported metric, not just the gated ones.** [`compareRetrieval`](../../../packages/bench/src/retrieval-ablation.mjs#L426) corrects across 65 rows internally and 24 externally. Restricting BH to the gated hypotheses moves:
  - `full-v5` internal superiority from 5/7 to 6/7: identifier-masked R@10 goes from q 0.0649 to 0.0210;
  - `full-v4` from 2/7 to 3/7.

  External and sealed results barely change.
- **Several gates cannot pass at v5's observed effects with the current stratum sizes (120–210).** For 80% power at the effect v5 shows, the required stratum size is:
  - sealed identifier-masked R@10: 1,074 for non-inferiority and 3,035 for superiority;
  - sealed lexical-heldout R@10 superiority: 1,863;
  - sealed verbose-body R@10 superiority: 11,242;
  - internal lexical-120 R@10 non-inferiority: 425. This gate fails for every v5 variant, at a point estimate of +0.0256 and a lower bound near −0.02.
- **Passing every gate is close to impossible for a modestly better candidate.** Treating the gates as independent, the probability that v5 passes all of them on every panel is close to zero.
- **The sealed panel is spent.** Its results have now steered S02 and later slices.
- **Strata are not independent samples.**
  - 150 internal commits are scored three times, once each in identifier-masked, lexical-heldout and verbose-body, and 61 of them a fourth time in lexical-120. The 876 tasks come from about 290 distinct commits.
  - v4's 23 severe rows come from 19 commits, and v5's 18 from 15.
  - The severe share counts a commit once per stratum it appears in.
- **The ledger counts only losses.** At the reviewed baseline, v4 has 69 severe gains against 23 severe losses, and v5 has 52 against 18.

**Change.** Write a dev decision that supersedes dev:ADR-273's statistical design. It must cover:

- one pre-registered primary endpoint per targeted stratum;
- BH applied only to the gated family;
- non-inferiority margins tied to stratum size, or strata grown to the size the margin needs;
- the severe ledger stated as net harm (severe losses minus severe gains, with an upper confidence bound) next to the absolute cap, both counted per distinct commit;
- a fresh sealed panel drawn once and used once.

Keep the saturated rank-1 gate. Move the harness's bootstrap onto the shared generator RV07 adopts, and delete the harness's private copy of it.

**Accept.** The new record states the power of each gate at a declared minimum effect, and the harness prints that power next to each result. Recomputing S09 under the new contract is a documented exercise, not a qualification.

**Files.** `packages/bench/src/retrieval-ablation.mjs`, plus one new record filed with `node bin/simt.mjs decide`.

**Verify.** `node --test test/retrieval-noninferiority.test.mjs test/retrieval-ablation.test.mjs`.

**Outcome.** dev:ADR-306 replaces dev:ADR-273's statistical design, and the harness implements it.

- **One primary endpoint per stratum.** It is reciprocal rank for ranking strata, `minSubtaskCoverage@2048` for the composite strata and `precisionAt10` for `impact-governance`. Recall@10 and the other metrics are reported, not gated.
- **Correction covers the gated families only.** One family is non-inferiority across every stratum; the other is superiority across the four targeted strata.
- **Margins are sized to the stratum.** Each is `clamp(2.80 × σ / √n, 0.010, 0.050)`, with `σ` declared per stratum, and every gate prints its margin and its power at a 0.03 effect.
- **The ledger counts commits.** The 2% cap now counts commits with a severe loss. A second gate requires the 95% upper bound of net harm (loss commits minus gain commits) to be at most 0.
- **The bootstrap uses the shared generator.** Every p-value is unchanged.
- **Receipts record each task's commit.**

The documented exercise reran the internal panel at `8429bb82` under the new gates. It is not a qualification: the endpoints are registered for RV26's fresh panel. Every ranking matched the earlier run.

| Gate | v4 | v5 |
| --- | --- | --- |
| Non-inferiority, 12 strata | 12/12 | 12/12 |
| Superiority, 4 targeted strata | 2/4 (fails `lexical-heldout`, `real-composite`) | 4/4 |
| Severe-loss commits ≤ 2% | fail: 16 of 471 (3.40%) | fail: 13 of 471 (2.76%) |
| Net harm upper bound ≤ 0 | pass: −0.042 (53 gain commits) | pass: −0.042 (49 gain commits) |
| Saturated rank-1 | pass | pass |

On this panel, v5 now fails only the commit cap. Counted per commit, that cap is stricter than the 2% of tasks it replaces, which v5 missed at 2.05%.

dev:ADR-307 then moved the cap to 3% of commits. 2% of tasks corresponds to 2.7–3.0% of commits on this panel, so a 2%-of-commits cap was a tightening no one decided. At `c1b6636c`, `full-v5` and `full-v5+dense` pass all 19 of the harness's gates. `full-v4` still fails the cap (3.40%) and the two superiority gates. The figure was set after this panel had been seen, so RV26's fresh panel is its first real test.

### RV05 — Make the scale audit exercise the history-learned channels

**Observed.** `scripts/qualify-scale.mjs` now times suite v4 and v5 (the S01 fix). Its 50k fixture is still a set of one-line modules with almost no commit history, and its one prompt names exact paths, which turns translation off. The 50k latency figure therefore excludes:

- `commit_ir`, commit-walk, hyper-walk and translation;
- the learned state;
- the vector load (RV24).

These are the channels whose cost grows with history. A fixture shaped like the scale fixture, once indexed, holds 5 translation rows, 2 concept-map rows, no change-grammar rules and one commit. On this repository's own history, by contrast, one `rankMapV2` call takes about 150 ms in v3, 410 ms in v4 and 270 ms in v5 (RV27). The scale report's v3 rows also time the *baseline* engine, 488 commits behind the candidate, so a v3 difference between the 10k rows reflects engine drift, not v4 or v5.

**Change.** Build the scale panel from real checkouts with synthetic history replayed on top, or from a large real repository. Time every quality task's map query, not one prompt. Report p50 and p95 per mode, with and without learned state and dense.

**Accept.** The scale report shows non-zero history channel work for v4 and v5, plus per-stage timings, at 10k and 50k.

**Files.** `scripts/qualify-scale.mjs`.

**Verify.** `node --test test/scale-latency-regression.test.mjs`.

**Outcome.** RV05 replays a seeded 3,000-commit history onto the scale fixture, which takes 18 s at 10k and 108 s at 50k. It then times v3, v4 and v5 on the candidate engine over twelve prompts that name no path, with and without learned state.

- **Every prompt engaged a history channel** in every mode.
- **At 50k,** p50/p95 was 141/253 ms for v3, 148/286 ms for v4 and 153/165 ms for v5.
- **Learned and unlearned rows were within noise.** The synthetic history adopted no calibration or ranker, so it does not yet time a served learned state.

Per-stage timings are not reported, because `rankMapV2` has no hook for the history channels. Dense is reported as skipped, because the fixture is indexed without vectors.

### RV06 — Cut qualification wall time without weakening its checks

**Observed.** The internal replay at the reviewed baseline took 28.5 minutes on eight workers, with about half of the 287 bases already cached. Building the remaining bases took about 23 minutes; evaluating 876 tasks across three arms took about 6.

- **Cold builds by design.** The [preindex worker](../../../scripts/qualify-index.mjs#L74) deletes `.simt` before every base, even though each worker's bases are adjacent in history.
- **The cache is keyed on the evaluator's HEAD** ([key](../../../scripts/qualify-retrieval.mjs#L263)). Any commit, including a docs-only one, invalidates every cached index. The reverse also holds: uncommitted changes never invalidate it. A run of a working tree whose training code changed reuses indexes whose learned state was trained by the committed code. Every per-slice panel figure for RV11 to RV19 was measured this way, so those figures reflect each slice's serving changes only.
- **Every (task, arm) pair is evaluated three times** ([loop](../../../packages/bench/src/retrieval-ablation.mjs#L506)) as a determinism check.
- **The three panels run one after another.**
- **The fixture template build fails intermittently.** In 3 of about 20 internal runs while landing RV01, RV16 and RV18, building the fixture template failed. Twice, `reindex` failed because the co-change `git log` could not read the parent of the fixture's head commit. Once, the fixture's own `git commit` failed with `Error building trees`. The run aborts before any task is evaluated, and a rerun of the same tree passes. [`commitFixture`](../../../scripts/qualify-retrieval.mjs#L47) already retries a related race (`could not parse HEAD`).

**Change.**

- Key the cache on a digest of the files that affect indexing and ranking (`src/` and the encoder), not on HEAD.
- Build each worker's bases incrementally in chronological order. Cold-build a sampled subset and require byte-identical learned state and rankings.
- Run the full determinism triple on a stratified sample of tasks plus every severe row, and one evaluation elsewhere.
- Run the panels concurrently when the cores allow it.
- Find the fixture race and remove it, rather than retrying around it.

**Accept.** A docs-only commit reuses the cache. A full v3/v4/v5 run on three panels takes under a third of the current wall time. A deliberately introduced nondeterminism is still caught by the sampled check. Ten consecutive internal runs complete without a fixture build failure.

**Files.** `scripts/qualify-retrieval.mjs`, `scripts/qualify-index.mjs`, `packages/bench/src/retrieval-ablation.mjs`.

**Verify.** `node --test test/retrieval-ablation.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v5-determinism.test.mjs`.

**Outcome.** RV06 landed the content-keyed cache, the sampled determinism check and the fixture fix:

- **Cache key.** It is a digest of the working tree's `src/`, `package.json` and the two index scripts, plus the encoder code when dense is on.
- **Fixture race.** The cause was git's background maintenance after each fixture commit. It repacked the object store while the next command read it. Eight concurrent fixture builds lost objects in 11 of 24 runs before the fix and in none of 24 after.

Ten consecutive internal runs have not been made yet. Incremental builds, concurrent panels and the wall-time target moved to RV34.

### RV07 — Draw every adoption bootstrap from the shared generator

**Observed.** [`pairedBootstrapLower95`](../../../src/index/ranker-guard.mjs#L71) draws `state % n` from the low bits of a mod-2^32 linear congruential generator.

- **Power-of-two holdouts.** When `n` is a power of two, each resample is a permutation of the sample, so the lower bound equals the sample mean. On noise with a mean of +0.012, the bound was positive in:
  - 26/40 series at n=32, 30/40 at n=64 and 28/40 at n=128;
  - only 2–7/40 at n = 31, 33, 63, 65, 90 and 96.
- **Young repositories hit those sizes.** The holdout is `N − floor(0.7·N)` over at most 300 eligible commits.
  - Every internal base holds 300 commits, so its holdout is 90; all 287 rebuilt bases were checked, and the defect did not touch S09.
  - A repository with 105–106 eligible commits gets a holdout of 32, and one with 212–213 gets 64. That is where a consumer that opts into v4 or v5 starts.
- **Parity alternates.** Draw parity strictly alternates. On an alternating ± series the generator reports a lower bound of 0 where a proper generator reports −0.02.
- **Two more generators exist.** A second, separate Mulberry32 sits in [`retrieval-ablation.mjs`](../../../packages/bench/src/retrieval-ablation.mjs#L81) next to the one in [`stats.mjs`](../../../src/measure/stats.mjs#L14).

**Change.** Draw the adoption guards' bootstrap from the generator in `src/measure/stats.mjs`, and delete the linear congruential generator. RV04 moves the harness onto the same generator, because it owns `retrieval-ablation.mjs`. Add a noise test that sweeps `n` across powers of two and their neighbours.

**Accept.** On noise, the guard's false-adoption rate is flat across `n` and at or below its nominal tail. `ranker-guard.mjs` defines no generator of its own.

**Files.** `src/index/ranker-guard.mjs`, `src/measure/stats.mjs`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs`.

### RV08 — Fit learned curves and the ranker only on reachable candidates

**Observed.** [Training](../../../src/index/training.mjs#L165) injects every commit positive into the candidate pool, including positives that stage-1 never retrieved.

- **The GAM fit does not filter them out.** [The fit loop](../../../src/index/ranker.mjs#L325) keeps them; [the evaluation](../../../src/index/ranker.mjs#L537) filters on `inStage1`.
- **The effect is large.** With 30% of positives injected, the `bm25fVsHistBalance` bin for "no lexical and no history evidence" saturates at +4 while the other bins fall to −0.5…−0.9. At serve time that bin boosts every candidate with no evidence, and the guard then rejects the model.
- **The PAV curves likely share the bias (Source).** Unreachable gold inflates the "absent" and deep-rank bins, while negatives outside the pool are dropped ([calibrate.mjs](../../../src/index/calibrate.mjs#L233)).

**Change.** Filter on `inStage1` in `fitMonotoneGam` and in the PAV fit. Report unreachable positives as a recall ceiling, not as training labels.

**Accept.** With injected unreachable positives, the fitted GAM bins match a fit without them. The PAV "absent" bin no longer rises with the injection rate.

**Files.** `src/index/ranker.mjs`, `src/index/calibrate.mjs`, `src/index/training.mjs`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-calibrate.test.mjs test/index-training.test.mjs`.

### RV09 — Judge adoption on the order that is served

**Source.** The [ranker guard](../../../src/index/ranker-guard.mjs#L262) sorts candidates by score alone. Serving and stage-1 pin tier-1 entities first (`map-v2.mjs`, `training-channels.mjs`). The baseline in the guard is therefore an order that is never served; that is the source of the phantom gain of `baseScore` over `stage1Order`. Q04 compensated by requiring the model to beat both orders, a two-comparison test that costs power.

**Change.** Evaluate every candidate order with the serving comparator, tier first. With η=0 the evaluated order then equals the stage-1 order, and the second comparison can go.

**Accept.** A test asserts that the η=0 order equals `stage1Order` for an example with tier-1 anchors, and the guard runs one comparison per endpoint.

**Files.** `src/index/ranker-guard.mjs`, `src/index/ranker.mjs`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs`.

### RV10 — Give the adoption guards the power to accept real gains

**Observed.** On all 287 internal bases rebuilt at the reviewed baseline, each with a 90-commit holdout:

- **v4 calibration adopted on 0/287 bases.** Its holdout MRR lower bound was above zero on 190/287 (66.2%; mean ΔMRR +0.026, ΔR@10 +0.0018). On 43 of those 190, the only failing check was an R@10 lower bound between −0.01 and 0.
- **v5 calibration adopted on 1/287.** Its MRR lower bound was above zero on 115/287 (40.1%).
- **The ranker adopted on 1/287 bases in v4 and 6/287 in v5.** The rejections were no significant gain (244 and 242) and the regression budget (42 and 39).

**Remeasured after the training fixes.** In the first full rebuild after RV06 keyed the cache on content, every training change through RV33 was trained into all 287 bases:

| Learned state | Adopted | Rejected because |
| --- | --- | --- |
| v4 calibration | 0/287 | regression budget 244, holdout guard 43 |
| v4 ranker | 0/287 | no significant gain 287 |
| v5 calibration | 4/287 | regression budget 148, holdout guard 135 |
| v5 ranker | 5/287 | no significant gain 282 |
| v5 family weights | 7/287 | no significant gain 209, regression budget 61, no inner gain 10 |

Against cached learned state, v4 was unchanged at 24/31 gates and 20 severe rows. v5 held at 28/31 gates and 18 severe rows, with severe gains up from 53 to 57. The training fixes are therefore not where v4 and v5 will improve until the guards can accept a fit.

The binding constraint is [`deltaR10Lower95 >= 0`](../../../src/index/calibrate.mjs#L772). A typical rejection: ΔMRR +0.050 (lower bound +0.026) refused on an R@10 lower bound of −0.00995 when the mean R@10 change was −0.00006. The S09 leave-one-out arms for calibrated fusion, the GAM ranker, res-λ-GAM and margin-calib therefore measured nearly nothing; their rows match the full arm.

Simulation against the shipped guards shows why:

- The severe-drop rule allows at most 1.5% of about 90 holdout commits, one commit ([ranker-guard.mjs](../../../src/index/ranker-guard.mjs#L318)). A reranker where 6% of commits lose 0.5 RR passes it 2–4% of the time, whatever its net gain.
- Power at ΔMRR 0.04, 0.06 and 0.08 is 15%, 32% and 58% at n=90 with a 0.0025 tail. It would be 82%, 97% and 100% at n=250 with a 0.025 tail.
- The existing noise test proves nothing. Gold has `baseScore` 5 against at most 1.5, so it always ranks first. With headroom, n=90 adopts 1/40 noise series.

**Change.** Write a dev decision that supersedes the guard thresholds in dev:ADR-275 and dev:ADR-294. It must specify:

- an R@10 non-inferiority margin, not `>= 0`;
- fixed-sequence testing over η, MRR before R@10, at full α;
- pooled rolling-origin evaluation: fit on the folds before f, test on fold f, plus the holdout;
- severe drops as an upper confidence bound against the qualification cap;
- at least 10,000 bootstrap draws.

Rewrite the noise test with real headroom. Report the adoption rate per mode in every qualification (RV02).

**Accept.**
- On simulated real gains of ΔMRR 0.04, power is at least 80% with the false-adoption rate on noise at or below 2.5%.
- On the internal panel, calibration adoption is reported per mode and is above zero wherever the MRR lower bound is positive and R@10 is non-inferior.

**Files.** `src/index/ranker-guard.mjs`, `src/index/calibrate.mjs`, plus one new record filed with `node bin/simt.mjs decide`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs test/index-calibrate.test.mjs`.

**Outcome.** dev:ADR-308 replaces the guard thresholds of dev:ADR-275 ruling 3, and one module, `src/index/adoption-guard.mjs`, now decides adoption for calibration, the ranker and v5 family weights.

- **Pooled rolling-origin evaluation.** Each of the five training folds after the first is judged by a fit on the folds before it, and the results are pooled with the holdout: 258 commits where the holdout alone gave 90.
- **Arms corrected, not sequenced.** Every shrinkage arm is tested for MRR superiority and R@10 non-inferiority (margin 0.025) at α/k. The largest arm that passes and is eligible is adopted. Eligible means its severe-loss share has a 95% upper bound of at most 0.03 and it is not worse than v3. Family weights divide α by the ten weightings they compare.
- **10,000 bootstrap draws** from the shared generator.

Simulated at 258 commits, one arm has 82% power at ΔMRR 0.04; the old calibration guard had 2.3%. Noise adoption is 1.3% overall and 2.8% with no severe losses, against a 2.5% target that dev:ADR-308 accepts and explains. On real learners with headroom noise, calibration adopted 0 of 300 series, where the old guard adopted all 300.

A first draft tested the arms as a fixed sequence, largest η first. A cold rebuild of the internal panel rejected it: every ranker adoption was at η = 1, and on 49 v4 bases and 78 v5 bases a smaller arm passed every test and was never reached.

| Adopted, of 288 bases | Before | Fixed sequence | Landed rule |
| --- | --- | --- | --- |
| v4 calibration | 1 | 2 | 2 |
| v4 ranker | 0 | 1 | 22 |
| v5 calibration | 5 | 28 | 28 |
| v5 ranker | 5 | 37 | 73 |
| v5 family weights | 7 | 20 | 18 |

Calibration meets the Accept bar. v5 adopts on all 28 bases where its MRR bound is positive and R@10 is non-inferior. v4 adopts on 2 of 36; the severe-loss bound refuses the other 34.

The panel's gates did not improve:

- **v4** stays at 16/19, with severe-loss commits at 15 (3.18%), down from 16. On real bases, 3 tasks rise (+1.00 reciprocal rank), and 2 severe losses are fixed.
- **v5** falls from 19/19 to 17/19. It fails composite non-inferiority, and severe-loss commits reach 17 (3.61%). On real bases, 17 tasks move, 8 up and 9 down, for a net −0.21 reciprocal rank.

All four new severe losses are synthetic composite tasks: `composite-010`, `-015`, `-019` and `-020`. The guard now adopts the v5 ranker on the generated fixture repository: ΔMRR +0.064 on its commit history, lower bound +0.020 at α/5. On one subtask of each prompt, the ranker's bounded residual pushes the gold source file below a distractor. That subtask's relevance falls from 1.0 to 0.59, and the 2048-byte packet then covers the subtask with its guide document and drops the source. Switching off the v5 ranker on the fixture restores all four. Switching off calibration restores none. RV40 takes the defect on.

### RV11 — Select family weights on data the guard has not seen

**Observed.** [`tuneFamilyWeights`](../../../src/index/ranker-guard.mjs#L150) picks the best of ten candidates on the same holdout it reports, view by view, with no correction. It adopted family weights for 5/40 pure-noise series.

- **The baseline is not the candidates' baseline.** It is the stage-1 order, while the candidates are scored on lists rebuilt with V5 default weights, no `maxPhi` and merged entity tiers.
- **The result is served unconditionally.** Yet GAM base scores were built with uniform family weights.
- **Serving reads learned state on every query.** [`readRankerSupportBatch`](../../../src/index/ranker-guard.mjs#L371) reopens the database and JSON-parses the ranker model, the calibration and FILE_RECENCY, even when nothing was adopted. Phase fusion forces this path on every v5 query. FILE_RECENCY parsing takes 4.1 ms at 10k files and 24.7–26.5 ms at 50k, against a 50k p50 budget of 120–180 ms.

**Change.**

- Select on an inner fold and confirm on the holdout under the RV10 guard.
- Rebuild the candidate lists exactly as serving builds them.
- Serve the weights only when they are adopted.
- Store family weights apart from the ranker, and parse FILE_RECENCY only when the ranker is adopted, cached by the training head.

**Accept.** Noise adopts family weights at or below the guard's nominal rate. The weights are served only with a recorded adoption. A v5 query with no adopted ranker parses no recency.

**Files.** `src/index/ranker-guard.mjs`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-phase-fusion.test.mjs`.

### RV12 — Remove train and serve skew from features, lists and pools

**Observed and Source.** Training and serving differ in at least the following ways. Each difference moves a learned curve away from what is served:

- **PRF and concept-map expansion.** Serving runs v3's pseudo-relevance feedback when there is no direct lexical match, and runs concept-map expansion. Training does neither. The review observed the PRF branch running for v5; its effect on scores is Source.
- **`directLexMatch` comes from different lists.** Training derives it from `effectiveLexical`, serving from raw BM25. That changes the guard and the weights of commit-walk, translation and code-lsa.
- **History terms and file content.** Training strips `history_terms`, which serving scores under doc-expansion. Training also reads HEAD content for modified files, which inflates top-1 rates (Source).
- **Calibrated fusion lists.**
  - Tier-2 entity ranks restart at 1 at serve, while training concatenates the tiers.
  - `v4Lists` is never attached to examples, so the fit rebuilds lists from a truncated pool with fixed weights.
- **CORD inputs.**
  - At serve, CORD receives the blended rank in [0,1], but it was fitted on the stage-1 `baseScore`.
  - Conformal sets `tier1Anchor` from the resolver and sets bm25f to 0.
  - The pool is 120 in training and 200 at serve, and served probabilities are never validated.
- **The embedding channel is never trained.** v4 serves bucket 1 of `fallbackDenseCurve` whatever the cosine.
- **The calibration guard judges an unpooled baseline (Source).** After RV15, serving blends a family-pooled QPP baseline into calibrated fusion and pools uncalibrated v4 fusion behind a confident leader. The calibration adoption guard still compares calibrated fusion and QPP fusion with unpooled baselines.
- **Token coverage.** On the native path, document tokens cover only the rows BMW hydrates, so the coverage feature is 0 for other candidates at serve but not in training.

**Change.** Build training examples through the serving code path with the same options, and attach the serving lists to each example. Fit the embedding channel's curve like any other channel's. Then add a parity test that scores one commit through both paths and compares every feature and every list.

**Accept.** A parity test covers a direct-lexical query, a PRF query and a tier-2 query, and finds no feature or list difference between the training and serving paths.

**Files.** `src/index/training-channels.mjs`, `src/index/training-context.mjs`, `src/index/calibrate.mjs`, `src/brief/conformal.mjs`.

**Verify.** `node --test test/index-training.test.mjs test/index-calibrate.test.mjs test/index-cord-calib.test.mjs test/brief-conformal.test.mjs`.

### RV13 — Make the confidence evidence gates attainable

**Observed.** These results come from simulating a perfectly calibrated model at the holdout sizes the learner sees.

- **Top-1 ECE.** With N=90, ECE over 10 bins is about 0.094. The model passes dev:ADR-294's limit of 0.040 in 1.8% of trials, 21% at N=270 and 63% at N=600.
- **Coverage.** A perfect split-conformal at 45/45 lands inside the 0.88–0.94 window 42% of the time.
- **Both together.** The joint gate passes in under 1% of trials.

Confidence therefore never turns on, whatever the model's quality.

**Change.** Write a dev decision that supersedes dev:ADR-294 ruling 3. It should:

- pool the causal out-of-fold predictions (folds 1–4 plus the holdout, about 250 commits);
- measure debiased or equal-mass ECE with a resampling consistency test;
- replace the fixed coverage window with a confidence-interval test on coverage.

**Accept.** A perfectly calibrated simulated model passes the gate at least 80% of the time at the pooled size. A model off by 0.05 fails at least 80% of the time.

**Files.** `src/index/cord-calibrate.mjs`, `src/brief/conformal.mjs`, plus one new record filed with `node bin/simt.mjs decide`.

**Verify.** `node --test test/index-cord-calib.test.mjs test/brief-conformal.test.mjs`.

**Outcome.** dev:ADR-311 supersedes dev:ADR-294 ruling 3. Confidence is now judged on the causal out-of-fold predictions pooled with the holdout: 258 commits on every panel base. Each commit is predicted only by curves and a CORD calibrator fitted on earlier folds. Three tests replace the fixed bands:

| Evidence | Test | Passes when |
| --- | --- | --- |
| Top-1 calibration | Equal-mass ECE against labels resampled from the model's own probabilities | p ≥ 0.05 and debiased ECE ≤ 0.040 |
| Candidate calibration | Upper bound on the debiased ECE, from a bootstrap over whole commits | Bound ≤ 0.02 |
| Coverage | Interval around the measured coverage of a threshold fitted on the earlier half | Interval holds the nominal level |

Below 210 pooled commits there is no confidence. `CONFORMAL_EVIDENCE_VERSION` and `LEARNING_VERSION` both rise to 4. A version-3 state keeps dev:ADR-294's bands rather than falling to the laxer version-2 rule.

The candidate test first asked for exact calibration, with a consistency p-value. The cold rebuild refused all 288 bases on it at p = 0.001, although their debiased candidate ECE was only 0.0015 to 0.014. With about 50,000 candidate rows, that test detects any miscalibration, however small. The landed test bounds the size of the miscalibration instead. Its tolerance tightens from dev:ADR-294's 0.025 to 0.02, which a model 0.05 too high still fails.

In simulation at 258 commits, a calibrated model passes 94.0% of the time. Models 0.05 too high and too low pass 9.0% and 0.0%. Commit-level label correlation of 0.5 on the logit leaves the calibrated model at 90.6%. The bar does not hold at a correlation of 1.0: there the calibrated model passes only 59.6%.

On a cold rebuild of the internal panel:

| | Before | After |
| --- | --- | --- |
| v4 confidence on, of 288 | 1 | 119 |
| v5 confidence on, of 288 | 0 | 168 |
| v5 gates | 19/19, 14 severe | 19/19, 14 severe |
| v4 gates | 16/19 | 16/19 |

No graded task changed, including the 20 of 36 real-composite tasks on bases where v5 confidence is now on. Coverage refuses most of the rest: 131 bases in v4 and 109 in v5. A threshold fitted on a base's earlier commits does not hold on its later ones, which is a fair forward-in-time refusal.

### RV14 — Smooth recent-block shrinkage and serve the newest commits

**Observed.**

- **The shrinkage is a step.** `recalibrateRecentBlock`'s prior weight jumps from 4R to R/2 at z²=4 ([cord-calibrate.mjs](../../../src/index/cord-calibrate.mjs#L302)). Drift is measured in-sample, because the base model was also fitted on the recent fold. dev:ADR-294 ruling 2 requires smooth shrinkage.
- **`clampProb(NaN)` returns NaN.** ECE then drops the row but keeps its weight.
- **A comment has drifted.** The half-life comment says 120 commits; the code uses 160.
- **The newest commits never reach serving.** After adoption, the served models are not refit on train plus holdout, so the newest 90 commits never inform them.

**Change.**

- Use continuous shrinkage, `B = min(1, k/z²)`, and hold the recent fold out of the base fit.
- Reject non-finite probabilities at the boundary.
- Fix the comment.
- After adoption, refit on all folds with the adopted hyperparameters.

**Accept.** Shrinkage is continuous in z². A NaN input raises a named error. The served state includes the newest fold.

**Files.** `src/index/cord-calibrate.mjs`, `src/index/calibrate.mjs`.

**Verify.** `node --test test/index-cord-calib.test.mjs test/index-calibrate.test.mjs`.

**Outcome.** dev:ADR-312 settles three changes. It supersedes the step at `z² = 4` and the in-sample drift measurement in dev:ADR-293.

- **Shrinkage.** The recent block's prior weight is `4R · B`. B is 1 within two standard errors of drift, and `(4 / z²)²` beyond, so it is continuous at the edge. On the regime-shift fixture (`z² = 66.5`) the prior is 1.04 and the served holdout top-1 ECE is 0.036, against the 0.040 bar. The review's `min(1, k / z²)` could not both keep the prior whole within noise and shed it under a large shift: `k = 4` scores 0.049 on that fixture, and `k = 0.5` halves the prior at one standard error.
- **Drift.** It is measured on a Platt fit of the prior rows alone. A non-finite probability raises `NonFiniteProbabilityError`.
- **Serving.** An adopted ranker is refit on all folds and served at its adopted η. An adopted calibration is refit too, unless confidence is served on it, because the confidence threshold's evidence was measured on the causal model. Verdicts and evidence stay causal, and a refit model records `fittedOn: 'all-folds'`. `LEARNING_VERSION` is now 5.

A cold rebuild of the internal panel, compared with RV28's:

| Measure | Result |
| --- | --- |
| Gates | unchanged: v4 16/19, v5 19/19 |
| Severe losses | unchanged: v4 15, v5 14 (2.97%) |
| Real tasks moved, v4 | 3, net +0.001 |
| Real tasks moved, v5 | 4, net +0.43 |
| full-v3 arm | byte-identical |

Adoption is unchanged except that confidence lost one base in each mode (v4 118, v5 167 of 288). The panel's 29 v4 and 78 v5 adopted rankers are now served refit on all folds.

### RV15 — Pool correlated history evidence in v4 fusion

**Observed.** Replaying the composite stratum at the reviewed baseline reproduces S09: v4's multi-subtask coverage at 1,024 tokens is 0.8667, against 1.0 for v3 and v5. In all four lost subtasks, a `src/impl/unitNN.mjs` distractor replaced the gold file. The trace for one of them shows how:

- The prompt is "Fix the symptom where double-clicking a button creates two orders in dedupe.mjs."
- v4 ranks `src/impl/unit11.mjs` at 0.9401 over `src/dedupe.mjs` at 0.9237.
- `unit11` is first in `commit_ir`, commit-walk and translation, and second in `directional`.
- [The QPP fusion](../../../src/index/qpp.mjs#L62) that calibrated fusion blends at 70% adds one contribution per channel. Its CombMNZ multiplier also rewards presence across correlated lists.
- Translation is learned from commits, but [CORD classes it as semantic](../../../src/index/cord-calibrate.mjs), so the history family's damping does not reach it.
- The guard lets `unit11` through because it is lexical #4, inside the top-5 corroboration window.
- Removing any one of translation, commit-walk or calibrated fusion restores the gold. Removing the GAM ranker does not.
- **On real repositories v4 never reaches calibrated fusion.** It runs only when calibration was adopted ([map-v2.mjs](../../../src/index/map-v2.mjs#L516)), which happened on no internal base (RV10). On the real panel, v4 therefore fuses with the same `fuseQppChannels` as v3.

Two prototypes were tested on the internal panel at the reviewed baseline. Both change only v4's call to `fuseQppChannels`: they pool contributions by family (the maximum per family plus half of each secondary), count confident families rather than lists in CombMNZ, and classify translation as history evidence. The second pools only when the lexical leader is confident, meaning an exact anchor or a lexical top-1 margin of at least 0.30. v3 was byte-identical in every run.

| v4 variant | Gates | Severe losses | Severe gains | identifier-masked MRR | lexical-heldout MRR | verbose-body MRR | composite coverage@1024 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Reviewed baseline | 19/31 | 23 | 69 | 0.3188 | 0.7136 | 0.6537 | 0.8667 |
| Pool every query | 21/31 | 22 | 54 | 0.2990 | 0.7097 | 0.6326 | 1.0 |
| Pool only behind a confident leader | 21/31 | 21 | 70 | 0.3202 | 0.7192 | 0.6508 | 1.0 |

- **Pooling every query is a bad trade.** It fixes the synthetic cases but costs 15 real severe gains: stacked history evidence helps when the lexical signal is weak.
- **Pooling behind a confident leader keeps the gains.** It fixes the composite, vocabulary-gap and saturated rank-1 failures and keeps the real-stratum means.
- **Ten v4 gates still fail on the internal panel.**
  - Non-inferiority fails on lexical-120, lexical-legacy-30 and real-composite.
  - Superiority fails on identifier-masked, lexical-heldout and real-composite.
  - The 2% cap fails at 21 losses.
- **The external and sealed panels were not replayed.**

**Change.**

- Pool v4's QPP fusion by signal family only when the lexical leader is confident, and leave it unpooled otherwise.
- Classify translation as history evidence.
- Keep v3's call byte-identical.
- When calibrated fusion becomes adoptable (RV10), blend the same pooled baseline.
- When RV16 unifies the margin, re-measure this slice against it.

**Accept.**
- The internal-panel row for the confident-leader variant is reproduced or bettered.
- The external and sealed panels show no new failing gate.
- v3 rankings are unchanged (RV03).
- The composite and vocabulary-gap fixture cases rank gold first.

**Files.** `src/index/qpp.mjs`, `src/index/map-v2.mjs`, `src/index/cord-calibrate.mjs`.

**Verify.** `node --test test/index-qpp-fusion.test.mjs test/retrieval-v3-freeze.test.mjs test/retrieval-v4-regressions.test.mjs`.

### RV16 — Guard the lexical leader on its margin alone

**Observed.** Every margin guard requires `directLexMatch && top1Margin >= 0.30`: [`guardHistoricalHits`](../../../src/index/channels.mjs#L66) and the channel weights at [lines 136–148](../../../src/index/channels.mjs#L136).

- **`directLexMatch` and the margin come from different lists.** `directLexMatch` is a stem or resolver overlap on the top 5 of `feedbackInput`; the margin comes from `effectiveLexical`.
- **Without `directLexMatch` there is no guard.** In simulation, a file with no lexical evidence that is first in `commit_ir`, hyper-walk, code-lsa and translation beats a bm25f leader by margins up to 0.58. That cannot happen under v3's RRF.
- **With the guard active, it still leaks.** Commit hits survive for the whole lexical top 5 ([line 71](../../../src/index/channels.mjs#L71)), so a rival at lexical #2 beats the leader at margins up to 0.57 (v3: 0.44). RV15's `unit11` passed as lexical #4.
- **The 0.30 threshold means different things in different places (Source).**
  - The guard and CCAE measure it on `effectiveLexical`, which applies the kind prior twice and adds a phrase bonus.
  - Selective expansion measures on raw BM25 over non-meta documents.
  - Phase fusion measures lexical-family energy.
- **Commit-walk is never guarded at all.** [`guardHistoricalHits`](../../../src/index/channels.mjs#L65) filters `commit_ir` and translation hits. Commit-walk hits pass untouched, and only their weight drops on a confident query.
- **But guarding commit-walk makes v4 worse on the real panel.** The review put commit-walk under the same guard as `commit_ir`, on top of RV15's confident-leader pooling. On the internal panel:
  - gates fell from 21/31 to 16/31;
  - severe losses rose from 21 to 26;
  - severe gains fell from 70 to 53;
  - verbose-body MRR fell from 0.6508 to 0.6133.

  Dropping the `directLexMatch` precondition gave identical results. Commit-walk is the largest source of v4's real severe losses (RV01) and also of its gains, and a rule that narrows it removes both. The S09 leave-one-out row agrees: without commit-walk, v4 passes 15/31 gates.

**Change.**

- Compute the lexical margin once, from raw bm25f over non-meta documents.
- Use that margin in the guard, CCAE, selective expansion and phase fusion.
- Drop the `directLexMatch` precondition, so a missing stem or resolver match no longer disables the guard.
- Do not narrow history evidence by rule. RV30 makes when to trust it a learned, guarded decision.

**Accept.**
- The simulated displacement cases with no direct lexical match keep the leader above τ.
- A test asserts that the guard, CCAE, selective expansion and phase fusion read the same margin value.
- On the internal panel, severe gains do not fall, with gains and losses both counted by RV01.

**Files.** `src/index/channels.mjs`, `src/index/map-v2.mjs`.

**Verify.** `node --test test/retrieval-v4-regressions.test.mjs test/index-phase-fusion.test.mjs test/index-ccae.test.mjs test/retrieval-v5-separation.test.mjs`.

### RV17 — Seed hyper-walk from the guarded commit set

**Observed.** [Hyper-walk](../../../src/index/map-v2.mjs#L335) is seeded with the raw `commit_ir` seeds before [the guard](../../../src/index/map-v2.mjs#L447) runs. In simulation, the S02 documentation guard dropped `docs/research/old-note.md` from `commit_ir`, but hyper-walk still emitted it first. It tied with the code file at 0.605867 and won on path order. The same commit is also counted twice in the history family: once through `commit_ir`, and again through hyper-walk at residual weight 0.65.

**Change.** Apply the S02 documentation guard to hyper-walk's seeds, dropping the documentation paths the guard removes from `commit_ir`. Count a commit once per family. Do not otherwise narrow the walk's seeds: RV16 shows a rule that narrows walk evidence costs more than it saves.

**Accept.** The simulated case ranks the code file first. A test asserts that no path the guard removes appears in hyper-walk output for the same query. On the internal panel, v5's severe gains do not fall. Hyper-walk alone restores 4 of v5's 16 scorable severe losses (RV01), and like commit-walk in v4 it may carry gains too.

**Files.** `src/index/map-v2.mjs`, `src/index/hyper-walk.mjs`.

**Verify.** `node --test test/index-hyper-walk.test.mjs test/retrieval-v5-separation.test.mjs`.

### RV18 — Keep query-term reweighting from replacing a confident leader

**Observed.** On a 30-term query with uniform document frequency, non-identifier terms after position 20 drop to weight 0.15 while title terms sit near 0.95 ([query-terms.mjs](../../../src/index/query-terms.mjs#L195)). Those weights flow into:

- the bm25f rescore;
- `commit_ir`, where they switch scoring from SQLite bm25 to a JS BM25 whose average length comes from the matched rows only;
- hyper-walk seeds, translation, code-lsa and the ranker's coverage feature.

The guards then measure the margin on the reweighted list, so they cannot protect v3's leader. Of the S09 v5 variants, `full-v5-no-query-terms` has the best severe ledger on every panel: 17/876, 10/547 and 11/547.

**Change.** Reweight only when the unweighted bm25f margin is below τ, or add the reweighted list as a residual channel instead of replacing the lexical score. Keep `commit_ir` on SQLite's unweighted bm25.

**Accept.** For a confident unweighted leader, the leader is unchanged with query-terms on. The severe ledger for `full-v5` is no worse than `full-v5-no-query-terms` on the internal panel.

**Files.** `src/index/query-terms.mjs`, `src/index/graph-read.mjs`.

**Verify.** `node --test test/index-query-terms.test.mjs test/retrieval-v5-separation.test.mjs`.

**Outcome.** The internal panel measured RV18 in five variants, and two findings changed the slice.

- Reweighting a short query almost never changes bm25f. Its weights touch only common boilerplate terms, and the margin gate changed no short-query task on the panel.
- Gating a verbose query, or reading the guards' margin from the unweighted list, cost v4 its verbose-body recall@10 superiority (0.7598 and 0.7596 against 0.7678).

What landed:

- The gate applies to short queries only.
- Verbose queries are always distilled.
- The guards read the margin of the list actually served.
- `commit_ir` scores with SQLite's unweighted bm25, and training mirrors FTS5 exactly.

Against main, v4 keeps 23/31 gates with severe losses down from 22 to 20, and v5 keeps 28/31 with 18 severe losses. The bar of no more severe losses than `full-v5-no-query-terms` is missed by one task (18 against 17).

**Follow-up, the one-task miss.** At `c1b6636c`, the extra severe task is `verbose-e5b9afc3`. Its gold `src/studio/public/app.js` falls from rank 1 to 2 behind `src/studio/public/pulse.js`. Removing `query-terms` alone restores it. A reproduction on the cached base matched the panel to six digits and found no defect:

- The query has 48 tokens, so it is distilled. Nothing is pruned, and the stats match the index.
- **The distillation works as designed.** It keeps the `What:` line at full weight and demotes generic body prose, which is where `app.js` earns its matches. The title terms point at the sibling `pulse.js`, and without the lever the two were 0.10 apart in fused score.
- **Every single-knob change trades this task for another.** Without the 0.15 floor, `overview.js` takes rank 1 and `src/plan/index.mjs` drops from 6 to 11. Without the title-clause multiplier, `app.js` recovers, but `src/plan/index.mjs` drops to 18.

So the task is left as it is: changing weights for one panel task would be tuning to the panel. Under dev:ADR-306, which counts commits, the bar holds: `full-v5` and `full-v5-no-query-terms` both have 13 severe-loss commits. That task's commit already has a severe loss in another stratum in both arms, and `full-v5` has 49 severe-gain commits against 47.

The reproduction did find one weakness worth its own measurement, though it is not the cause here. The identifier test is exact-token, so `slices` and `detail` are floored at 0.15 while their inflections `slice` and `details` keep their weight.

### RV19 — Bring phase fusion back to its ruling

**Observed.**

- **The residual weights depart from dev:ADR-290.** The ruling sets family pooling at `max + 0.35·rest`; [the code](../../../src/index/phase-fusion.mjs#L14) uses 1.0 for the lexical and graph families, 0.65 for history and 0.50 for semantic.
- **The consensus damping margin includes stem.** A stem hit on the rival cut `lexTop1Margin` from 0.49 to 0.30, which raised the rival's consensus multiplier from 1.049 to 1.126.
- **`commit_ir` has no `maxPhi` of its own.** It falls back to the 2.0 ceiling bm25f uses. Lists led by one commit reached phi 1.59–2.0 in simulation.
- **One commit is counted twice in the history family (from RV17).** `commit_ir` and `commit_walk` are separate lists in `F_hist`, so a commit's files contribute through both. RV17 left this here because deduplicating it changes the family pooling.
- **Ties are broken by path.** Files from one commit tie exactly. A tie with `bin/c.mjs` kept the S02 guard from firing where the same tie with `src/c.mjs` let it fire. Two files with identical evidence got consensus multipliers of 1.14 and 1.035 from list position alone.

**Change.**

- Compute the damping margin from bm25f and entity only.
- Restore the ruled residual weights, or record new ones in a decision with their evidence.
- Cap `commit_ir` at `maxPhi ≤ 1.0`, or scale it by `min(1, distinctCommits/3)`.
- Give tied scores the rank of the first equal score, and have the guard check every tied head.
- Count a commit once in the history family.

**Accept.** Files with identical evidence get identical contributions whatever their paths. A test pins the residual weights to the governing record.

**Files.** `src/index/phase-fusion.mjs`, `src/index/channels.mjs`, `src/index/commit-ir.mjs`.

**Verify.** `node --test test/index-phase-fusion.test.mjs test/retrieval-v5-determinism.test.mjs`.

**Outcome.** RV19 landed the tie, margin and guard fixes, and dev:ADR-303 records why it kept the rest. Each proposal was measured on the 242 internal tasks any variant moved, using cached learned state:

- **Uniform 0.35 residuals** cost `full-v5` 3.46 in summed reciprocal rank and 7 severe rows.
- **A `commit_ir` cap of 1.0** cost a further 5.16 and 5 severe rows.
- **Counting a commit once** in the history family cost 4.19.
- **Scaling the cap by distinct commits** changed no task.

On the full panel, v5 holds at 28/31 gates and 18 severe rows. v4 rises from 23 to 24 gates, because the tied-head guard is shared. Accept is met under dev:ADR-303: the residual weights are pinned to that record.

### RV20 — Remove no-op levers and unordered SQL limits

**Observed.** `margin-calib` appears only in [the lever list](../../../src/index/retrieval-mode.mjs#L38); `full-v5-no-margin-calib` is identical to `full-v5` in S09.

**Source.** Three queries take a `limit` with no tie-break, so which rows they return depends on rowid order and can change after a rebuild:

- `query-terms.mjs` lines 345 and 356 use `order by bm25(fts) limit` with no tie-break;
- `ccae.mjs` line 460 uses `limit 120` with no `order by`.

**Change.** Implement `margin-calib` or remove it from the lever list, the arms and the evidence. Add a path tie-break to every limited query that feeds ranking.

**Accept.** Every lever in `V5_DEFAULT_LEVERS` changes behaviour in at least one test. Rankings are identical across a rebuild that changes rowid order.

**Files.** `src/index/retrieval-mode.mjs`, `src/index/query-terms.mjs`, `src/index/ccae.mjs`.

**Verify.** `node --test test/retrieval-v5-separation.test.mjs test/index-query-terms.test.mjs test/index-ccae.test.mjs`.

**Outcome.** RV20 removed `margin-calib`, which no code read and no record defined. The three limited ranking queries now break bm25 ties by path, and CCAE takes its 120 candidates by bm25 rank. On the rebuilt internal panel, all 876 v4 and v5 rows were identical to `main`.

Accept is only partly met. A new test proves that the source reads every lever. But six levers change nothing on the separation fixture, because they need trained state, a corpus past the stage-1 cap, or a multi-part brief: `two-stage`, `change-grammar`, `conformal-brief`, `res-lambda-gam`, `vrisker` and `anchor-pack`.

### RV21 — Gate the dense channel by its own confidence

**Observed.** Dense has a fixed weight of 1.5 ([channels.mjs](../../../src/index/channels.mjs#L158)), while translation, code-lsa and commit-walk back off when the lexical match is strong.

- **Normalisation stretches it.** Both fusers min-max normalise each channel's top 30, so dense's top hit always scores 1.0 however flat its cosines are.
- **Its confidence is pinned at the floor.** Its phi is floored at 0.25, and five real queries measured only 0.25–0.45, so the floor decides.
- **v4 ignores its confidence entirely.** v4 uses bucket 1 of `fallbackDenseCurve` regardless; RV12 trains that curve.
- **The flips are severe drops.** On real cosine curves, a disagreeing dense channel flips a bm25f plus stem lead of up to 13% (flat curve) or 16% (peaked) under both v4 and v5 fusion. Each such flip is a ΔRR of −0.5. In S07, 134 of 135 queries had a dense contribution.

**Change.**

- Derive dense confidence from the cosine gap, `c = clamp01(((cos1 − cos5)/σ_N − a)/b)`, with σ_N over all scanned cosines; RV24 must keep returning σ_N when it switches to top-k selection. Fit `a` and `b` on the internal panel and confirm on the others.
- Set the weight to `c` times the same lexical-confidence back-off the other semantic channels use, with `maxPhi` 1.0 and no 0.25 phi floor in either fuser.
- Add a counterfactual top-1 guard: if dense alone changes the top-1, keep the sparse top-1 unless `c` is high.
- Let dense ranks 21–80 feed only the stage-1 pool.

**Accept.** The simulation cases pass as unit tests. On every panel, the `+dense` severe ledger is no worse than sparse.

**Files.** `src/index/channels.mjs`, `src/index/map-v2.mjs`, `src/index/qpp.mjs`, `src/index/phase-fusion.mjs`.

**Verify.** `node --test test/index-dense-calibrated.test.mjs test/index-qpp-fusion.test.mjs test/index-phase-fusion.test.mjs`.

**Outcome.** dev:ADR-304 rules the change and holds the sweep that fitted it. Dense now gets weight only once its cosine gap clears two scan sigmas: `c = clamp01(((cos1 − cos5)/σ − 2)/3)`. Its phi has no floor and a ceiling of 1.0, only its top 20 are fused, and the sparse top-1 holds below `c = 0.6`.

On the internal panel, measured after RV37 so that both arms rank the same tree:

| `full-v4+dense` against sparse | Rows moved | Up | Down | ΔRR | Severe | Gates |
| --- | --- | --- | --- | --- | --- | --- |
| Before | 183 | 54 | 129 | −4.31 | 25 | 23/31 |
| After | 3 | 1 | 2 | −0.01 | 20 | 24/31 |

The sparse arm has 20 severe rows, so Accept holds on this panel. The v3, v4 and v5 arms were unchanged in every row.

- **Dense still adds no gain with the bundled encoder.** No setting in the sweep moved more rows up than down.
- **The top-1 guard and the 20-hit limit decided no row here.**
- **`v5` dense was first measured at `c1b6636c`.** The `full-v5+dense` arm existed, but no run had selected it. Against sparse `full-v5`, 7 tasks move, 4 up and 3 down, for a reciprocal-rank sum of +1.33: two tasks of one commit go from 0.5 to 1, and one `real-composite` task from 0 to 0.33. Its gates under dev:ADR-306 are those of sparse v5 (18 of 19, failing only the commit cap). Severe-gain commits rise from 49 to 51.
- **`v4` dense, remeasured at `c1b6636c`, matches the figures above:** 3 tasks move, 1 up and 2 down, and its gates are those of sparse v4.
- **The constants were fitted on this panel only;** no other panel confirms them.
- **A gated query now fuses nothing,** so the dense receipt also counts scan hits and gated queries.

### RV22 — Encode each input alone and bind the runtime version

**Observed.** The INT8 model has 24 `DynamicQuantizeLinear` nodes. Each computes one scale over the whole tensor, padding and the other rows of the batch included. Measured cosine for the same text under different conditions:

- 0.9945 when the document is encoded alone vs in a batch of 32;
- 0.9927 between two different batches;
- 0.9912 for a query padded to 128 vs at its exact length.

Documents run padded to 128 in batches of 32, while incremental rebuilds embed only the changed files. An index's vectors therefore depend on its build history, and queries and documents are encoded under different conditions. The [identity](../../../packages/embed/src/identity.mjs) hashes the model and the code but not the onnxruntime version, which `package.json` allows to float within `^1.20.0`.

**Change.** Encode every input alone at its exact length. That makes a query 7.2 → 1.1 ms and documents about 10% slower. Version the input policy, add the runtime version to the identity, reindex, and remeasure recall as ADR-292 ruling 4 requires.

**Accept.** The same text produces byte-identical vectors alone, in any batch and after an incremental rebuild. A runtime version change invalidates stored vectors.

**Files.** `packages/embed/src/inference.mjs`, `packages/embed/src/identity.mjs`.

**Verify.** `node --test test/embed-builtin.test.mjs test/embed-package.test.mjs test/embed-tokenizer-parity.test.mjs`.

### RV23 — Re-embed changed files on every reindex path

**Source.** Watch, `openIndex` and init reindex without `embed`, and every changed source's vectors are deleted when it is rewritten ([persist.mjs](../../../src/index/persist.mjs#L528)). They return only on an explicit `index --embed`. Dense therefore misses exactly the recently edited files, often the likeliest targets, and nothing reports the gap.

**Change.** Re-embed changed files whenever a vector generation exists and embedding is configured. Report vector coverage over listed files wherever dense is reported.

**Accept.** After a watch-driven edit, the edited file has a vector of the current generation, and the dense report shows 100% coverage.

**Files.** `src/watch/runner.mjs`, `src/index/open.mjs`, `src/index/persist.mjs`.

**Verify.** `node --test test/watch-runner.test.mjs test/index-live-overlay.test.mjs test/index-dense-calibrated.test.mjs`.

### RV24 — Load and score vectors without per-query sorting and copying

**Observed.** These timings are from a synthetic 50k × 384 index.

- **Loading.** [`readEmbeddings`](../../../src/index/embed-build.mjs#L92) runs on every graph load where dense is on and costs 250–520 ms of SQL. Its `order by path` alone costs about 165 ms. Decoding plus per-float revalidation adds 135 ms.
- **Scoring.** [`rankByCosine`](../../../src/index/vectors.mjs#L50) recomputes both norms per row and sorts all N rows, for 33 ms. A pre-normalised contiguous `Float32Array` with top-80 selection returns the identical top 80 in 11.6 ms.
- **Cold start.** The query embedding's cold start (89–211 ms) is awaited after the lexical work, not started on entry.

**Change.**

- Drop the `order by`.
- Validate in one pass while building a contiguous normalised matrix.
- Cache the matrix per build and encoder identity.
- Select the top k instead of sorting all rows.
- Start the query embedding on entry, and set the session's thread count.

**Accept.** At 50k files, vector load plus scoring takes under 40 ms warm. The top-80 output is identical to the current implementation on the fixture.

**Files.** `src/index/embed-build.mjs`, `src/index/vectors.mjs`, `src/index/vector-values.mjs`, `src/index/live.mjs`.

**Verify.** `node --test test/index-dense-calibrated.test.mjs test/scale-latency-regression.test.mjs`.

### RV25 — Bound per-query token work to ranked candidates

**Observed.**

- **Token sets.** v5 builds token sets for the ranker and VRisker over every row ([map-v2.mjs](../../../src/index/map-v2.mjs#L532)): 10.8 ms per query on the native path (96 rows) and 246 ms on the non-native path (2,736 rows). Only query-term membership is ever read.
- **Narrower token sets suffice.** Checking only the query terms, instead of building full token sets, brought one query from 12.4 to 7.4 ms with identical results.
- **The verbose query-terms probe.** It costs 14.9 ms of SQL (a 25-term OR matching 1,801 of 2,736 rows, sorted by bm25) plus 23 ms of tokenising, though BMW has already computed the same inputs.

**Change.**

- Compute term membership only for ranked candidates, from BM25F's per-row term counts or a word-boundary scan.
- Derive the verbose probe's inputs from the BMW result.

**Accept.** The non-native path's per-query token cost is under 15 ms on this repository's index. Rankings are identical.

**Files.** `src/index/map-v2.mjs`, `src/index/query-terms.mjs`.

**Verify.** `node --test test/retrieval-v5-determinism.test.mjs test/index-query-terms.test.mjs test/scale-latency-regression.test.mjs`.

**Outcome.** v4 and v5 no longer build a token set for every lexical row. `queryTermMembership` (`src/index/map-v2.mjs`) splits a candidate's rows only when the ranker or the diversifier asks about that candidate. It keeps only query terms, the only thing either reads. The verbose probe now finds query terms in one regex pass over each row instead of splitting the row body.

On this repository's index (six prompts, median of seven runs):

| Per query | Native path, before | Native path, after | Non-native path, before | Non-native path, after |
| --- | --- | --- | --- | --- |
| v4 token cost | 11.6 ms | 2.0 ms | 320.3 ms | 8.5 ms |
| v5 token cost | 12.5 ms | 1.9 ms | 329.0 ms | 8.3 ms |

The probe's median over 72 prompts fell from 38.4 ms to 25.4 ms.

Rankings are byte-identical in path, rank and score on 42 prompts (the six above plus 36 commit subjects), in v3, v4 and v5, on both paths: 252 comparisons. The probe's weights are identical on 72 prompts.

Half of the planned change was not made: the probe still reads its rows through FTS5. It takes the 160 best rows by FTS5 `bm25`, and BMW ranks rows differently. Taking the rows from BMW would change the directory-locality weights, and so the rankings. Its 13 to 15 ms of SQL stays.

### RV26 — Requalify v4 and v5 on a fresh sealed panel

**Source.** S09 is the last qualification, and its sealed panel has been read.

**Change.**

- Draw a new sealed panel once, of the size RV04's power analysis requires.
- Run v3, v4, v5 and their dense variants under the revised contract, with receipts (RV02), the v3 reference gate (RV03), causal attribution (RV01) and reported adoption rates (RV10).
- Record the verdict in a new decision that supersedes dev:ADR-291 for whichever mode it changes.

**Accept.** The evidence report states:
- each gate's power;
- each mode's adoption rate;
- the v3 drift result;
- a verdict per mode that follows from the pre-registered endpoints.

**Files.** `docs/research/evidence/`.

**Verify.** `node scripts/qualify-retrieval.mjs <baseline> <out> quality --suite v5 --arms full-v3,full-v4,full-v5`, then `node --test test/retrieval-ablation.test.mjs`.

**Outcome.** Neither v4 nor v5 qualifies, so v3 stays the default. dev:ADR-317 records the verdict and supersedes dev:ADR-291 ruling 1. `03e2f503` lands [the evidence report](../../research/evidence/review-0006-rv26-requalification.md) with the panel, the gated receipt and the gates.

The panel was mined once from simt-social, before any arm ran on it: 1,416 tasks from 425 commits. Its stratum sizes against what RV04 asks for:

| Stratum | Tasks | Asked for |
| --- | --- | --- |
| `identifier-masked` | 423 | 423 |
| `lexical-heldout` | 425 | 349 |
| `verbose-body` | 283 | 283 |
| `real-composite` | 285 | 1,260 |

simt-social's history yields only 285 composite tasks, so that stratum's superiority gate ran at power 0.27.

The v5 and v4 suites ran once each at `74399089`, with package decisions frozen at `35bca1de`. `full-v4`, `full-v5` and their dense variants each cleared 9 of 11 gates:

- **Non-inferiority:** every stratum passes.
- **Superiority:** `identifier-masked`, `verbose-body` and `real-composite` pass.
- **Net harm:** passes.
- **Failed:** `lexical-heldout` superiority, with gains of +0.004 to +0.007 RR.
- **Failed:** the severe-loss cap, at 16.24% of commits for v4 and 13.18% for v5. On the internal panel the same arms were at 3.40% and 2.76%.

The internal run's `full-v3` moved none of the 780 pinned rankings, and its package decisions matched the reference.

The first v5 run stopped at the determinism check before computing any metric. RV45 fixed the cause, and the one run that counts used an unchanged panel file.

### RV27 — Make the byte-identical query-path SQL and tokenising wins

**Observed.** These were measured on an indexed clone of this repository (1,675 files, real history), with per-statement SQL timing and CPU profiles. Machine load was high, so the ratios matter more than the absolute times.

- **Mean `rankMapV2` time.** v3 about 150 ms, v4 about 410 ms, v5 about 270 ms.
- **Concurrency does not help.** `node:sqlite` is synchronous, so the `Promise.all` over channels overlaps only file I/O, and every channel's SQL runs in sequence on the main thread.
- **Translation's `target_hits` query** reads 20k–67k postings through [`idx_file_terms_term`](../../../src/index/lexical-store.mjs#L19), which indexes `(term, source_id)` without `tf`, so every posting costs a primary-key lookup.
  - An index on `(term, source_id, tf)` took the query from 18–64 ms to 3–8 ms, with byte-identical output on all five tasks.
  - The same query recomputes each candidate's `sum(tf)` document length by scanning 86k–273k rows (4–12 ms), though that length changes only at index time.
- **Database connections.** A v4 call opens 8 connections, at about 0.6 ms each, and issues 117 cold `prepare` calls.
- **Repeated tokenising.** The same 96 hydrated rows are tokenised four to five times per query (entity metadata and body scoring, field proximity, SDM, document token sets), about 32 ms in all.

**Change.** Each of these keeps output byte-identical:

- Replace `idx_file_terms_term` under the same name with a covering `(term, source_id, tf)` index, because `indexed by` hints elsewhere name it. This needs an index schema bump.
- Persist each file's document length at index time.
- Open one read connection and one transaction per query and pass it through the channels. That also stops channels from reading different builds when a reindex lands mid-query.
- Cache each hydrated row's tokens once per query.

**Accept.** Rankings are byte-identical across v3, v4 and v5 on the fixture and the internal panel. The translation SQL is under 10 ms per query on this repository's index, and a v4 query opens one connection.

**Files.** `src/index/lexical-store.mjs`, `src/index/translation.mjs`, `src/index/map-v2.mjs`.

**Verify.** `node --test test/index-translation.test.mjs test/retrieval-v3-freeze.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v5-determinism.test.mjs test/scale-latency-regression.test.mjs`.

**Outcome.** RV27 landed three of the four changes, and no ranking moved. Caching each row's tokens was tried and dropped: 8% of lookups hit, and no time was saved.

- **The covering index and stored lengths carry a layout stamp.** `meta.lexical_terms` is now `2`, so an index built before them is rebuilt at its next reindex. Until then translation still reads it, summing lengths as before.
- **One read connection and transaction serve each `rankMapV2` call.** An instrumented run counted one connection per v4 query; the new test pins that readers inside a scope share one.
- **Rankings are unchanged.** The internal panel, rebuilt cold on the new layout, matched `main` in all 876 rows of `full-v3`, `full-v4`, `full-v4+dense` and `full-v5`.

Median times on this repository, six prompts with five runs each:

| Measure | Before | After |
| --- | --- | --- |
| v3 query | 46.8 ms | 45.8 ms |
| v4 query | 200.8 ms | 172.7 ms |
| v5 query | 112.7 ms | 85.1 ms |
| Translation channel | 36.1 ms | 12.4 ms |
| Translation SQL | 9.4 ms | 1.0 ms |

### RV28 — Score v4 and v5 expansion terms from the BMW sidecar

**Observed.** Pseudo-relevance feedback and concept-map expansion score each expansion term with its own FTS5 query.

- **The cost.** v4 runs about 40 expansion terms per query, and the five test tasks averaged 34 concept terms. Each term is an FTS5 query ([prf.mjs](../../../src/index/prf.mjs#L135)) that ranks every match by `bm25` and returns 200 full-text rows. In total that is 1,826 rows and 58 ms of SQL per query, followed by about 180 ms of splitting every field in JS.
- **The lever.** Turning `selective-expansion` off saves about 173 ms of v4's 410 ms.
- **The prototype.** Scoring the same terms from the BMW sidecar took 159 ms for 170 terms, against 1,248 ms for SQL plus JS.
- **The catch: results are not byte-identical.** 138 of 170 term lists match exactly and 153 of 170 top-10s match. The differences come from FTS5's top-200 pre-cut and how document frequency is counted.

**Change.** Score expansion terms from the BMW postings in v4 and v5 only. v3 shares this code and stays byte-frozen under dev:ADR-291, so leave v3 on its current path, and require its own decision before moving it.

**Accept.**
- v3 rankings are byte-identical.
- v4 and v5 rankings change only where expansion scores change, and the internal panel shows no new failing gate.
- Expansion time per query falls by at least 4×.

**Files.** `src/index/prf.mjs`, `src/index/bm25f.mjs`.

**Verify.** `node --test test/retrieval-v3-freeze.test.mjs test/retrieval-v4-regressions.test.mjs test/retrieval-v5-separation.test.mjs`.

**Outcome.** PRF and concept-map expansion now score each term from the BMW postings in v4 and v5, exactly over all of a term's postings. v3 keeps the FTS5 batch under dev:ADR-291. A missing or stale sidecar falls back to FTS5 for the whole query, so one query never mixes the two scorers.

Expansion time on this repository's index, six prompts, median of seven runs:

| Mode | Before | After |
| --- | --- | --- |
| v4 | 143.5 ms | 6.3 ms (23×) |
| v5 | 45.2 ms | 2.4 ms (19×) |

On the same index, 42 prompts compared against `main`:

- **v3:** all 42 byte-identical.
- **v4:** 5 reordered. Top-10 overlap is 0.998, and one top-1 moved to rank 2.
- **v5:** 2 reordered.

Two semantic differences from FTS5 remain, and both favour BMW. FTS5 rescored only its own top 200 rows by `bm25`. It also counted document frequency by row, with `meta.fts_field_stats` for N and the average length. The sidecar scores every posting with its own per-term statistics.

A cold rebuild of the internal panel, compared with `main` after RV13:

| Arm | Gates | Severe losses | Real tasks moved |
| --- | --- | --- | --- |
| full-v3 | arm byte-identical | — | — |
| full-v4 | 16/19, unchanged | 15 | 13: 7 up, 6 down, net −0.10 |
| full-v5 | 19/19, unchanged | 14 | 20: 9 up, 11 down, net +0.20 |

No severe loss was added or removed. v5's severe gains rose from 49 to 50.

### RV29 — Cache build-derived walk structures by build identity

**Source.** Every query rebuilds structures that depend only on the build ([commit-walk.mjs](../../../src/index/commit-walk.mjs#L322)):

- it decodes `commit-graph.csr` and rebuilds its maps;
- it recomputes the degree arrays, with a sort and a `pow` per file and per commit;
- it sorts every reached file before taking the top.

This costs about 6 ms on this repository and grows with commits, files and edges. The v5 `hyper.csr` and `latent.svd` readers follow the same pattern.

**Change.** Cache the decoded structures and derived arrays in-process, keyed by path, mtime and size, as `openBmwReader` already does. Persist the derived arrays at index time for one-shot CLI runs. Select the top k instead of sorting every reached file.

**Accept.** A second query against the same build performs no CSR decode. Rankings are byte-identical.

**Files.** `src/index/commit-walk.mjs`, `src/index/hyper-walk.mjs`, `src/index/code-lsa.mjs`.

**Verify.** `node --test test/index-hyper-walk.test.mjs test/index-code-lsa.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v5-determinism.test.mjs`.

**Outcome.** `commit-graph.csr`, `hyper.csr` and `latent.svd` are each decoded once per file identity and reused in-process. One bounded cache helper (`src/index/stat-cache.mjs`) serves all three readers.

- **Key.** The path, mtime, size, inode and ctime. The writers rename a temp file into place, so a rewrite of equal size inside one mtime tick still changes the inode. The build check after the read is unchanged, so the cache cannot bypass it.
- **Bound.** Four files per reader, oldest evicted first.
- **Derived arrays.** The commit walk's degree damping and commit-size step are derived once per decoded graph, in a `WeakMap` keyed on the graph.
- **Top k.** Both walks select the top k with a stable binary insertion, instead of sorting every reached file.
- **Not persisted at index time.** `hyper.csr` already stores its degree powers. Storing the commit walk's arrays would change its format for about a millisecond per one-shot CLI run.

The cached LSA object now keeps `queryCodeLsa`'s morph index across queries, so a served query's path depends on what ran before it in the process. That is safe only while the morph index and the full vocabulary scan agree. They agreed on 6,000 calls over an 8,344-term vocabulary, and `test/index-walk-cache.test.mjs` now holds the equivalence.

Measured on this repository's index:

| Measure | Before | After |
| --- | --- | --- |
| Read and decode on a second query, per sidecar | 0.3–1.6 ms | 0.05–0.27 ms |
| Commit-walk search on a second query | 2.1–3.3 ms | mostly 1.5–2.0 ms |

`rankMapV2` rankings over 42 prompts, on the same index, came out byte-identical in v3, v4 and v5. The gain grows with the number of commits and files. On this small index it is about a millisecond per reader.

### RV30 — Let the ranker learn when to trust commit-walk evidence

**Observed.** Commit-walk is where v4's real-panel risk and gain meet.

- **It is behind most losses.** Switching it off alone restores 11 of 20 severe losses (RV01).
- **It is behind most gains.** Guarding it by rule removed 17 severe gains and added 5 losses (RV16). S09's no-commit-walk row passes 15/31 gates.
- **No fixed rule separates the two kinds of query.** The decision depends on the repository's history, which is what the per-repository ranker exists to learn.
- **The ranker cannot learn it today.** Its history-balance feature is distorted by unreachable positives (RV08), its guard judges an order that is never served (RV09), and v4 adopts it on 1 base in 287 (RV10).

**Change.** Give the GAM features that describe commit-walk's evidence for each candidate. Two examples:

- how concentrated the walk's mass is across distinct commits;
- whether the walk agrees with the lexical top 5 and with `commit_ir`.

Fit them on reachable candidates through the serving path (RV08, RV12), and let the guarded adoption (RV10) decide per repository whether to damp or keep commit-walk.

**Accept.**
- On the internal panel, v4 with an adopted ranker has fewer severe losses than without one, and no fewer severe gains.
- The adoption rate and the per-base effect are reported (RV02).

**Files.** `src/index/ranker.mjs`, `src/index/training-channels.mjs`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-training.test.mjs test/retrieval-v4-regressions.test.mjs`.

**Outcome.** Closed without a change: the measured slice failed its acceptance and weakened the adoption guard.

**The baseline on `main`** (`9ca2c314`, after RV14 and RV29) measured the ranker on and off on the internal panel, on real tasks only. It removed most of RV30's premise.

- **Adopted rankers barely act.** On v4 bases with an adopted ranker (71 tasks), the ranker moves 3 tasks, and severe losses are 0 with or without it. In v5 it moves 5 of 70.
- **The losses are elsewhere.** All 18 of v4's real severe losses sit on bases where the guard refused the ranker as `no-significant-gain`.
- **Commit-walk no longer leads them.** It displaced gold in 4 of the 18. The others came from `bm25f` (5), `translation` (2), `resolver` (2), single cases in other channels, and 2 composites with no displacing channel recorded. RV01's 11 of 20 predates RV15, RV16 and RV17.

**The measured change** added two GAM features:

- `walkConcentration`: the strongest commit's share of a file's walk mass.
- `walkAgreement`: walk evidence alone, or with a lexical top-5 hit, `commit_ir`, or both.

Both had a zero-pinned neutral bin. Against the baseline:

| Measure | `main` | With the features |
| --- | --- | --- |
| Bases adopting the ranker, v4 / v5 | 29 / 78 | 16 / 70 |
| v4 severe-loss units | 15 | 16: 2 new, none fixed |
| v4 on adopted bases, severe losses on / off | 0 / 0 | 1 / 1 |
| v5 real tasks moved | — | 15: 6 up, 9 down, net −0.72 |
| Gates | v4 16/19, v5 19/19 | unchanged |

**It also loosened the guard.** On `makeHeadroomNoise` the gold file is random, so no reordering can gain, and the guard should adopt at most 2.5% of series. Over 1,500 fresh seeds per mode, `main` adopted a noise ranker in 37 (2.47%). With the features it adopted 50 (3.33%, z = 2.07 above the nominal level).

The likely cause: `selectArm` splits the level evenly over five strongly correlated η arms. That split is conservative, and the slack covers a percentile bootstrap bound that under-covers at the 0.5% tail. A feature that adds reordering capacity spends that slack.

The measured slice relaxed the RV10 noise test's bar to fit. That bar is what catches this, so it stays. Any later feature that adds ranker capacity should be measured against the same 1,500-seed rate before it lands.

### RV31 — Finish train and serve parity for the learned channels

**Observed.** RV12 added a parity test that scores one commit through training and through serving and compares every list. It made v5 run serving's feedback path, derived `directLexMatch` as serving does, numbered tier-2 entities from 1, attached the serving lists to v4 examples, and pooled v4's history families as serving does after RV15. These items from RV12 are still open:

- **The embedding channel is never trained.** Training examples carry no embedding channel, so serving still uses bucket 1 of `fallbackDenseCurve`.
- **Concept-map expansion is absent from training.** The concept table is built from the whole history, so using it as it stands would leak the target commit.
- **`history_terms` is stripped in training.** Making it causal needs a per-commit history-terms build.
- **CORD and conformal fit on different inputs.** The differences are the blended rank against `baseScore`, conformal's `tier1Anchor` and bm25f set to 0, a pool of 120 against 200, and served probabilities that are never validated.
- **The guards judge other lists than serving.** The calibration guard compares unpooled baselines. The v5 guard's `listsFromExample` ignores `ex.lists`.
- **The parity test is looser than equality.** It compares `commit_ir` by order only, `translation` and `commit_walk` scores within 3%, and `baseScore` within 0.002, because persisted statistics differ from training's.

**Change.** Close each item above, or record why it cannot close without leaking the target commit. Tighten each parity tolerance to equality, or name the statistic that keeps it apart.

**Accept.** The parity test compares every channel the served fusion reads, embedding included. Its tolerances are equality, or each one names the statistic behind it.

**Files.** `src/index/training-channels.mjs`, `src/index/training-context.mjs`, `src/index/calibrate.mjs`, `src/brief/conformal.mjs`.

**Verify.** `node --test test/index-training-parity.test.mjs test/index-calibrate.test.mjs test/brief-conformal.test.mjs`.

### RV32 — Rule on the classifier kinds that moved v3

**Observed.** RV03 found that v3 moved on the real panel when `src/brief/kind.mjs` gained the research, chore and writing kinds (`39ee3047`, `13bd3f37`). Those kinds feed v3's walk intent, and they alone take internal verbose-body MRR from 0.5981 to 0.6043. Both commits shipped in v0.16.0, so consumers on that release already run the moved v3. dev:ADR-291 describes v3 as byte-frozen, and no record accepts the change.

**Change.** Decide, and record the decision with `simt decide`. One option ratifies the kinds as an accepted v3 change and pins the v3 reference receipt at a run that includes them. The other gives retrieval the classifier from before the kinds, so v3 returns to its frozen rankings. Ratifying keeps v0.16.0's behaviour. Reverting moves v3 a second time for v0.16.0 consumers.

**Accept.** A decision record names the choice and the reference receipt. A qualification run with `--v3-reference` against that receipt reports zero moved tasks.

**Files.** `docs/dev-decisions/`, `src/brief/kind.mjs`.

**Verify.** `node --test test/retrieval-v3-freeze.test.mjs test/qualify-v3-reference.test.mjs`.

**Outcome.** The kinds stay in v3. dev:ADR-305 records that, narrowing dev:ADR-291 ruling 2, and pins [`v3-reference-internal.json.gz`](../../research/evidence/v3-reference-internal.json.gz): the `full-v3` arm of the internal panel, rebuilt at `8429bb82`. A run at `8429bb82` with `--v3-reference` pointed at it compared 780 rankings and moved none. A test ties the file to the digest the record names, so the reference cannot be replaced without a record that supersedes that ruling.

### RV33 — Make the remaining learned inputs causal

**Observed.** RV31 closed the parity tolerances, the guards' lists and v4's CORD and conformal inputs. These items remain open:

- **The embedding channel is never trained.** File vectors would not leak the target commit, but serving embeds each query with an opt-in encoder. A causal build would run that encoder for every training view.
- **Concept-map expansion and `history_terms` are built from the whole history.** Making them causal needs a per-checkpoint build of each table, including the bm25f document-frequency statistics they shift. Training blanks `history_terms` today.
- **Some CORD inputs are still the baseline score.** v5 examples still give CORD that score, because v5 serves through phase fusion. The first out-of-fold fold has no earlier calibration to blend with and also uses it.
- **Conformal's unadopted fallback reads fields serving's rows do not carry.** It reads `tier1Anchor` and bm25f from rows that lack them. Closing it needs `rankMapV2` to attach both without changing v3's output.
- **Translation's `maxDl` matches only while the candidate sets match.** Serving caps its candidates at the top 200 from bm25f and the target hits, and training has no such cap.

**Change.** Close each item, or record why it cannot close without leaking the target commit or moving v3.

**Accept.** The parity test compares every channel the served fusion reads, embedding included, at six-place equality.

**Files.** `src/index/training-channels.mjs`, `src/index/training-context.mjs`, `src/index/calibrate.mjs`, `src/brief/conformal.mjs`.

**Verify.** `node --test test/index-training-parity.test.mjs test/index-calibrate.test.mjs test/brief-conformal.test.mjs`.

**Outcome.** RV33 closed three items:

- **Translation candidates.** Training caps them as serving does: the bm25f top 200, plus the 200 documents with the most target-term tokens.
- **v5 CORD inputs.** A v5 example's CORD rows are rebuilt from its phase-fused lists. The stored baseline score was already v5's served rank. What differed was the pool (120 rows against serving's 200) and the tier-1 flag, which counted tier-2 restarts.
- **Conformal's fallback.** v4 and v5 rows now carry the tier-1 anchor and bm25f score it reads, so the fallback anchors on tier-1 entities rather than on resolver matches. v3 rows are unchanged.

The first out-of-fold fold keeps the pooled QPP rank, because serving ranks that rank when no calibration is adopted. The causal builds of `history_terms`, the concept map and the query embedding moved to RV35.

### RV34 — Build bases incrementally and bound the cache

**Observed.** Since RV06, the cache key follows the content of the index inputs. Any change under `src/`, committed or not, therefore rebuilds all 287 bases, which takes about 45 minutes. Each key also keeps about 24 GB, and nothing removes an old key. Comparing a slice with `main` costs two full builds, and a few comparisons fill the disk.

The [preindex worker](../../../scripts/qualify-index.mjs#L74) still deletes `.simt` before every base, and the three panels still run one after another. RV06's wall-time target and its ten-run check are both unmeasured.

**Change.**

- Build each worker's bases incrementally in chronological order. Cold-build a sampled subset and require byte-identical learned state and rankings.
- Remove cache keys that are not the current one, keeping the last few unless a flag says otherwise.
- Run the panels concurrently when the cores allow it.

**Accept.** A full v3/v4/v5 run on three panels takes under a third of the wall time RV06 measured. The cache holds at most the number of keys configured. Ten consecutive internal runs complete without a fixture build failure.

**Files.** `scripts/qualify-index.mjs`, `scripts/qualify-retrieval.mjs`, `scripts/qualify-cache-key.mjs`.

**Verify.** `node --test test/qualify-cache-key.test.mjs test/retrieval-ablation.test.mjs`.

**Outcome.** RV34 bounded the cache. A run keeps its own key and the most recently used others, two by default; `--cache-keep <n>` changes the number.

Incremental builds were not adopted, because they do not reproduce cold builds. Six bases of this repository were built both ways, eight commits apart. Learned state differed at every incremental base after the first. RV36 takes that up.

Concurrent panels need a driver that launches the three runs with one shared worker budget, since each preindex already starts up to eight workers. Neither the wall-time target nor the ten-run check has been measured yet.

### RV35 — Build history terms, the concept map and query embeddings causally

**Observed.** RV33 left three inputs that training cannot see the way serving does:

- **`history_terms`.** `computeHistoryTerms` scans every commit record. Training blanks the field, so every training view ranks without it.
- **The concept map.** `buildConceptMap` computes PPMI over all commits. Training has no concept-expansion step at all.
- **The embedding channel.** Its file vectors come from the HEAD index. Its query vector needs the opt-in encoder for every training view.

A causal build of `history_terms` also shifts the bm25f document-frequency and length statistics. `buildStaticTrainingContext` holds those once for all checkpoints.

**Change.**

- Add each commit's term counts incrementally as the checkpoint advances, and keep per-checkpoint bm25f statistics.
- Rebuild the concept PPMI per checkpoint at the cost class of translation's checkpoints.
- Encode training queries when an encoder is installed, and otherwise record that the embedding channel is untrained.

**Accept.** The parity test compares `history_terms`, concept expansion and, when an encoder is installed, the embedding channel at six-place equality. A training run's wall time is reported before and after.

**Files.** `src/index/training-context.mjs`, `src/index/training-channels.mjs`, `src/index/doc-expansion.mjs`, `src/index/concept-map.mjs`.

**Verify.** `node --test test/index-training-parity.test.mjs test/index-training.test.mjs`.

**Outcome.** dev:ADR-315 rules the change. Training now ranks each view with the three inputs serving uses, each built from the commits before its checkpoint at translation's checkpoint cadence. `LEARNING_VERSION` rises to 7.

- **`history_terms`.** Recomputed per checkpoint with serving's `computeHistoryTerms`, not counted incrementally as the slice proposed: its usefulness filter reads statistics over the whole slice, so an incremental count would not equal serving. A per-checkpoint overlay gives bm25f that field's postings, lengths and document frequencies.
- **The concept map.** Rebuilt per checkpoint from the stored concept inputs and the slice's commits, without files added after the checkpoint, and expanded as serving expands it in v4 and v5.
- **The embedding channel.** Training queries are encoded with the local encoder when one is installed. Otherwise `training_meta.embedding` records `trained: false` and the reason.

Three parity tests compare all three against a staged serving index at six places. A training run on a 2,299-commit clone took 62.7 s and 62.5 s, against 59.8 s and 59.3 s before (+5%). On pure noise the guard adopted a ranker in 37 of 1,500 runs per mode, as on `main`.

The internal panel compared RV35 with `main` at the same commit, `2b47eeff`:

- **`full-v3`.** All 780 top-20 rankings are identical.
- **v5.** 19/19 gates on both. Severe losses fell from 14 to 13 units (2.97% → 2.76%). 13 real tasks moved, 7 up and 6 down, mostly by one rank; their RR fell by 0.61 in total.
- **v4.** 16/19 gates on both. Severe losses rose from 15 to 16 units (3.18% → 3.40%), on a gate `main` already fails. The new loss is commit `bfaa439d`: `main`'s training adopted calibration on its base, RV35's fails the holdout guard there, and without calibrated fusion commit-walk takes rank 1. The other 6 real tasks that moved gained 0.03 RR in total.
- **Adoption.** v4 calibration fell from 2 bases to 0 and its ranker from 29 to 17. v5 calibration rose from 28 to 33 and its ranker fell from 78 to 72. Where v5 adopts a ranker, it now causes no severe loss; on `main` it caused one.

**v3 drift on `main`.** A first comparison against the older baseline at `9ca2c314` moved `full-v3`, and the cause is on `main`, not in RV35. Between `9ca2c314` and `2b47eeff`, 19 of the 780 top-20 v3 rankings moved, and 4 of them changed RR. On one base, an index built at `2b47eeff` holds 4 more decision records, 46 more governance edges and 11 more concept-map rows than one built at RV35's branch point. The 4 records are the package decisions `main` filed in between (ADR-320, ADR-321, ADR-323 and ADR-324): every index reads the tool's own `docs/decisions/` as its `simt` source, whatever repository it indexes, and v3's concept-map channel reads the rows those records add. Against the reference pinned by dev:ADR-305, `full-v3` moved 7 of 780 rankings at `9ca2c314` and 18 at `2b47eeff`. RV26 has to report this drift: it is either removed, or a record superseding dev:ADR-305 pins a new reference.

### RV36 — Make learned state independent of how the index was built

**Observed.** RV34 built six bases of this repository cold and incrementally, eight commits apart, and compared every `learning_state` row:

- **Every incremental base after the first differed.** At four of the five, all 13 keys differed. At the remaining base, 11 differed and only `file_recency` and `training_meta` matched.
- **Small updates reuse the stored models.** `shouldRefitModels` in `src/index/training.mjs` and `src/index/ranker.mjs` keeps them when fewer than 25 commits are new, so the state after a small update is stale by design.
- **A full refit still diverged.** The base with 32 new commits did refit. Its calibration, conformal and ranker state still differed from the cold build.
- **The FTS tables differ in row counts.** Whether that changes bm25 statistics was not checked.

Qualification measures cold builds, while a user's index is updated incrementally. So the learned state that a panel qualifies is not the state that users serve.

**Change.**

- Find what makes a refit on an incremental index differ from a cold refit (FTS statistics, file recency, training metadata or the commit set), and remove that dependence.
- Record whether serving a stale fit between refits is acceptable, and on what evidence.

**Accept.** A refit on an incremental index produces the same `learning_state` rows as a cold build of the same commit, and a test pins it on a staged history.

**Files.** `src/index/training.mjs`, `src/index/ranker.mjs`, `src/index/store.mjs`.

**Verify.** `node --test test/index-training.test.mjs test/index-ranker.test.mjs`.

**Outcome.** The cause was index maintenance, not training. An incremental update left two doc-expansion fields in the `fts` rows different from a cold build:

- **`anchor_terms`.** A file that held no terms before kept its own identifiers.
- **`history_terms`.** Terms from commits that had left the window were never cleared.

Training reads those rows, so every fitted model differed downstream. With both fixed in `src/index/doc-expansion.mjs`, a refit on an incrementally updated index matches a cold build in every `learning_state` key on this repository's history.

Between refits, serving keeps the last fit until 25 new commits arrive. On this repository, a one-commit reindex that reuses the fit took 2.4 s; a forced refit took 37 to 43 s; a cold build took 48 to 58 s. So incremental preindexing would save little once each base must refit, which keeps RV34's cold builds.

A separate finding: `rev-list --reverse` is not a linear ancestry across merges. A hop to a commit that is not a child of the current head makes `shouldRefitModels` report rewritten history and refit.

### RV37 — Rank dense and sparse runs on the same working tree

**Observed.** A dense panel of `main` moved arms that never read vectors. Compared with a sparse run on the same commit, 74 of 876 v3 rows changed (summed ΔRR −13.6), 91 v4 rows (−15.2) and 68 v5 rows (−11.1). The moved rows were in impact-governance, verbose-body, identifier-masked and lexical-heldout.

- **The cause is the harness, not the index.** The dense and sparse bases hold the same `fts`, `learning_state` and graph files; only `vectors`, the decision-source paths and `meta` differ. Rerunning 24 tasks with and without a dense arm reproduced each full run exactly.
- **The harness edits a tracked file.** `configureQualificationEmbedding` writes the encoder setting into `simt.json` after each base checkout, so `git status` reports it modified. Ranking reads uncommitted edits as a working-set signal. On one base, the dirty manifest alone swapped v3's top two files for the task's prompt; the vectors table changed nothing.

So every dense panel ranked every arm, v3 included, on a tree with an edit no sparse panel sees. Earlier `+dense` ledgers compare against a v3 that a sparse run does not reproduce.

**Change.** Hide the harness's manifest edit from `git status`: skip-worktree when the manifest is tracked, `info/exclude` when it is not. Lift the flag before each forced checkout, which refuses a skip-worktree entry.

**Accept.** A dense run's v3, v4 and v5 arms match a sparse run of the same commit row for row, and a test pins a clean status after configuring and a correct manifest after the next checkout.

**Files.** `scripts/qualify-dense.mjs`, `scripts/qualify-index.mjs`, `scripts/qualify-retrieval.mjs`.

**Verify.** `node --test test/qualify-dense.test.mjs`.

**Outcome.** The encoder setting is now hidden from `git status`. A dense run of `main` on the cached dense bases then matched the sparse run in all 876 rows of `full-v3`, `full-v4` and `full-v5`; before the fix, 74, 91 and 68 rows differed.

Two things are worth knowing about the fix and the runs before it:

- **A preindex worker now clears the flag before each base checkout.** Nine bases built on eight workers, each worker running two checkouts.
- **Earlier dense numbers need remeasuring.** That covers RV12's and every earlier `+dense` figure, and v3 or v4 figures taken from a dense run. RV21's outcome has both dense arms remeasured at `c1b6636c`.

### RV38 — Keep shard workers from pruning the cache

**Observed.** A panel run with `--cache-keep 6` deleted two cache keys it should have kept: the sparse bases of `main` (287 bases, about 24 GB) and 17 freshly built ones. No log line reported it.

- **The parent prunes once, then spawns shard workers.** `parallelShardEvaluation` runs each worker as `qualify-retrieval.mjs` with `--observations-out`, and does not pass `--cache-keep`.
- **Each worker prunes again at the default of 2.** It keeps its own key and the one most recently used, and removes every other key. A worker's stderr is not forwarded, so the removal is silent.

So `--cache-keep` holds only for runs too small to shard, under 64 tasks.

**Change.** A shard worker leaves the cache alone. The parent owns its lifetime and has already pruned it before the workers start.

**Accept.** A sharded run with `--cache-keep n` keeps `n` keys, and a test runs a worker against a cache root that holds other keys and finds them all still there.

**Files.** `scripts/qualify-retrieval.mjs`.

**Verify.** `node --test test/retrieval-ablation.test.mjs`.

**Outcome.** A shard worker no longer prunes the cache; the parent prunes once, before it spawns them. A worker run against a cache root holding three other keys now leaves all three, where the old evaluator removed them.

### RV39 — Diagnose the native-runtime failures under load

**Observed.** Two kinds of test failure appeared only in loaded multi-file runs, and neither run said why:

- **`embed-builtin.test.mjs` exited on SIGABRT** in two `gate --changed` runs, during RV21 and RV27. Once, it died 440 ms in with no subtest reported, where the file alone takes about 2 s. Each rerun passed.
- **`finetune-loop.test.mjs` failed at `finetune import`** in one of three full runs of all 377 test files: exit 2, with an empty message. Exit 2 is a usage-kind failure. On a first import, the only one that can occur is "cannot load the @simt-dev/embed adapter". The step runs with `--json`, so the message went to stdout, and the assertion printed only stderr.

Neither has reproduced on demand:

- 60 runs of `embed-builtin.test.mjs`, twelve at a time;
- 40 runs of it with `index-dense-calibrated.test.mjs`, with 16 busy processes holding every core;
- three full runs, in which no SIGABRT appeared.

Both point at ONNX Runtime under load, but that is a hypothesis. `scripts/run-tests.mjs` already runs the two ONNX test files without `--test-force-exit`, because forcing exit aborts the runtime's thread pool on macOS. `gate --changed` never passes that flag, so it is not the cause there.

**Change.** Make the next failure readable, then fix what it shows:

- **Done here:** `finetune-loop.test.mjs` now prints stdout when a `--json` step fails with an empty stderr.
- **On a recurrence:** read the raw gate log, `.simt/local/gate/gate-*.log`, not the compacted summary. A child test's stderr appears there as `# ` lines before its `not ok`. An abort message from the runtime would name the failure.

**Accept.** The failure's message is captured, its cause is named, and a fix ships with a test or a written reason why none can hold it.

**Files.** `test/finetune-loop.test.mjs`, then whatever the message points to: likely `packages/embed/src/inference.mjs` or `src/index/embed-builtin.mjs`.

**Verify.** `node --test test/finetune-loop.test.mjs test/embed-builtin.test.mjs test/index-dense-calibrated.test.mjs`.

### RV40 — Keep the ranker from reading an absent feature as evidence

**Observed.** Once RV10 let the guards adopt, the v5 ranker on the panel's generated fixture repository passed: ΔMRR +0.064 on its commit history. It also cost four synthetic composite prompts their full coverage (RV10's outcome). On subtask 3 of `composite-010`, "Refactor the handling of the case where memory grows without bound when downloads are slow":

| Candidate | Base score | Residual | Served |
| --- | --- | --- | --- |
| `src/impl/unit05.mjs` | 4.97 | +0.894 | 5.86 |
| `src/backpressure.mjs` (gold) | 5.89 | −0.894 | 5.00 |

Both residuals sit at the bound (`deltaMax`). Two shape functions carry them, each at its ±4 limit:

- **`hyperWalk2Hop`.** The gold file has no two-hop link, and that bin scores −4. The distractor's link scores +1.39.
- **`bm25fVsHistBalance`.** The distractor's bin scores +4; the gold's scores +0.33.

The fixture's history was generated for the v3 strata, so its commits say nothing about these prompts. Still, a bin that reads "no evidence" as strong evidence will mislead on any query whose shape training did not cover, such as a subtask clause. RV08 saw the same saturation, with the `bm25fVsHistBalance` bin for "no lexical and no history evidence" at +4.

**Change.** Find out why an absent feature's bin learns a large weight, and stop it:

- Check whether `hyperWalk2Hop` is computed for training examples the way serving computes it for a subtask query. If it is not, fix the skew.
- Otherwise, give a feature's absent bin a weight with support behind it. Options are shrinking it towards zero by the examples that reach it, or pinning it to zero.
- Bound how much one shape function can contribute, so a single absent feature cannot use the whole residual.

Measure on the composite tasks and the real panel, not on the guard alone.

**Accept.**
- With the ranker adopted on the fixture, `composite-010`, `-015`, `-019` and `-020` keep full coverage at 2048 bytes.
- On a cold rebuild of the internal panel, v5 composite non-inferiority passes again. Real-base ranking is no worse than RV10's (net −0.21 over 17 moved tasks).
- The guard's own adoption does not fall by more than the change explains.

**Files.** `src/index/ranker.mjs`, `src/index/training.mjs`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs test/adoption-guard.test.mjs`, then a cold rebuild of the internal panel with `scripts/qualify-retrieval.mjs`.

**Outcome.** dev:ADR-309 narrows dev:ADR-287 ruling 1: one shape function may contribute at most a quarter of a pool's residual bound, `0.25 · Δ_max`, in fitting and in serving. `LEARNING_VERSION` rises to 3, so every stored ranker refits under the bound.

The cause was in the fit, not in a train and serve skew. Boosting scores candidates through the clamped residual. On the fixture, 99.6% of training candidates were past `Δ_max` by round 20, so a function that separates the training positives runs to the ±4 table limit. "No commit-walk evidence" is such a function there: 0.8% of bin-0 candidates are gold, against 4.4% above it. Training and serving compute the feature the same way. The bound leaves the saturation in place and makes it harmless: at least four functions must agree to spend the whole residual.

The share was chosen on the four composite tasks, after they had been seen. At 0.5 all four still fail. At 0.125 the v5 ranker is no longer adopted on the fixture. On the fixture at 0.25, all 30 composite tasks keep full coverage. The ranker is still adopted there, with v5 ΔMRR 0.055 (was 0.064) and v4 0.207 (was 0.167).

On a cold rebuild of the internal panel:

| | Before RV10 | RV10 | RV40 |
| --- | --- | --- | --- |
| v5 gates | 19/19 | 17/19 | 19/19 |
| v5 severe-loss commits | 13 (2.76%) | 17 (3.61%) | 14 (2.97%) |
| v4 gates | 16/19 | 16/19 | 16/19 |
| v5 ranker adopted, of 288 | 5 | 73 | 78 |
| v4 ranker adopted, of 288 | 0 | 22 | 29 |

The Accept bar on real bases is missed:

- **v5:** against RV10, 12 real tasks move, 6 up and 6 down, for a net −0.35 reciprocal rank. One of them, `masked-7bfda030…`, crosses the severe line against v3 on a 0.083 drop.
- **v4:** 6 real tasks move, for a net −0.17.

Every moved task is a single swap at ranks 2 to 10. Each sits on a base whose adopted ranker has an MRR lower bound between 0.00006 and 0.003. At 258 commits the guard calls a gain that small significant, so a refit reshuffles which panel tasks it touches. The user chose to land RV40 and to stop adopting negligible gains in RV41.

### RV41 — Adopt learned state only for a gain worth serving

**Observed.** RV40's panel rebuild moved 12 real v5 tasks and 6 real v4 tasks, about as many down as up. Every one sits on a base whose adopted ranker has an MRR lower bound between 0.00006 and 0.003. dev:ADR-308 adopts on `lower95(ΔMRR) > 0`. At 258 pooled commits that admits gains far too small to be worth serving, and their effect on any one query is a coin flip. v5 adopts the ranker on 78 of 288 bases and v4 on 29.

**Change.** Require the gain's lower bound to clear a minimum practical effect δ, not zero, for every learned state the shared guard decides. Choose δ by simulation against dev:ADR-308's figures. The aim is to give up little power at ΔMRR 0.04 and to stop adopting gains the panel cannot tell from noise. File a dev decision that narrows dev:ADR-308 ruling 2.

**Accept.**
- At ΔMRR 0.04, power is at least 80% for one arm. Noise adoption stays at or below dev:ADR-308's figures.
- On a cold rebuild of the internal panel, no adopted state has an MRR lower bound below δ. Real tasks moved by learned state are net non-negative against the pre-RV10 run. v5 keeps 19/19 gates.

**Files.** `src/index/adoption-guard.mjs`.

**Verify.** `node --test test/adoption-guard.test.mjs test/adoption-power.test.mjs test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs test/index-calibrate.test.mjs`, then a cold rebuild of the internal panel with `scripts/qualify-retrieval.mjs`.

**Outcome.** Not landed. dev:ADR-308's rule stands: an arm is adopted when its corrected MRR lower bound is above zero.

A draft compared two rules by simulation, at 258 commits:

- **A.** The lower bound must clear δ.
- **B.** The lower bound must clear zero, and the mean gain must reach δ.

| Rule | Power at 0.04, calibration / ranker | Adopted at a true 0.01 | Noise adopted |
| --- | --- | --- | --- |
| dev:ADR-308 | 82% / 100% | 61% / 41% | 1.3% / 0.6% |
| A, δ 0.01 | 82% / 98% | 1.8% / 0.1% | 0% / 0% |
| A, δ 0.02 | 77% / 68% | 0% / 0% | 0% / 0% |
| B, δ 0.01 | 82% / 100% | 45% / 38% | 0.7% / 0.6% |
| B, δ 0.02 | 82% / 100% | 1.5% / 1.4% | 0% / 0% |

Under rule A, δ up to 0.01 costs no power at 0.04, because the severe-loss bound caps power before the lower bound does. Rule B is a coin flip at its own threshold. The draft chose rule A at δ = 0.01, a third of dev:ADR-306's `MINIMUM_EFFECT`. It did not pick δ from panel task outcomes.

The panel's adopted states gain less than that on their own history. On the RV40 rebuild, the adopted v5 rankers had a median ΔMRR of 0.008. Every adopted state's lower bound was below 0.005. A cold rebuild with the draft adopted 2 of the 155 states RV40 had adopted: one ranker in v4 and one in v5.

| | Before RV10 | RV40 | RV41 draft |
| --- | --- | --- | --- |
| v5 gates | 19/19 | 19/19 | 19/19 |
| v5 severe-loss commits | 13 (2.76%) | 14 (2.97%) | 13 (2.76%) |
| v4 gates | 16/19 | 16/19 | 16/19 |
| v4 severe-loss commits | 16 (3.40%) | 15 (3.18%) | 16 (3.40%) |
| Learned states adopted, v4 + v5 | 13 | 155 | 2 |

The real tasks went the other way from the slice's premise:

- **Against before RV10:** 7 real v5 tasks move, 1 up and 6 down, for a net −1.19 reciprocal rank. Each falling task sat on a base where the earlier run adopted family weights or a ranker gaining 0.005 to 0.016.
- **Against RV40:** 17 real v5 tasks move, 6 up and 11 down, for a net −0.62. 7 real v4 tasks move, 4 up and 3 down, for a net −0.84, with 2 new severe losses.

So RV40's reading, that gains this small move panel tasks at random, is not borne out. A small gain measured on a repository's own history did, on balance, help that repository's panel tasks. Seven to seventeen moved tasks cannot separate the rules statistically, so neither result is a ruling either way. The user chose to keep dev:ADR-308's rule. RV26's fresh panel is where the size of adopted gains gets judged again.

### RV42 — Train the v4 ranker on the base scores it is served over

**Observed.** RV14's dependency map found this, and it has since been checked in the code. The GAM ranker is trained on each candidate's stage-1 score: `baseScore: s1Info?.score` in `buildTrainingExamples` (`src/index/training.mjs`). `fitMonotoneGam` ignores the calibration it is passed. In v4, when calibration is adopted, `rankMapV2` replaces the fused ranking with the calibrated one, and `applyGamRanker` then reads its `rank` as the base score. The ranker is therefore served over base scores on another scale than the ones it learned its tables, its margin features and its Δ_max on. v5 is not affected: phase fusion never swaps in the calibrated ranking. On the RV28 panel, v4 adopts calibration on 2 of 288 bases and the ranker on 29, so at most 2 bases serve the mismatch today.

**Change.** Fit and judge the v4 ranker on the base scores it will be served over. Where calibration is adopted, take the training pool's base scores from the calibrated fusion, and run the ranker's adoption guard on that pool. Alternatively, refuse to serve a ranker over a fusion it was not fitted on. Record the choice in a dev decision.

**Accept.**
- For every adopted combination, a test shows the ranker's training base scores and its serving base scores come from the same fusion.
- A cold rebuild of the internal panel shows no new failing gate.

**Files.** `src/index/training.mjs`, `src/index/ranker.mjs`.

**Verify.** `node --test test/index-ranker.test.mjs test/index-training.test.mjs test/index-training-parity.test.mjs test/retrieval-v4-determinism.test.mjs`, then a cold rebuild of the internal panel with `scripts/qualify-retrieval.mjs`.

**Outcome.** dev:ADR-314 takes the slice's second option: in v4, a ranker is not served once calibration is adopted. `servedRankerAdoption` (`src/index/served-refit.mjs`) records the refusal in the stored adoption state.

- **The refusal.** The state gets `adopted: 0` and reason `calibrated-base-unjudged`, and keeps the guard's statistics, with the judged η as `judgedEta`.
- **Agreement.** The receipt, `--explain` and the served order all agree.
- **No refit.** A refused ranker is not refit on all folds.
- **v5 is untouched.** It never swaps the calibrated list in.
- **Version.** `LEARNING_VERSION` is now 6.

Fitting the v4 ranker over the calibrated fusion was rejected: it needs a second training path for a combination no panel base reaches. On the internal panel, v4 adopts calibration on 2 bases and refuses the ranker on both. A cold rebuild is byte-identical to `main` in all three arms, with adoption unchanged.

### RV43 — Freeze the package decisions a qualification run indexes

**Observed.** RV35's panel moved `full-v3`, and a bisect of `main` from the pin commit `8429bb82` found why. Every index reads the tool's own `docs/decisions/` as its `simt` source, whatever repository it indexes: `src/decisions/source.mjs` resolves it from the module's location. Each package decision filed in this repository therefore adds decision records, governance edges and concept-map rows to every panel base, and v3's concept-map channel reads them:

- **One record moved a ranking.** A panel base rebuilt at `399a19a4` matches the pinned top-20 of `heldout-1a5a4365`; rebuilt at `077e36c7`, which filed ADR-318, it moves. The two indexes differ by `simt:ADR-318`, 5 governance edges and 7 concept-map rows.
- **The pin decays with every decision.** Against dev:ADR-305's reference, `full-v3` moved 7 of 780 rankings at `9ca2c314` and 18 at `2b47eeff`, which added 4 package decisions. Nine more have landed since.
- **The cache cannot see it.** `INDEX_INPUTS` in `scripts/qualify-cache-key.mjs` omits `docs/decisions/`, so a cached base can carry a different decision set from the tree under test.

**Change.**

- A qualification run indexes every base with the package decisions frozen at a named commit, `--package-decisions <commit>`. With `--v3-reference`, it defaults to the commit the reference records.
- The frozen set reaches index building through a seam only the harness uses: no environment variable and no consumer flag, and consumers' indexes are unchanged.
- The cache key includes a digest of the package decisions the index reads.
- The receipt records that commit and digest. The v3 reference gate fails, naming the reason, when a run's package decisions differ from the reference's.

**Accept.** Tests show that the same base indexed with the frozen set is identical whatever the evaluator's `docs/decisions/` holds, that the cache key changes with the package decisions, that the receipt records them, and that the gate fails on a mismatch. Shard workers index with the same frozen set.

**Files.** `scripts/qualify-retrieval.mjs`, `scripts/qualify-cache-key.mjs`, `scripts/qualify-index.mjs`, `scripts/qualify-receipt.mjs`, `scripts/qualify-v3-reference.mjs`, `src/decisions/source.mjs`.

**Verify.** `node --test test/qualify-v3-reference.test.mjs test/qualify-cache-key.test.mjs test/qualify-receipt.test.mjs`.

**Outcome.** Landed as `ec42e247`. `--package-decisions <commit>` makes the run index every base with the `docs/decisions/` and `simt.json` of that commit:

- **The seam.** `freezePackageDecisions` in `src/decisions/source.mjs` moves the package source's root, directory and manifest together. Only the harness calls it.
- **One copy.** It is extracted once under `<cache root>/package-decisions/<sha>`. The parent freezes itself before anything indexes. Shard workers get the commit and preindex workers get the extracted root.
- **Records.** The cache key, the receipt and `quality.json` record the decisions' digest, from git blob ids. A live run records the working tree's, so a clean checkout digests as its commit does.
- **The gate.** The v3 reference gate fails, and names both digests, when the run and the reference indexed different decisions.

`src/decisions/select.mjs` stamps its cache from the same path. 83 focused tests pass.

The internal panel ran at `35bca1de` with decisions frozen at `8429bb82`, the commit dev:ADR-305's reference was built at. It compared 780 `full-v3` rankings and moved none. The package decisions explain all of the drift that RV35's outcome reports, and no code change since the pin moved `v3`.

### RV44 — Repin the v3 reference over frozen package decisions

**Observed.** dev:ADR-305's reference was built at `8429bb82` with whatever package decisions that tree held, and no v3 code has moved it since (RV43). Once RV43 freezes the package decisions, a run can only match a reference built over the same set.

**Change.** Rebuild the `full-v3` arm of the internal panel at RV26's evaluator commit, with the package decisions frozen at that commit, and pin it in a record that supersedes dev:ADR-305 ruling 2.

**Accept.** A run with `--v3-reference` pointed at the new file compares 780 rankings and moves none. The test pins the file to the digest the new record names. The record states that v3 for consumers still moves with each release's package decisions.

**Files.** `docs/research/evidence/v3-reference-internal.json.gz`, `test/qualify-v3-reference.test.mjs`, `docs/dev-decisions/`.

**Verify.** `node --test test/qualify-v3-reference.test.mjs`.

**Outcome.** dev:ADR-316 rules the repin. It supersedes dev:ADR-305 ruling 2, and `5ae9ce93` lands it.

- **The new reference.** It is the `full-v3` arm of the internal panel run at `35bca1de` with the package decisions frozen there: 230 records, digest `f67c66c3…`.
- **Against the old pin.** It differs in 36 of 780 rankings: 23 `identifier-masked` and 13 `verbose-body`. Mean RR moves by at most 0.0003. Every difference is the 17 decisions filed since `8429bb82` (RV43).
- **Acceptance.** A run from the landed commit, with `--v3-reference` and no `--package-decisions`, indexed with the reference's decisions, compared 780 rankings, moved none, and passed the gate.

The same panel at `35bca1de` clears 54 of 57 gates. v5 clears all of its own. v4 fails the same three it fails on `main`: lexical-heldout RR superiority, real-composite `minSubtaskCoverage@2048` superiority, and severe-loss units (3.40%).

### RV45 — Make CodeLSA's word bridge independent of query history

**Observed.** RV26's v5 run on simt-social stopped on its determinism check: `+code-lsa` ranked `verbose-ebaac278…` differently when re-run later in the same worker. The decoded CodeLSA model is cached per process, and `queryCodeLsa` matches out-of-vocabulary words by a full scan on the model's first such query and by an n-gram index from the second on. The two disagree. The scan skips a candidate longer than a cutoff derived from the query's length, which assumes a term's distinct n-grams grow with its length. A repetitive term breaks that: `j00000000000000000000000` has four distinct 3-grams and scores 0.571 against `000`, above the 0.45 threshold, yet the scan never scores it. Over 12 simt-social bases and 10,065 out-of-vocabulary checks, the scan disagrees with the index 13 times; without the cutoff it never does, at about 1% more time per scan. CodeLSA is a v5-only lever, so v3 and v4 are untouched; every v5 result measured so far carried the defect.

**Change.** Delete the scan's length cutoff in `matchMorphVocabulary`, so the scan and the index return the same matches and a CodeLSA query no longer depends on the queries before it.

**Accept.** For a vocabulary holding a repetitive long term, the scan and the index return the same matches, and that match is in both. A freshly decoded CodeLSA model returns the same hits on its first and second query for a task with an out-of-vocabulary word that only the repetitive term matches.

**Files.** `src/index/morph.mjs`, `test/index-code-lsa.test.mjs`.

**Verify.** `node --test test/index-code-lsa.test.mjs test/index-walk-cache.test.mjs test/retrieval-lever-diagnostics.test.mjs`.

**Outcome.** `6e4cb4bd` lands it: the scan's length cutoff is gone and nothing else in the scoring changed. Two tests pin it, and both failed before the fix. One checks that the scan and the index agree on a long repetitive term. The other checks that a freshly decoded model returns the same hits on its first and second query, through a bridge that only that term completes. Rechecked on the same 12 simt-social bases, the landed scan agrees with the index on all 10,065 checks. The cache key covers `src`, so RV26's v5 and v4 runs rebuild every base from `74399089`, including the learned state, whose training reads CodeLSA.
