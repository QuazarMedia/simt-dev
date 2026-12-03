# Plan 0016 — Retrieval v4 and v5 qualification, embeddings and AMR

Status: **queued**

## 1. What the last qualification establishes

Start with a paired replay and the individual queries whose first relevant file fell in rank. Fix v4 and v5 with embeddings **off**. Measure embeddings independently against each repaired mode. Study Abstract Meaning Representation (AMR) only where the query's argument roles, polarity or scope could change the files retrieved.

The last committed two-repository qualification used 876 internal tasks over 287 historical bases and 547 external tasks over 210 bases, with three replays per arm. Plan 0008 had internal severe-drop rates of 5.59% for v4 and 6.62% for v5. Plan 0015 restored perfect synthetic composite coverage at 1,024 and 2,048 bytes and reduced the severe tail substantially. The remaining failures differ by mode. [Plan 0008 results](../research/evidence/0008-benchmark-report.md) · [Plan 0015 results and reproduction commands](../research/evidence/0015-benchmark-report.md)

| Plan 0015 result against frozen v3 | v4 | v5 | Implication for this plan |
| --- | --- | --- | --- |
| Automated gates, internal / external | 24/31 · 14/16 | 27/31 · 12/16 | v5 cleared all seven internal superiority tests. v4 cleared six of seven externally. Qualify both independently. |
| Severe drops, internal / external | 18/876 · 13/547 | 20/876 · 18/547 | At the 2% hard cap the respective maxima are 17 and 10 tasks. v4 needs at least 1 and 3 fewer drops, v5 needs 3 and 8. |
| Historical mean top-1 expected calibration error, internal / external | 0.1153 · 0.0714 | 0.1027 · 0.0625 | All four miss 0.040. Candidate-level error and conformal coverage already pass. |
| Ranker adoption across historical refits, internal / external | 33.3% · 11.8% | 61.9% · 58.8% | Both miss the 75% target. Each refused all 20 synthetic noise trials. On permuted real labels they adopted 1/20 and 4/20 respectively. |
| Warm 50k map / brief, p50 | 112.64 / 99.74 ms | 120.51 / 101.25 ms | Both cleared the reported 180 ms budget with the default feature set. Dense inference has its own cost to measure. |

The report labels its isolated `+dense-calibrated` result “opt-in embed off”. Its zero delta supplies no estimate of the current builtin model's gain. The following implementation review uses checkout `8b4be200`, which includes subsequent embedding and benchmark fixes.

- The builtin checkout adapter runs INT8 all-MiniLM-L6-v2, mask-mean pools and L2-normalizes 384-dimensional vectors. The adapter already shares model loading, releases the native session and reports unavailable models. Its reference WordPiece fixture covers 259 sampled lines and 16 full-shape inputs, including padding and the 128-token fit/truncate boundary. Preserve those tests. [Adapter](../../packages/embed/src/inference.mjs) · [Tokenizer](../../packages/embed/src/tokenizer.mjs) · [Parity fixture test](../../test/embed-tokenizer-parity.test.mjs)
- The index takes the path plus the **first FTS section**, caps that string at 4,096 UTF-16 code units, and feeds a 128-position model window that has 126 content positions. Later symbols can disappear before inference. Cache hits check path, blob, model name and vector signal. A tokenizer or input-layout change under the same model name can therefore reuse an old vector. Cosine currently takes the shorter dimension when the two lengths differ. [Index writer](../../src/index/store.mjs) · [Query and cosine path](../../src/index/vectors.mjs)
- The harness now refuses empty and all-zero vector tables. Its historical cache completion marker is keyed by base SHA, and the dense check accepts a table with at least one nonzero row. Neither proves that each eligible query received a compatible vector. The v4 registry offers an isolated dense arm. The registries lack a matched full-stack dense-on arm for each of v4 and v5. [Qualification harness](../../scripts/qualify-retrieval.mjs) · [Arm definitions](../../packages/bench/src/retrieval-ablation.mjs)

### Focused replay on the reviewed checkout

On Node 26.13.1, a clean clone with `npm ci` passed all 40 tests in `test/embed-tokenizer.test.mjs`, `test/embed-tokenizer-parity.test.mjs`, `test/embed-builtin.test.mjs` and `test/index-dense-calibrated.test.mjs`. The existing working checkout had failed seven of those tests with its adapter devDependency absent. The isolated install distinguished that setup issue from tokenizer or model failures.

