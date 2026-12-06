# Plan 0017 — fine-tune builtin embedding on repository history: evidence report

Plan 0017 mined this repository's own commit history into a temporal-holdout fine-tune
dataset, drove an external trainer over it, landed the result as a selectable builtin
model, and benched it against the ADR-224 recall bar. This report is F04's deliverable:
the exact commands, the exact numbers, and the verdict the numbers support. Every figure
below is quoted from a receipt that was produced by a run that actually executed on this
tree; nothing is reconstructed, and nothing that was not run is claimed.

**Verdict:** the fine-tuned model is **not accepted** against the ADR-224 bar. The dense
arm's recall@10 uplift over the lexical baseline is **+0.028818** (fine-tuned) and
**+0.022946** (bundled v1); the bar is `EMBED_RECALL_GAIN_BAR = 0.1` (`+10-point`,
`src/index/map.mjs:32`). Neither dense arm clears it, so `embedAccepted` is false and
**embeddings stay off by default** (`--embed` remains the only switch — ADR-131 ruling 2,
ADR-224 rulings 1 and 3). The verdict is **report-only**: the measurement is recorded, the
training-code boundary is recorded (ADR-296), and the default is not flipped. Fine-tuning
does beat the bundled encoder, but by **+0.005871** paired ΔR@10 — real and statistically
detectable, far too small to change the verdict.

## Provenance

| Slice | What it landed | Commit | Merge |
| --- | --- | --- | --- |
| F01 | `simt finetune export` — leak-free temporal split | `8c8135c4` | `862ef6fa` |
| F02 | `simt finetune train` + ADR-296 training-code boundary | `e29a5e4b` | `2570e9b2` |
| F03 | `simt finetune import` — bundle as a selectable model | `93214915` | `eaf2cbde` |
| F04 | this report + the 0017 out-of-scope note fix | (this slice) | — |

Bench baseline and evaluator: `2570e9b29a418c44af3ab779ff73b1df1b7dea8a` (both receipt
fields carry this SHA). Corpus repo for the bench: the F03 worktree
(`.simt/local/worktrees/f03`), HEAD `2570e9b2` plus the F03 working tree, since removed.
Plan 0018 (repo-agnostic fine-tuning via the published embed package) was queued at
`41561b0c` and amended with FT08/FT09 at `7137f707`.

## Dataset export (F01)

`simt finetune export --cutoff 2026-11-30` mined commit-to-file pairs from this
repository's history. The receipt (`.simt/local/finetune-bench/finetune/manifest.json`):

| Field | Value |
| --- | --- |
| Cutoff | date `2026-11-30` (flag source), timestamp `1795996800` |
| Commits / deduped pairs | 400 / 400 (dedupe removed 0; rule: query + positives, earliest representative kept) |
| Train / eval split | 262 / 138 |
| Corpus files | 328 |
| Leak-free | **true** — `duplicatePairsAcrossSplit: []`, `evalSourceShasInTrain: []` |

The temporal split is leak-free by construction: no evaluation pair's source commit
appears in the training set, and no pair is duplicated across the split. The 138 eval
tasks are the future holdout — every one of their solution commits is post-cutoff
(verified against `git log`: 138 post-cutoff, 0 pre-cutoff; author dates run
2026-11-30T15:12 → 2026-12-06T00:50).

## Training (F02)

`simt finetune train` drove the external trainer (`packages/embed/train/train.py`) over
the F01 dataset. The trainer is a checkout-channel artefact, spawned as a child process,
never imported — the boundary ADR-296 records (accepted 2026-12-06). The receipt
(`.simt/local/finetune-model/train-result.json`):

| Field | Value |
| --- | --- |
| Base model | `sentence-transformers/all-MiniLM-L6-v2` |
| Epochs / batch size | 3 / 16 |
| Train / eval pairs | 262 / 138 |

Produced artefacts (sha256, bytes):

