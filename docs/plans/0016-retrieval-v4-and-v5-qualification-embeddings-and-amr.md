# Plan 0016 — Retrieval v4 and v5 qualification, embeddings and AMR

Status: **queued**

## 1. What the last qualification establishes

Start with a paired replay and the individual queries whose first relevant file fell in rank. Fix v4 and v5 with embeddings **off**. Measure embeddings independently against each repaired mode. Study Abstract Meaning Representation (AMR) only where the query's argument roles, polarity or scope could change the files retrieved.

The last committed two-repository qualification used 876 internal tasks over 287 historical bases and 547 external tasks over 210 bases, with three replays per arm. Plan 0008 had internal severe-drop rates of 5.59% for v4 and 6.62% for v5. Plan 0015 restored perfect synthetic composite coverage at 1,024 and 2,048 bytes and reduced the severe tail substantially. The remaining failures differ by mode. [Plan 0008 results](../research/evidence/0008-benchmark-report.md) · [Plan 0015 results and reproduction commands](../research/evidence/0015-benchmark-report.md)

| Plan 0015 result against frozen v3 | v4 | v5 | Implication for this plan |
| --- | --- | --- | --- |
| Automated gates, internal / external | 24/31 · 14/16 | 27/31 · 12/16 | v5 cleared all seven internal superiority tests; v4 cleared six of seven externally. Remaining non-tail misses: v4 missed internal `lexical-120` MRR (`LB95 = -0.0122`), `lexical-legacy-30` R@10/MRR (`-0.0699 / -0.0158`), and 3 internal superiority gates (`heldout` R@10/MRR, `real-composite` `MSC@2048`); v5 missed internal `lexical-120` R@10/MRR (`-0.0111 / -0.0183`), `lexical-legacy-30` R@10 (`-0.0373`), and 3 external superiority gates (`masked` R@10, `verbose` R@10/MRR). Qualify both independently. |
| Severe drops, internal / external | 18/876 · 13/547 | 20/876 · 18/547 | At the 2% hard cap the respective maxima are 17 and 10 tasks. v4 needs at least 1 and 3 fewer drops, v5 needs 3 and 8. |
| Historical mean top-1 expected calibration error, internal / external | 0.1153 · 0.0714 | 0.1027 · 0.0625 | All four miss 0.040 (which also keeps `conformal-brief` disabled on historical refits via its `top1Ece <= 0.05` guard). Candidate-level error and conformal coverage already pass. |
| Ranker adoption across historical refits, internal / external | 33.3% · 11.8% | 61.9% · 58.8% | Both miss the 75% target. Each refused all 20 synthetic noise trials. On permuted real labels they adopted 1/20 and 4/20 respectively (consistent with uncorrected 1-sided testing across 5 nonzero `η` tiers). |
| Warm 50k map / brief, p50 | 112.64 / 99.74 ms | 120.51 / 101.25 ms | Both cleared the Plan 0015 report's 180 ms summary budget, while v5 `map` was 0.51 ms over the original Plan 0008/0015 target of 120 ms (`brief` target: 190 ms). Dense inference has its own cost to measure. |

The report labels its isolated `+dense-calibrated` result “opt-in embed off”. Its zero delta supplies no estimate of the current builtin model's gain. The following implementation review uses checkout `8b4be200`, which includes subsequent embedding and benchmark fixes.