The command below evaluated 30 synthetic composite prompts for each arm with zero missing observations. A read-only inspection of the fixture's SQLite index found 512/512 nonzero, 384-dimensional builtin vectors. Both arms scored 1.0000 on minimum subtask coverage at 1,024 and 2,048 bytes and 0.9056 on facet completeness at 2,048 bytes. The composite runner strips the dense lever when selecting the effective retrieval mode, so the isolated dense arm takes its v3 branch. The report exposes no per-query contribution count. This replay verifies fixture indexing and packet scores. Dense lift on real queries remains open.

```sh
node scripts/qualify-retrieval.mjs . "$out/composite-smoke" quality --suite v4 --arms full-v3,+dense-calibrated --strata composite
```

## 2. Decision basis

Frozen v3 is the default and rollback control. Evaluate a candidate for default use only after the paired quality, calibration and scale gates pass on both corpora and a new decision records the outcome. Preserve the established v1–v5 switches on the shared index. Embedding stays explicit, with zero vector reads and zero model calls on the ordinary path. A gain of **10 absolute points of gold-file recall@10** is the existing precondition for considering a dense default. Builtin remains a checkout capability. Its known INT8 batch sensitivity makes a change in batch shape a separate reindex and recall experiment. [Retrieval verdict](../decisions/ADR-291-retrieval-v4-and-v5-post-fix-qualification-verdict-and-default-v3-retention.md) · [Dense release bar](../decisions/ADR-224-the-embedding-recall-bar-is-a-precondition-not-a-switch.md) · [Builtin contract](../decisions/ADR-292-builtin-embedding-is-a-bundled-model-channel.md)

## 3. Sequence

S01 freezes the replay and adds evidence that each arm ran. The ranking lane proceeds S02 → S03 → S04 because the two modes share channel and training code. The embedding lane proceeds S05 → S06 → S07. S08 can run independently after S01 and ends in a research verdict. S09 consumes both engineering lanes. AMR is outside its critical path.

## 4. Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | Freeze replay inputs and prove dense arm execution | qualification | M | — | Queued | — |
| S02 | Protect high-confidence lexical hits in v4 | ranking | M | S01 | Queued | — |
| S03 | Gate CCAE expansion in v5 | ranking | M | S02 | Queued | — |
| S04 | Qualify historical calibration and ranker adoption | learning | M | S03 | Queued | — |
| S05 | Identify and validate stored and query embeddings | embed | M | S01 | Queued | — |
| S06 | Extend WordPiece parity and bound truncation work | tokenizer | M | S05 | Queued | — |
| S07 | Measure file coverage and inference cost with paired dense arms | embed | M | S06 | Queued | — |
| S08 | Study AMR for role-sensitive retrieval queries | research | M | S01 | Queued | — |
| S09 | Requalify each retrieval mode and record separate verdicts | qualification | M | S04,S07 | Queued | — |

### S01 — Freeze replay inputs and prove dense arm execution

Pin the task IDs, gold files, base SHAs, evaluator revision, model and tokenizer digests, platform and seeds. Preserve the original denominator for each stratum. Separate chronological development folds from a sealed, previously unseen time block or third corpus for final confirmation. The two published corpora are regression panels now that their failures have guided these repairs.

Add matched full-v4 and full-v5 arms with dense on/off, keeping every other lever identical. Drive index preparation from each arm's effective features. Key preindex and replay caches by corpus, base, feature set and encoder identity. Exercise both ranking and composite brief paths. Record eligible/indexed/nonzero files, queries attempted/succeeded, dimensions, dense candidates and channel contributions. A real measured tie is a valid result.

**Accept.** A fresh cache and a cache primed with embeddings off produce the same measured result. A missing adapter, a stale cache or a missing required query vector yields an explicit unmeasured reason or fails qualification. A positive-control query demonstrably contributes dense evidence. The matched off run loads no vectors or model. Run `node --test test/retrieval-ablation.test.mjs test/index-dense-calibrated.test.mjs` with regression cases for both suite registries, warm-cache reuse and query-side failure.

### S02 — Protect high-confidence lexical hits in v4

Translation was the largest displacing channel in 10/18 internal and 9/13 external v4 severe drops. Commit IR accounted for another 5 internal and 2 external. A displacing channel is a lead, since the top result also depends on fusion and reranking. Trace the baseline winner, its first relevant rank, lexical margin, translation support and each contribution before and after fusion. Compare unchanged v4, translation disabled, and a bounded translation contribution when an exact path/symbol or strong lexical lead lacks independent historical support. Isolate commit IR in a second ablation.

**Accept.** A regression fixture recovers a displaced lexical hit and a vocabulary-gap control retains its translated hit. Train and serve apply the same guard. Select the simplest candidate that reduces the paired severe count on development folds and retains held-out/masked gains. Report Recall@10 and MRR lower confidence bounds on lexical-120 and lexical-legacy-30. Run `node --test test/index-translation.test.mjs test/index-commit-ir.test.mjs test/index-training.test.mjs test/retrieval-v4-regressions.test.mjs`.