| Artefact | Bytes | sha256 |
| --- | --- | --- |
| `config.json` | 2,093 | `7f8c9b3ab0d2db2353d7a09b78bd0f29bd7dcc4fe19042a8568b4cf67795c2ed` |
| `tokenizer.json` | 711,649 | `851ca67100d372ca3ae031a6abd168f53489eebfd7d89523f35c5c9b4d372c3c` |
| `tokenizer_config.json` | 1,464 | `c128cee663cc23ce44cf253471d2a538d1623c7c3ead5e465b13519a017ca1f0` |
| `onnx/model.onnx` (fp32) | 90,976,394 | `e5a7c49fd203ae66d1231eccbde80daca55933f8d0cda1cb1967343d310010df` |
| `onnx/model_int8.onnx` | 23,026,209 | `3fb1d474c08bff62f3c71ba0d9ee705a15bedca474db710cf900a9c1b7fcc1e6` |

## Landing (F03)

`simt finetune import --name simt-embed-ft-v1-int8` landed the INT8 bundle as a
selectable builtin model. It verifies the declared artefacts
(`verifyDeclaredArtifacts`) and validates the bundle through the runtime itself
(`validateThroughRuntime` — the tokenizer and the INT8 session load from the runtime, not
a parallel copy). `simt local doctor` reports the model without substitution. The bundle
is a checkout artefact under `.simt/local/finetune-model/`, not a committed file: the
23 MB INT8 model is a generated artefact the plan keeps out of git.

## Bench receipts

Two `qualify-retrieval` runs, one per encoder, on the 138-task future holdout. Both
receipts report `gates.cleared: true`. Command shape (from `scripts/qualify-retrieval.mjs`):

```
SIMT_CACHE_DIR=<root> node scripts/qualify-retrieval.mjs <baseline-checkout> <empty-output-dir> quality \
  --suite v4 --arms full-v4+dense --embed-model <model> \
  --corpus-repo <worktree> --corpus-manifest .simt/local/finetune/manifest-combined.json \
  --task-ids-file .simt/local/finetune/holdout-ids.json --observations-out <file>
```

Receipt metadata (identical across both runs):

| Field | Value |
| --- | --- |
| Baseline / evaluator | `2570e9b29a418c44af3ab779ff73b1df1b7dea8a` |
| Suite | v4 |
| Node / platform / arch | v26.7.0 / darwin / arm64 |
| Seed / samples / tasks | 1366761510 / 1000 / 138 |
| Baseline arm | `full-v3` |
| Non-inferiority margin / BH q | 0.01 / 0.05 |
| Gates cleared | **true** |

The bench manifest (`.simt/local/finetune-bench/finetune/manifest-combined.json`) carries
baseline `b5c9ad154529198185621b6e22b74122b018a5b1` (2026-11-27) and training-cut SHA
`87a11df8212aa8859a29fda773645936087f64a6` (2026-11-19); it combines the 696-task frozen
v4 panel with the 138 `ft-holdout` tasks (stratum `lexical-heldout`, split `heldout`).
`holdout-ids.json` names the 138 `ft-holdout-*` tasks the bench selects.

### Recall@10 by arm (lexical-heldout stratum, 138 tasks)

| Arm | bench-ft | bench-v1 | Δ (ft − v1) |
| --- | --- | --- | --- |
| `full-v3` (baseline) | 0.696640 | 0.696640 | 0.000000 |
| `full-v4` (lexical v4) | 0.726383 | 0.726383 | 0.000000 |
| `full-v4+dense` | 0.725457 | 0.719586 | **+0.005871** |

The determinism guard holds: `full-v3` and `full-v4` are byte-identical across the two
runs (Δ 0.000000) because they do not load an encoder. Only the dense arm moves, and it
moves by exactly the encoder difference — the encoder is the sole variable the two runs
change. The non-dense control in the paired-delta probe confirms this
(`full-v3: maxAbsDelta 0, identicalRankings true`).

## Paired ΔR@10 — fine-tuned vs bundled encoder

The fine-tuned encoder against the bundled `simt-embed-v1`, paired per task on the same
138 holdout tasks, same gold, same harness version (`.simt/local/finetune-bench/paired-delta-v1-ft.json`):

| Statistic | Value |
| --- | --- |
| Mean ΔR@10 (ft − v1) | **+0.005871** |
| 95% CI | [0.000390, 0.012876] |
| Wins / losses / ties | 5 / 1 / 132 |
| Non-inferior (margin 0.01) | true (p = 0.000999) |
| Superior (margin 0.01) | true (p = 0.018981) |
| Mean R@10 | v1 0.719586 → ft 0.725457 |