- The builtin checkout adapter runs INT8 all-MiniLM-L6-v2, mask-mean pools and L2-normalizes 384-dimensional vectors. The adapter already shares model loading, releases the native session and reports unavailable models. Its reference WordPiece fixture covers 259 sampled lines and 16 full-shape inputs, including padding and the 128-token fit/truncate boundary, though it does not yet assert `token_type_ids`. Preserve those tests. [Adapter](../../packages/embed/src/inference.mjs) · [Tokenizer](../../packages/embed/src/tokenizer.mjs) · [Parity fixture test](../../test/embed-tokenizer-parity.test.mjs)
- The index builds each file's embedding string from the path plus the **first legacy FTS section** (`buildFtsBodies` row 0 — pre-tokenized lowercase text with every symbol name repeated twice plus its signature before tokenized section 0, not raw source), caps that string at 4,096 UTF-16 code units, and feeds a 128-position model window (126 content positions). Later symbols and body text can disappear before inference. Cache hits check only `blob`, `model` and `hasVectorSignal(vec)` — omitting `mode` (`builtin` vs `http`), `dims`, tokenizer/model bytes and input-layout version. `buildEmbeddings()` also returns partial rows on mid-batch HTTP failure, which `writeSqlite()` still persists, risking mixed generations. `hasVectorSignal()` passes `NaN`/`Infinity`, `encodeVectorBlob()` writes nonfinite `Float32Array` values through, and `cosineSimilarity()` silently truncates mismatched lengths via `Math.min` and coerces nonfinite values to `0`. [Index writer](../../src/index/store.mjs) · [Persistence](../../src/index/persist.mjs) · [Query and cosine path](../../src/index/vectors.mjs)
- The qualification harness has six concrete gaps for dense and frozen replay: (1) `scripts/qualify-retrieval.mjs` detects embed arms by arm-name substring (`arm.includes('dense-calibrated')`) instead of effective features, and `V4_RETRIEVAL_ARMS`/`V5_RETRIEVAL_ARMS` lack matched `full-v4`/`full-v5` dense-on arms; (2) preindex and fixture setup overwrite `simt.json` instead of merging `local.embed`; (3) the uncached historical-base fallback runs `reindex(lexicalAfter, { fielded: true })` without `embed` and writes `simt.json` afterward; (4) `loadLiveGraph(..., { embed: graphNeedsEmbed })` is shared across dense-on and dense-off arms on the same task, and `rankKey` omits `embed`; (5) the composite runner strips `dense-calibrated`, dropping `+dense-calibrated` to `v3`, where `src/brief/multi.mjs` (`isV4OrHigher(retrieval) && embed`) drops `embed: true` completely; and (6) `loadV4Corpus({ corpusRepo })` re-mines external `HEAD` live rather than reading a pinned manifest, while `scripts/qualify-scale.mjs` configures `{ brief: { retrieval: 'v2' } }` for `--suite v4` in `hookEvaluation`. In addition, `buildTrainingSet()` never produces an `embedding` channel, so `v4` `calibrated-fusion` always scores dense hits with `fallbackDenseCurve`. [Qualification harness](../../scripts/qualify-retrieval.mjs) · [Scale harness](../../scripts/qualify-scale.mjs) · [Arm definitions](../../packages/bench/src/retrieval-ablation.mjs) · [Composite runner](../../src/brief/multi.mjs)

### Focused replay on the reviewed checkout

On Node 26.13.1, a clean clone with `npm ci` passed all 40 tests in `test/embed-tokenizer.test.mjs`, `test/embed-tokenizer-parity.test.mjs`, `test/embed-builtin.test.mjs` and `test/index-dense-calibrated.test.mjs`. The existing working checkout had failed seven of those tests with its adapter devDependency absent. The isolated install distinguished that setup issue from tokenizer or model failures.

The command below evaluated 30 synthetic composite prompts for each arm with zero missing observations. A read-only inspection of the fixture's SQLite index found 512/512 nonzero, 384-dimensional builtin vectors. Both arms scored 1.0000 on minimum subtask coverage at 1,024 and 2,048 bytes and 0.9056 on facet completeness at 2,048 bytes. Because the composite runner strips `dense-calibrated` when selecting the effective retrieval mode (dropping `+dense-calibrated` to `v3`) and `src/brief/multi.mjs` forwards `embed: true` only when `isV4OrHigher(retrieval)`, that replay did not invoke `embedTaskQuery` or score any vectors on `+dense-calibrated`. The report also exposes no per-query contribution count. This replay verifies fixture indexing and packet scores only; dense lift on real queries remains open.

```sh
node scripts/qualify-retrieval.mjs . "$out/composite-smoke" quality --suite v4 --arms full-v3,+dense-calibrated --strata composite
```

## 2. Decision basis

Frozen v3 is the default and rollback control (`ADR-252`, `ADR-268`, `ADR-273`). Evaluate a candidate for default use only after the paired quality, calibration and scale gates pass on both corpora and a new decision records the outcome (`ADR-291`). Preserve zero runtime dependencies and POSIX-only determinism (`ADR-012`), isolated zero-sibling test verification (`ADR-031`), and the established v1–v5 switches on the shared index. Embedding stays explicit, with zero vector reads and zero model calls on the ordinary path. A gain of **10 absolute points of gold-file recall@10** is the existing precondition for considering a dense default (`ADR-224`). Builtin remains a checkout capability; its known INT8 batch sensitivity makes any change in batch shape a separate reindex and recall experiment (`ADR-292`). [Retrieval verdict](../decisions/ADR-291-retrieval-v4-and-v5-post-fix-qualification-verdict-and-default-v3-retention.md) · [Dense release bar](../decisions/ADR-224-the-embedding-recall-bar-is-a-precondition-not-a-switch.md) · [Builtin contract](../decisions/ADR-292-builtin-embedding-is-a-bundled-model-channel.md)