### S03 — Gate CCAE expansion in v5

Removing CCAE from full-v5 reduced severe drops from 2.28% to 1.94% internally and 3.29% to 2.38% externally, costing 0.0106 internal identifier-masked MRR. The external result still exceeds the cap. Compare full v5, CCAE off, and expansion gated by anchor agreement and lexical margin. Inspect the stem and commit-IR contributions on the residual severe cases. Keep hyper-walk, code-LSA and phase fusion fixed for this comparison because their removal increased severe drops in the full stack.

**Accept.** Replay examples where expansion helps a masked symbol and where it displaces a correct result. Record expansion terms, anchors, weight, first relevant rank and blocked expansions. Choose a guard only if it improves the tradeoff over CCAE off on development folds. Carry the off arm forward if it wins. Report direct v5–v4 intervals on heldout, masked, verbose and real-composite tasks. Run `node --test test/index-ccae.test.mjs test/retrieval-v5-separation.test.mjs test/retrieval-v5-determinism.test.mjs`.

### S04 — Qualify historical calibration and ranker adoption

Group subject/body views by commit and use only earlier data to fit each refit. Inspect top-1 reliability by time block, score margin and effective sample size. Compare the current calibrator with shrinkage toward the prior block. Separate selecting the GAM shrinkage parameter from its adoption test using a nested temporal split or a prespecified multiple-test correction. Replay identical candidates on both seeded noise families.

**Accept.** Publish each refit's denominator, top-1 and candidate ECE, adoption reason and conformal coverage for each repo/mode. Require historical mean top-1 ECE ≤0.040, candidate ECE ≤0.025, TPCR = 0 and coverage in [0.88, 0.94]. Report real adoption against 75%, synthetic noise against 0/20 and real-label permutation results separately. Retain fallback for inadequate evidence. Run `node --test test/index-cord-calib.test.mjs test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs test/index-training.test.mjs`.

### S05 — Identify and validate stored and query embeddings

Version builtin document and query vectors by model bytes, tokenizer/configuration, input construction, dimensions and inference policy. Include the adapter mode so a same-named endpoint cannot silently reuse checkout vectors. Legacy rows with unknown identity need a rebuild on the next dense request. Reject unequal dimensions, nonfinite values and zero norm at the persistence/scoring boundary. Keep valid cache data coherent through an interrupted rebuild. Reconcile the checkout adapter manifest with the lockfile, which still lists Transformers for the local package despite its direct ONNX dependency.

**Accept.** Same blob and identity reuse the vector. A changed tokenizer, input policy or model under the same name invalidates it. Mixed generations and incompatible query vectors cannot score. Retry after interruption produces a complete compatible set. Exercise `index --embed`, `map --embed`, an installed consumer without the builtin adapter, and the ordinary off path. Run `node --test test/embed-builtin.test.mjs test/index-dense-calibrated.test.mjs test/map.test.mjs` in a clean dependency install.

### S06 — Extend WordPiece parity and bound truncation work

Keep the pinned slow BertTokenizer as the oracle for this vocabulary. In addition to the existing 259 lines and 16 windows, test multilingual identifiers, combining marks of different Unicode categories, astral code points at the WordPiece word-length cutoff, operator-heavy paths, and added tokens touching identifiers. The implementation counts JS string units in WordPiece and tokenizes all content before slicing it. Check reference discrepancies before changing normalization. Compare an early-stop implementation after 126 content positions to the current one on long inputs.

**Accept.** Exact equality of input IDs, masks and type IDs for the supported model on old and new fixtures, including an added token at the cutoff. Report unknown-piece rate, fraction truncated, tokens processed and p50/p95 tokenization time on real file inputs and prompts. Keep the speed change only with identical model inputs and reproducible savings. Run `node --test test/embed-tokenizer.test.mjs test/embed-tokenizer-parity.test.mjs`. Regenerate fixtures from a pinned source commit using the reference generator. [Generator and pinned toolchain](../../scripts/generate-embed-tokenizer-parity.py)

### S07 — Measure file coverage and inference cost with paired dense arms

Use the repaired sparse modes as controls. Compare the current path + first section with a single 126-piece input reserving space for path, exported symbols and signature. Then test a capped set of symbol/section windows with per-file aggregation and one result per file. Stratify by file length, relevant symbol position, identifier masking and boilerplate. Evaluate fixed-128 batches first. In a separate full reindex, vary only batch size or length bucketing. Compare singleton, mixed-length and incremental rebuilds for cosine drift, nearest-neighbour overlap and rank changes.