Fine-tuning beats the bundled encoder: the lower CI bound (0.000390) clears the 0.01
non-inferiority margin, and the superiority test rejects at p = 0.018981. But the effect
is small in absolute terms (+0.59 points) and rests on 5 winning tasks against 1 losing
task and 132 ties. It is a real improvement, not a large one.

## Dense uplift vs the lexical baseline — the ADR-224 acceptance question

The ADR-224 bar asks whether the dense (embedding) arm raises recall@10 over the default
lexical ranking by at least `+10` points. Each dense arm is compared against the baseline
arm `full-v3` on the lexical-heldout stratum:

| Encoder | Dense uplift (R@10) | 95% CI | Verdict | p (superior) |
| --- | --- | --- | --- | --- |
| Fine-tuned (`simt-embed-ft-v1-int8`) | **+0.028818** | [0.009207, 0.051553] | improved, superior | 0.002997 |
| Bundled (`simt-embed-v1`) | **+0.022946** | [0.001916, 0.046416] | improved, superior | 0.014985 |

Both dense arms are statistically superior to the lexical baseline (BH q < 0.05,
`bhSuperiorRejected: true` in both receipts). But the bar is `+10` points, and the
uplifts are **+2.88** and **+2.29** points. Both fall below the bar by a wide margin
(−7.12 pp and −7.71 pp). This is the same finding 0016 S07 reached (+0.0259 best, nothing
cleared): dense retrieval improves recall, but not by the order of magnitude the bar
requires to justify flipping the default.

## Leakage disclosure

The leakage-disclosure probe (`.simt/local/finetune-bench/finetune/leakage-disclosure.json`)
grades every frozen panel task against the fine-tune training pairs, under two definitions:

- **Content:** a panel task is *leaked* when its solution commit (`task.sha`) is the
  source commit of a fine-tune train pair.
- **Date:** a panel task is *post-cutoff* when its solution commit's author date is at or
  after the cutoff timestamp (`1795996800`, 2026-11-30).

| Panel | Total | Leaked | Clean | Post-cutoff |
| --- | --- | --- | --- | --- |
| Fine-tune eval holdout | 138 | — | — | **138** (all future work) |
| Frozen v4 panel | 696 | 482 (161 distinct commits) | 214 | **0** |
| Vault panel | 20 | 20 | 0 | — |

The honest reading, and the reason the recall-delta claim rests on the holdout:

- The **138-task future holdout** is the only unbiased evaluation. Its solution commits are
  all post-cutoff — future work the training set never saw.
- The **frozen v4 panel** is entirely pre-cutoff (`postCutoffTasks: 0`). It cannot serve as
  an unbiased future check: every task predates the cutoff, so "heldout" in the panel's
  name does not mean "future" here. Of its 214 content-clean tasks, 158 still have a
  gold-file overlap with a training positive (`cleanTasksWithGoldFileAlsoInTrainPositives`),
  and `evalOverlapTasks` is 0 — no eval task's solution commit is a train source commit.
  The panel is delivered as the leakage-disclosure artefact, not as a verdict source.
- The **vault panel** (20 tasks) is fully leaked (20/20), 0 clean.

The fine-tune split itself is leak-free (`leakFree: true`): the 262/138 train/eval split
shares no source commit across the boundary.

## Quantisation cost

The INT8 bundle is quantised from the fp32 export (`.simt/local/finetune-bench/finetune/quantisation-drift.json`).
Cosine similarity of L2-normalised mean-pooled embeddings, fp32 session mirroring
`inference.mjs` against the runtime `createEmbedder`, same tokenizer and config
(byte-identical, verified):

| Metric | Value |
| --- | --- |
| fp32 → INT8 size | 90,976,394 B → 23,026,209 B (**3.95× compression**) |
| Inputs scored | 320 (138 queries + 182 gold paths), seqLen 256, hiddenDim 384 |
| Cosine mean | 0.960157 |
| Cosine min / p05 / p50 | 0.918156 / 0.937234 / 0.963035 |
| Below 0.99 | 320 / 320 (every input) |

The receipt scored the INT8 bundle the training produced: `model_int8.onnx`, sha256
`3fb1d474…c1e6`, the same bytes the local store now holds.