## 3. Sequence

S01 freezes the replay and proves dense arm execution. After S01, three independent tracks can proceed in parallel: the ranking/learning track (`S02 → S03 → S04`, sequential because v4 and v5 share channel and training code), the embedding/tokenizer foundation (`S05 → S06`), and the offline AMR study (`S08`, off the critical path). S07 waits for both `S04` (repaired sparse controls) and `S06` (validated identity and tokenizer) before measuring paired dense arms. S09 consumes `S04` and `S07` to requalify each mode and record separate verdicts.

## 4. Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | Freeze replay inputs and prove dense arm execution | qualification | M | — | Complete | 155ac0417e69e3c3909b10b236aa152afa8e1974 · test: node --test test/retrieval-ablation.test.mjs test/index-dense-calibrated.test.mjs test/retrieval-v3-freeze.test.mjs |
| S02 | Protect high-confidence lexical hits in v4 | ranking | M | S01 | Queued | — |
| S03 | Gate CCAE expansion in v5 | ranking | M | S02 | Queued | — |
| S04 | Qualify historical calibration and ranker adoption | learning | L | S03 | Queued | — |
| S05 | Identify and validate stored and query embeddings | embed | M | S01 | Queued | — |
| S06 | Extend WordPiece parity and bound truncation work | tokenizer | M | S05 | Queued | — |
| S07 | Measure file coverage and inference cost with paired dense arms | embed | L | S04,S06 | Queued | — |
| S08 | Study AMR for role-sensitive retrieval queries | research | M | S01 | Queued | — |
| S09 | Requalify each retrieval mode and record separate verdicts | qualification | L | S04,S07 | Queued | — |

### S01 — Freeze replay inputs and prove dense arm execution

- **Files**: `scripts/qualify-retrieval.mjs`, `scripts/qualify-scale.mjs`, `packages/bench/src/retrieval-ablation.mjs`, `packages/bench/src/multitask-corpus.mjs`, `src/brief/multi.mjs`, `test/retrieval-ablation.test.mjs`.

Pin the task IDs, gold files, base SHAs, evaluator revision, model and tokenizer digests, platform and seeds. Support reading and writing a frozen task manifest for `--corpus-repo` (currently `loadV4Corpus` re-mines external `HEAD` live while internal tasks live in `packages/bench/data/v4-tasks.json`). Preserve the original denominator for each stratum. Separate chronological development folds from a sealed, previously unseen time block or third corpus for final confirmation. The two published corpora are regression panels now that their failures have guided these repairs.