**Accept.** For each arm publish paired recall@10/MRR and severe drops on both corpora, 2,048-byte real-composite coverage, warm map/brief p50/p95, cold model-load time, files/s, peak RSS, index bytes and single-file update cost. Report dense-only and fused contributions and any fallback. Prefer the cheapest representation with a repeatable held-out gain and acceptable severe tail. If none improves on the first section, retain it. Throughput alone cannot select a shape for INT8. Reuse S05/S06 tests and `node --test test/index-dense-calibrated.test.mjs test/retrieval-ablation.test.mjs`.

### S08 — Study AMR for role-sensitive retrieval queries

**Study question.** Can a predicate–argument graph distinguish prompts that use the same words but assign different work? For example, “migrate callers from A to B without changing B” gives A and B different roles and excludes edits to B. Existing decomposition, negative-scope constraints and role projection already cover part of this case. AMR is worth an offline experiment on the residual errors. [AMR formalism](https://aclanthology.org/W13-2322/) · [Current decomposition](../../src/brief/decompose.mjs) · [Role and exclusion controls](../../test/brief-intent-projection.test.mjs)

Build a blind panel of natural queries and minimal pairs spanning direction reversal, negation, coordinated subtasks and exact code identifiers. Include simple lexical queries as controls. Label intended files, excluded files and required facets before scoring. First attach hand-reviewed graphs to estimate the best attainable gain. If that helps, compare a pinned offline parser's graphs with the human graphs and with a cheaper deterministic verb/role extractor. Preserve original identifier spans. Allow graph roles to propose bounded query terms or facets. Route absent, ambiguous and failed parses through the existing retrieval path.

**Accept.** Predeclare real-composite MSC@2048 as primary and evaluate exclusion violations, Recall@10/MRR, severe drops, role/polarity errors, parse coverage, p95 added latency, memory, model size and license. Compare against the strongest cheaper control with paired confidence intervals, holding dense settings fixed. Recommend a separate opt-in prototype only if parsed AMR gives a positive lower 95% bound on primary gain, introduces zero new exclusion violations in the panel, and fits the end-to-end budget. Stop after the oracle if it adds no value. An inconclusive or negative result closes the study. No parser dependency or runtime integration is part of this slice.

### S09 — Requalify each retrieval mode and record separate verdicts

Run both suites on the frozen internal and external panels, then once on the sealed confirmation set with decisions locked. Include full-v3, each repaired full mode, direct v5 versus v4, the targeted leave-one-out arms and matched dense pairs. Use three replays, paired per-task deltas and BH correction at q ≤ 0.05. Report the full ledger including ties and missing observations. Archive machine-readable manifests, observations, gate outcomes and timings with a readable report. Preserve Plan 0015's original effect-size and stretch targets as separate reported columns.

**Accept.** Publish separate verdicts for sparse v4, sparse v5 and optional dense. Require complete paired observations, all applicable automated gates (31 internal, 16 external on the frozen panels), lexical non-inferiority lower bound ≥ −0.010, severe ΔRR ≤ −0.25 on at most 2% of each corpus, zero saturated rank-1 drops, perfect synthetic coverage at both budgets, and the calibration, adoption and scale audit. Check 10k/50k figures against both the published qualification budgets and original targets. Include 50k prompt-submit p95 ≤240 ms, full build ≤38 s and single-file update ≤1.20 s. Record any miss beside its denominator and retain v3 on a miss. Any proposed promotion requires a new ADR. S08 has its own study verdict.

Run `node --test test/retrieval-v3-freeze.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v5-determinism.test.mjs test/retrieval-noninferiority.test.mjs`. From the candidate checkout, use the following command forms with a pinned baseline checkout, pinned external checkout and fresh output directories. Repeat quality for both suites on both corpora and scale for both suites.

```sh
node scripts/qualify-retrieval.mjs "$baseline" "$out/internal-v4" quality --suite v4
node scripts/qualify-retrieval.mjs "$baseline" "$out/external-v4" quality --suite v4 --corpus-repo "$external"
node scripts/qualify-retrieval.mjs "$baseline" "$out/internal-v5" quality --suite v5
node scripts/qualify-retrieval.mjs "$baseline" "$out/external-v5" quality --suite v5 --corpus-repo "$external"
node scripts/qualify-retrieval.mjs "$baseline" "$out/scale-v4" scale --suite v4
node scripts/qualify-retrieval.mjs "$baseline" "$out/scale-v5" scale --suite v5
```