The worst five inputs score 0.9182–0.9283 cosine. INT8 costs about 4% mean cosine drift
against fp32 and compresses 3.95×. No input exceeds 0.99 cosine; the drift is uniform
across the panel rather than concentrated. Whether a better-than-INT8 quantisation is
worth keeping for local fine-tuning bundles is the open question plan 0018 FT08 settles
(FP16 primary + INT8 control from one checkpoint) — not decided here.

## ADR-224 verdict — report-only

The bar is a release gate on the default, not a runtime switch and not a gate on
`--embed` (ADR-224 ruling 1). `measureRecall` reports `embedAccepted`, `embedDelta` and
`embeddingsDefault`; `embeddingsDefault` is `off` in both branches. `EMBED_RECALL_GAIN_BAR
= 0.1` (`src/index/map.mjs:32`); `embedAccepted = embedDelta + 1e-9 >= 0.1`
(`src/index/map.mjs:506`).

The measured dense uplifts (+0.028818 ft, +0.022946 v1) are below the bar. Therefore:

- `embedAccepted` is **false** for both encoders.
- `embeddingsDefault` stays **`off`**.
- `--embed` remains the only switch (ADR-131 ruling 2).
- The verdict is **report-only**: this report records the measurement and the boundary; it
  does not flip the default. Consistent with 0016 S07 (+0.0259 best, nothing cleared) and
  with ADR-224 rulings 1, 3 and 4.

No new `simt decide` record is written for F04. ADR-296 (accepted 2026-12-06) fully
settles the training-code boundary in four rulings — the trainer is a checkout-channel
artefact under `packages/embed/train/`, spawned and never imported; the Python environment
is provisioned by the reader (`--python`, `--trainer`); the published tarball carries no
trainer; the orchestration contract belongs to the command. The report cites ADR-296 as in
force; there is no open boundary decision for F04 to close.

## Artefact locations

All artefacts are local and gitignored; none is committed.

| Artefact | Path |
| --- | --- |
| Bench receipts (2) | `.simt/local/finetune-bench/bench-ft/quality.json`, `…/bench-v1/quality.json` |
| Paired delta | `.simt/local/finetune-bench/paired-delta-v1-ft.json` |
| Leakage disclosure | `.simt/local/finetune-bench/finetune/leakage-disclosure.json` |
| Quantisation drift | `.simt/local/finetune-bench/finetune/quantisation-drift.json` |
| Export manifest | `.simt/local/finetune-bench/finetune/manifest.json` |
| Combined bench manifest | `.simt/local/finetune-bench/finetune/manifest-combined.json` |
| Holdout ids | `.simt/local/finetune-bench/finetune/holdout-ids.json` |
| Training receipt | `.simt/local/finetune-model/train-result.json` |
| Raw ONNX exports | `.simt/local/finetune-model/onnx/` |
| Landed INT8 bundle | `.simt/local/finetune-model/simt-embed-ft-v1-int8/` |
| Probe scripts | `.simt/local/finetune-bench/{paired-delta,quantisation-drift,disclosure-probe,probe-leak,build-holdout-manifest}.mjs` |

## What was not run

- **No clean-frozen-subset bench.** No receipt exists for a bench over the v4 panel's
  214 content-clean tasks. The panel is pre-cutoff (`postCutoffTasks: 0`), so it cannot
  serve as an unbiased future check; the recall-delta claim rests on the 138-task holdout,
  and the panel is delivered as the leakage-disclosure artefact. This is a scope fact, not
  a skipped gate.
- **No full suite.** Only the focused gates named per slice ran (F01–F03 each carry their
  focused test evidence in the tracker). The full suite is a named-trigger gate (ADR-003).
- **No FP16 or alternative quantisation.** FT08 of plan 0018 owns that experiment; this
  report records the INT8 cost only.
- **No foreign repository.** FT09 of plan 0018 owns the simt-app end-to-end fine-tune and
  benchmark; this report is simt-dev only.
- **Three pre-existing `test/rules.test.mjs` reds** are disclosed follow-up debt (verified
  on clean main: 44 tests, 41 pass, 3 fail). They are not this plan's to fix and do not
  block this docs-only slice; `slice finish` runs the lint gate, not the full suite.