Add matched `full-v4` and `full-v5` arms with dense on/off (`full-v4+dense`, `full-v5+dense`), keeping every other lever identical. Fix all six harness defects identified in Section 1:
- Drive index preparation and `embed` flags from each arm's effective features rather than arm-name substrings.
- Merge `local.embed` into any existing worker manifest instead of clobbering repository config.
- Pass `embed: true` on uncached historical-base fallback and write worker config before `reindex`.
- Isolate `loadLiveGraph` between dense-off (`embed: false`) and dense-on (`embed: true`) arms, and include `embed` plus a harness-level encoder digest (model/tokenizer/config/input-layout; unified with S05's core helper later) in `rankKey` and preindex/replay cache keys.
- Stop stripping `dense-calibrated` in the composite runner and allow `src/brief/multi.mjs` to forward `embed: true` whenever the arm requests dense scoring (including `+dense-calibrated`), rather than dropping it on the `v3` branch.
- Fix `hookEvaluation()` in `scripts/qualify-scale.mjs` so `--suite v4` configures `{ brief: { retrieval: 'v4' } }` instead of `v2`.

Record eligible/indexed/nonzero files, queries attempted/succeeded, dimensions, dense candidates and channel contributions per arm. A real measured tie is a valid result.

**Accept.** A fresh cache and a cache primed with embeddings off produce the same measured result. A missing adapter, a stale cache or a missing required query vector yields an explicit unmeasured reason or fails qualification. A positive-control query demonstrably contributes dense evidence on both ranking and composite paths. The matched off run loads no vectors or model. Run `node --test test/retrieval-ablation.test.mjs test/index-dense-calibrated.test.mjs` with regression cases for both suite registries, warm-cache reuse, composite dense forwarding and query-side failure.

### S02 — Protect high-confidence lexical hits in v4

- **Files**: `src/index/channels.mjs`, `src/index/translation.mjs`, `src/index/commit-ir.mjs`, `src/index/map-v2.mjs`, `src/index/training-channels.mjs`, `test/index-translation.test.mjs`, `test/index-commit-ir.test.mjs`, `test/retrieval-v4-regressions.test.mjs`, `test/retrieval-v3-freeze.test.mjs`.

Translation was the largest displacing channel in 10/18 internal and 9/13 external v4 severe drops despite already having a `top1Margin >= 0.30` weight drop (`0.40 -> 0.15`) in `channels.mjs` and `training-channels.mjs`. Commit IR accounted for another 5 internal and 2 external drops and currently carries no lexical-confidence head guard (`weight: 0.70`, no `maxPhi` cap). A displacing channel is a lead, since the top result also depends on fusion (`fuseQppChannels` when `calibrated-fusion` is unadopted) and reranking. Note the cross-repo tradeoff from Plan 0015: disabling translation lowered internal severe drops to 1.83% but raised external severe drops from 2.38% to 2.74% and cut external `heldout` MRR from `+0.0492` to `+0.0397`.

Trace the baseline winner, its first relevant rank, lexical margin, `directLexMatch`, translation support/self-translation share and each contribution before and after fusion on the 18 internal and 13 external severe cases plus the `lexical-120` / `lexical-legacy-30` misses. Compare unchanged v4, translation disabled, and a bounded translation contribution when an exact path/symbol or strong lexical lead lacks independent historical support. Isolate a `v4`/`v5`-scoped `commit_ir` head guard in a second ablation without mutating byte-frozen `v3`.

**Accept.** A regression fixture recovers a displaced lexical hit and a vocabulary-gap control retains its translated hit. Train (`training-channels.mjs`) and serve (`channels.mjs` / `map-v2.mjs`) apply the same guard, and `v3` stays byte-identical. Select the simplest candidate that reduces the paired severe count on development folds without regressing external severe drops or held-out/masked gains. Report Recall@10 and MRR lower confidence bounds on `lexical-120` and `lexical-legacy-30`, plus internal superiority metrics (`lexical-heldout`, `real-composite`). Run `node --test test/index-translation.test.mjs test/index-commit-ir.test.mjs test/index-training.test.mjs test/retrieval-v4-regressions.test.mjs test/retrieval-v3-freeze.test.mjs`.

### S03 — Gate CCAE expansion in v5

- **Files**: `src/index/ccae.mjs`, `src/index/phase-fusion.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `src/index/training-channels.mjs`, `test/index-ccae.test.mjs`, `test/index-phase-fusion.test.mjs`, `test/retrieval-v5-separation.test.mjs`, `test/retrieval-v5-determinism.test.mjs`, `test/retrieval-v3-freeze.test.mjs`.

Removing CCAE from full-v5 reduced severe drops from 2.28% to 1.94% internally and 3.29% to 2.38% externally, costing 0.0106 internal identifier-masked MRR. The external result still exceeds the 2% cap (13/547 vs 10/547 max), and `stem` (8/20 internal, 8/18 external) plus `commit_ir` (7/20 internal, 5/18 external) dominate the residual severe-drop ledger. `src/index/ccae.mjs` already gates `exactAnchor`, `hasScope`, `directLexMatch` and `top1Margin >= 0.25`, and requires `support >= 2` when `anchors.length >= 2`; the remaining unguarded paths are Case B (`vocab-gap-seed`, which fires without multi-family consensus when `margin < 0.15` or `matchedQueryTermCount < 2`) and additive pooling of `ccae` inside `F_lex` (`LEX_FAMILY_RESIDUAL_WEIGHT = 1.0` in `phase-fusion.mjs`).

Compare full v5, CCAE off, and expansion gated by multi-family anchor agreement, lexical margin and bounded `F_lex` residual pooling. Inspect the `stem` and `commit_ir` contributions on the residual severe cases (including external `verbose-body` and `lexical-heldout` drops) and verify `v4`/`v5` separation and train/serve parity. Keep `hyper-walk`, `code-lsa` and core `phase-fusion` fixed for this comparison because their removal increased severe drops in the full stack.

**Accept.** Replay examples where expansion helps a masked symbol and where it displaces a correct result. Record expansion terms, anchors, anchor mode (`consensus` vs `vocab-gap-seed`), weight, first relevant rank and blocked expansions. Choose a guard only if it improves the tradeoff over CCAE off on development folds; carry the off arm forward if it wins. Report direct `v5–v4` intervals on `heldout`, `masked`, `verbose` and `real-composite` tasks, plus `lexical-120` / `lexical-legacy-30` bounds. Run `node --test test/index-ccae.test.mjs test/index-phase-fusion.test.mjs test/retrieval-v5-separation.test.mjs test/retrieval-v5-determinism.test.mjs test/retrieval-v3-freeze.test.mjs`.

### S04 — Qualify historical calibration and ranker adoption

- **Files**: `src/index/calibrate.mjs`, `src/index/cord-calibrate.mjs`, `src/index/ranker.mjs`, `src/index/ranker-guard.mjs`, `src/index/training.mjs`, `src/brief/conformal.mjs`, `test/index-cord-calib.test.mjs`, `test/index-calibrate.test.mjs`, `test/index-ranker.test.mjs`, `test/index-res-lambda-gam.test.mjs`, `test/index-training.test.mjs`, `test/brief-conformal.test.mjs`.

Audit and fix four verified statistical/causality defects in the current learning pipeline:
- **Future-fold leakage in OOF fitting:** `fitChannelCalibration()` (`src/index/calibrate.mjs`) builds OOF rows using `foldIdx[i] !== f` (training on future folds `f' > f`) and passes `valSet` (`holdoutExamples`) into `fitPavCore(fitSet, valSet, channels)` to tune `shrinkage[ch]` before evaluating `holdoutEce` on that same holdout. `computeHistoricalPrecisionPriors()` (`src/index/ranker.mjs`) likewise uses `excludeOofFold !== f` (future folds). Switch both to strictly earlier commits (`fold < f`, with `shrinkage[ch]` tuned inside the training window).
- **Commit-level view clustering:** `queryViewsForCommit()` (`src/index/training.mjs`) emits `subject` and `body` as separate rows; cluster by commit `sha` during chronological splitting, calibration ECE/OOF fitting and paired bootstrap in `evaluateShrinkageGrid()` and `evaluateCalibrationAdoption()` so commits with bodies are not double-counted or resampled independently.
- **Top-1 regime-shift calibration:** inspect top-1 reliability by time block, score margin and effective sample size, and compare the current `zDiff > 3.0` `shiftGate` (`calibrate.mjs`) against smooth empirical-Bayes shrinkage toward the prior block. Lowering `holdoutTop1Ece <= 0.040` also re-activates `conformal-brief` (`src/brief/conformal.mjs`, which returns `null` when `top1Ece > 0.05`).
- **Multiple-test control on `η` selection:** separate selecting the GAM shrinkage parameter (`SHRINKAGE_ETA` has 5 nonzero tiers) from its adoption test using a nested temporal split or a prespecified multiple-test correction (e.g. Bonferroni/Šidák `α/5`), and replay identical candidates on both seeded noise families (synthetic noise and real-label permutations).

**Accept.** Publish each refit's commit and view denominator, top-1 and candidate ECE, adoption reason, `conformal-brief` active rate and conformal coverage for each repo/mode. Require historical mean top-1 ECE ≤0.040, candidate ECE ≤0.025, `TPCR = 0` and coverage in `[0.88, 0.94]`. Report real adoption against 75%, synthetic noise against 0/20 and real-label permutation results separately. Retain fallback for inadequate evidence. Run `node --test test/index-cord-calib.test.mjs test/index-calibrate.test.mjs test/index-ranker.test.mjs test/index-res-lambda-gam.test.mjs test/index-training.test.mjs test/brief-conformal.test.mjs`.

### S05 — Identify and validate stored and query embeddings

- **Files**: `src/index/persist.mjs`, `src/index/store.mjs`, `src/index/vectors.mjs`, `src/index/embed-builtin.mjs`, `src/index/live.mjs`, `packages/embed/src/index.mjs`, `packages/embed/src/inference.mjs`, `package-lock.json`, `simt.json`, `test/embed-builtin.test.mjs`, `test/index-dense-calibrated.test.mjs`, `test/map.test.mjs`.

Version builtin document and query vectors by a canonical encoder identity digest covering model bytes, tokenizer/configuration, input construction version, dimensions, inference policy (sequence length, pooling, batch policy) and adapter mode (`builtin` vs `http`), so a same-named endpoint cannot silently reuse checkout vectors. Persist the identity beside stored rows (additive schema column or metadata + generation tag) and rebuild legacy rows with unknown identity on the next dense request.

Fix the persistence and scoring boundary defects identified in Section 1:
- Reject unequal dimensions, nonfinite values (`NaN`/`Infinity`) and zero norm in `hasVectorSignal()`, `encodeVectorBlob()`, `cosineSimilarity()` and `rankByCosine()` rather than truncating with `Math.min` or coercing to `0`.
- Stop `buildEmbeddings()` from returning partial rows on mid-batch failure (`src/index/store.mjs`) so an interrupted rebuild never writes mixed generations into `vectors`; keep valid prior cache data coherent until a compatible set commits or rebuild cleanly on retry.
- Reconcile `package-lock.json` with `packages/embed/package.json` (the lockfile still lists `@huggingface/transformers` for `@simt-dev/embed` despite its direct `onnxruntime-node` dependency), and exclude the vendored model tokenizer (`packages/embed/models/simt-embed-v1-int8/tokenizer.json`) and generated tokenizer parity fixture in `simt.json` `limits.fileLines.exclude` so `node bin/simt.mjs check` stays green.

**Accept.** Same blob and identity reuse the vector. A changed tokenizer, input policy, mode or model under the same name invalidates it. Mixed generations, mismatched dimensions, nonfinite values and incompatible query vectors cannot persist or score. Retry after interruption produces a complete compatible set. Exercise `index --embed`, `map --embed`, an installed consumer without the builtin adapter, and the ordinary off path. Run `node --test test/embed-builtin.test.mjs test/index-dense-calibrated.test.mjs test/map.test.mjs` in a clean dependency install and verify `node bin/simt.mjs check` reports no error on the bundled model files.

### S06 — Extend WordPiece parity and bound truncation work

- **Files**: `packages/embed/src/tokenizer.mjs`, `scripts/generate-embed-tokenizer-parity.py`, `test/fixtures/embed-tokenizer-parity.json`, `test/embed-tokenizer.test.mjs`, `test/embed-tokenizer-parity.test.mjs`.

Keep the pinned slow `BertTokenizer` (`transformers==4.44.2`) as the oracle for this vocabulary. In addition to the existing 259 lines and 16 full-shape windows, extend the generator and fixture to record `token_type_ids` and cover multilingual identifiers, combining marks across Unicode categories (`Mn` vs `Mc`/`Me` — `tokenizer.mjs` currently strips all `\p{M}` while `BertTokenizer` strips only `Mn`), astral code points at the `max_input_chars_per_word` (100) cutoff and inside WordPiece slicing (`tokenizer.mjs` currently counts UTF-16 code units via `word.length` and steps `end -= 1`, which can split surrogate pairs), zero-width/format control characters (`Cf`), operator-heavy paths, and added tokens touching identifiers (`single_word: false`).

Check reference discrepancies before changing normalization. Then compare an early-stop implementation that halts once `maxLength - 2` (126) content positions are emitted against the current full-string pass on long inputs. Confirm the regenerated fixture stays green under `node bin/simt.mjs check` (via the `limits.fileLines.exclude` entry added in S05 or compact formatting).

**Accept.** Exact equality of `input_ids`, `attention_mask` and `token_type_ids` for the supported model on old and new fixtures, including an added token at the 126-content-token cutoff. Report unknown-piece rate, fraction truncated, tokens processed and p50/p95 tokenization time on real file inputs and prompts. Keep the early-stop speed change only with identical model inputs and reproducible savings. Regenerate fixtures from a pinned source commit using the reference generator, and run `node --test test/embed-tokenizer.test.mjs test/embed-tokenizer-parity.test.mjs`. [Generator and pinned toolchain](../../scripts/generate-embed-tokenizer-parity.py)

### S07 — Measure file coverage and inference cost with paired dense arms

- **Files**: `src/index/store.mjs`, `src/index/persist.mjs`, `src/index/vectors.mjs`, `packages/embed/src/inference.mjs`, `test/index-dense-calibrated.test.mjs`.

Use the repaired `S04` sparse modes (`full-v4` and `full-v5`) as controls, with `S05` identity validation and `S06` tokenizer parity in place. Compare three file representations while holding fusion weights fixed first (noting that `buildTrainingSet()` currently omits `embedding`, so `v4` `calibrated-fusion` scores dense hits via `fallbackDenseCurve` and `v5` `phase-fusion` uses `weight: 1.5, maxPhi: 1.25` in `F_sem`; keep any weight or curve calibration change in a separate ablation so representation gain is not confounded):
1. Current baseline: path + `buildFtsBodies` row 0 (pre-tokenized lowercase with duplicated symbol names + signatures).
2. Structured 126-piece input: raw/minimally formatted path + exported symbols + signatures, reserving explicit token budget before section body text.
3. Capped set of symbol/section windows with per-file max/top-k aggregation and one result per file (keeping the `vectors` schema rollback-safe if multi-window does not win).

Stratify results by file length, relevant symbol position, identifier masking and boilerplate. Evaluate fixed-128 batches first. In a separate full reindex (`ADR-292` ruling 4), vary only batch size or length bucketing, comparing singleton, mixed-length and incremental rebuilds for cosine drift, nearest-neighbour overlap and rank changes.

**Accept.** For each arm publish paired `Recall@10` (explicitly reporting the delta against `ADR-224`'s `+10`-point precondition), `MRR`, severe drops on both corpora, 2,048-byte `real-composite` coverage, warm `map`/`brief` p50/p95, cold model-load time, files/s, peak RSS, index bytes and single-file update cost. Report dense-only and fused contributions and any fallback. Prefer the cheapest representation with a repeatable held-out gain and acceptable severe tail; if none improves on the baseline, retain it. Throughput alone cannot select a batch shape for INT8. Reuse S05/S06 tests and run `node --test test/index-dense-calibrated.test.mjs test/retrieval-ablation.test.mjs`.

### S08 — Study AMR for role-sensitive retrieval queries

- **Files**: `docs/research/evidence/0016-amr-study.md` (new research report and blind-panel specification; no runtime code or dependencies).

**Study question.** Can a predicate–argument graph distinguish prompts that use the same words but assign different work? Existing decomposition (`src/brief/decompose.mjs`), negative-scope constraints (`src/brief/constraints.mjs`, `src/brief/anchors.mjs` — which already extract explicit exclusions such as `"without changing B"` and `"do not touch X"`) and role projection (`test/brief-intent-projection.test.mjs`) already cover explicit negation and artifact-role cues. AMR is worth an offline experiment on the residual role-sensitive failures where lexical overlap is identical without explicit negation syntax — for example, direction reversal (`"migrate callers from A to B"` vs `"migrate callers from B to A"`, `"replace X with Y"`, `"route A through B"`), implicit exclusion (`"only touch callers, not the target"`), and nested coordinated subtasks. [AMR formalism](https://aclanthology.org/W13-2322/) · [Current decomposition](../../src/brief/decompose.mjs) · [Negative-scope constraints](../../src/brief/constraints.mjs) · [Role and exclusion controls](../../test/brief-intent-projection.test.mjs)

Build a blind panel of natural queries and minimal pairs spanning direction reversal, implicit and explicit negation, coordinated subtasks and exact code identifiers. Include simple lexical queries as controls. Label intended files, excluded files and required facets before scoring. First attach hand-reviewed AMR graphs to estimate the best attainable gain. If that helps, compare a pinned offline parser's graphs with the human graphs and with a cheaper deterministic verb/role extractor. Preserve original identifier spans. Allow graph roles to propose bounded query terms, direction roles or exclusions. Route absent, ambiguous and failed parses through the existing retrieval path.

**Accept.** Predeclare `real-composite MSC@2048` as primary and evaluate exclusion violations, `Recall@10`/`MRR`, severe drops, role/polarity errors, parse coverage, p95 added latency, memory, model size and license. Compare against the strongest cheaper control with paired confidence intervals, holding dense settings fixed. Recommend a separate opt-in prototype only if parsed AMR gives a positive lower 95% bound on primary gain, introduces zero new exclusion violations in the panel, and fits the end-to-end budget. Stop after the oracle if it adds no value. An inconclusive or negative result closes the study. No parser dependency or runtime integration is part of this slice (`ADR-012`).

### S09 — Requalify each retrieval mode and record separate verdicts

- **Files**: `docs/research/evidence/0016-benchmark-report.md` (new), `docs/decisions/ADR-*.md` (via `node bin/simt.mjs decide` if any ruling or default changes), `docs/decisions-index.md` (via `node bin/simt.mjs rules decisions --yes`), `docs/guides/retrieval.md` (consumer-checked if behavior or verdicts change), `src/index/retrieval-mode.mjs` (default change only if every hard promotion gate clears).

Run both suites on the frozen internal and external panels, then once on the sealed confirmation set with all decisions locked. Include `full-v3`, each repaired full mode, direct `v5` versus `v4`, the targeted leave-one-out arms and matched dense pairs (`full-v4+dense`, `full-v5+dense`). Use three replays, paired per-task deltas and BH correction at `q <= 0.05`. Report the full ledger including ties and missing observations. Archive machine-readable manifests, observations, gate outcomes and timings beside `docs/research/evidence/0016-benchmark-report.md`. Preserve Plan 0015's original effect-size and stretch targets as separate reported columns.

**Accept.** Publish separate verdicts for sparse `v4`, sparse `v5` and optional dense (against `ADR-224`'s `+10`-point recall@10 bar). Require complete paired observations, all applicable automated gates (31 internal, 16 external on the frozen panels), lexical non-inferiority lower bound `>= -0.010`, severe `ΔRR <= -0.25` on at most 2% of each corpus (at most 17/876 internal and 10/547 external), zero saturated rank-1 drops, perfect synthetic composite coverage at 1,024 and 2,048 bytes, and the calibration (`top1Ece <= 0.040`, candidate `ECE <= 0.025`, `TPCR = 0`, coverage `[0.88, 0.94]`), adoption (`>= 75%` real, 0/20 synthetic noise, separate real-label permutation ledger) and scale audit. Check `10k`/`50k` figures against both the published Plan 0015 summary budget (`50k` warm p50 `<= 180 ms`) and the original Plan 0008/0015 targets (`10k`/`50k` warm p50 `map <= 50 / 120 ms`, `brief <= 85 / 190 ms`, `50k` `prompt-submit` p95 `<= 240 ms`, `index-full <= 38 s`, single-file `index-incremental <= 1.20 s`). Record any miss beside its denominator and retain `v3` on a miss. Any proposed promotion requires a new ADR via `node bin/simt.mjs decide` and regenerated `docs/decisions-index.md`. S08 has its own study verdict. Before closing, run `npm run lint`, `node bin/simt.mjs check`, and the full `npm test` suite from an isolated temporary copy with zero sibling repositories (`ADR-031`).

Run `node --test test/retrieval-v3-freeze.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v5-determinism.test.mjs test/retrieval-noninferiority.test.mjs`. From the candidate checkout, use the following command forms with a pinned baseline checkout, pinned external checkout/manifest, sealed confirmation manifest and fresh output directories. Repeat quality for both suites on all three panels (internal, external, sealed confirmation) and scale for both suites.

```sh
node scripts/qualify-retrieval.mjs "$baseline" "$out/internal-v4" quality --suite v4
node scripts/qualify-retrieval.mjs "$baseline" "$out/external-v4" quality --suite v4 --corpus-repo "$external"
node scripts/qualify-retrieval.mjs "$baseline" "$out/sealed-v4" quality --suite v4 --corpus-repo "$sealed"
node scripts/qualify-retrieval.mjs "$baseline" "$out/internal-v5" quality --suite v5
node scripts/qualify-retrieval.mjs "$baseline" "$out/external-v5" quality --suite v5 --corpus-repo "$external"
node scripts/qualify-retrieval.mjs "$baseline" "$out/sealed-v5" quality --suite v5 --corpus-repo "$sealed"
node scripts/qualify-retrieval.mjs "$baseline" "$out/scale-v4" scale --suite v4
node scripts/qualify-retrieval.mjs "$baseline" "$out/scale-v5" scale --suite v5
```
