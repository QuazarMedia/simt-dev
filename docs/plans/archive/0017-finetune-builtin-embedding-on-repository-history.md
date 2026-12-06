# Plan 0017 — Fine-tune the builtin embedding on repository history

Status: **closed** — 4 row(s): 4 Complete · 2026-12-06

## Scope

Produce a fine-tuned `simt-embed` variant trained on this repository's own git history,
without adding a runtime dependency, and decide against the ADR-224 recall bar whether it
earns a place beside `simt-embed-v1`. The lever the last qualification left on the table is
**domain fit**: the encoders that were benched (MiniLM v1, mdbr-leaf-ir, jina) all ship
English-web priors, so code identifiers fragment and the ceiling is capped by a tokenizer
that was never shown this corpus. Fine-tuning is the first attempt to raise the ceiling
rather than swap the encoder.

The work is a new `simt finetune` command group that is the **data, orchestration and
validation layer**. Training itself runs in an external Python/PyTorch environment; simt
never imports torch and never computes a gradient. That boundary is what keeps ADR-012
intact.

### Design constraints (settled before slicing)

1. **ADR-012 — zero runtime dependencies.** `package.json` keeps an empty dependency set.
   The trainer is Python that lives under `packages/embed/train/`, a *checkout-channel*
   artefact in the sense of ADR-292 ruling 1: it ships in the source tree, is not in the npm
   tarball or the SEA payload, and is invoked, never imported, by the Node side. Training-time
   code is not a runtime dependency; the boundary is recorded, not assumed (F02).
2. **ADR-292 — the bundled model is a name-registry channel.** A fine-tuned model becomes
   selectable only as a `MODELS` entry under `packages/embed/models/`, reached where
   `@simt-dev/embed` is a devDependency. An absent or unregistered model is reported by name,
   never substituted. The fine-tuned variant is a *new* entry; it does not silently replace
   `simt-embed-v1`.
3. **ADR-224 — the recall bar is a release gate, not a switch.** A fine-tuned model that
   clears the bar is reported as `embedAccepted` with its delta; the shipped default stays
   `off` unless a separate release decision with a record moves it. A passing bar here is a
   finding, not a config flip.
4. **Temporal holdout — the leakage trap is the whole method.** This repository's git history
   is simultaneously the training source and the source of the frozen ADR-224 bench panel.
   Fine-tuning on the history and scoring on the same history measures memorisation. The split
   is therefore temporal: train on commits at or before a declared cutoff `C`, evaluate on
   commits after `C`, and prove — in the export, before any GPU time — that no evaluation pair
   leaks into training. F01 is this proof; it is the reason the first slice lands no trainer.

### The cutoff

`--cutoff` accepts a commit SHA or an ISO date. The default is the commit at which the frozen
bench corpus was frozen if the vault records it, otherwise the median author-date of history.
The concrete value is recorded in the export manifest so every later slice and every reader
can reconstruct the exact split. This is an operational parameter, not an open question; it
is a flag because the honest split depends on where the frozen panel actually ends.

### Out of scope / known reds

- The three pre-existing failures in `test/rules.test.mjs` are identical on clean `main` and
  are not this plan's to fix; that file sits at the `limits.fileLines` ceiling.
- `main` bundles MiniLM v1 only. The v1.1-is-default ruling lived solely on the abandoned
  `embed-leaf-ir-bench` branch and is erased from git history; no record carries it now.
  This plan does not resurrect it. The baseline for every delta here is the bundled
  `simt-embed-v1`.

## Sequence

Export the dataset and prove the split is leak-free (F01). Build the external trainer and the
command that drives it (F02). Land the produced bundle as a selectable model and bench it
against the bar (F03). Write the evidence and record the boundary decision (F04). Each slice
is independently valuable: F01 yields an inspectable, verified dataset; F02 yields a runnable
training path; F03 yields a number; F04 yields the record.

## Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| F01 | Export the fine-tune dataset and prove the temporal split is leak-free | embed | M | — | Complete | 8c8135c40fd87ebfb2e0f44f67f9fa883d1b8b1d · test: node --test test/finetune-export.test.mjs |
| F02 | Drive the external trainer and record the training-code boundary | embed | L | F01 | Complete | e29a5e4bdf6d6acd8bbbc24804593830799de3aa |
| F03 | Land the fine-tuned bundle as a selectable model and bench against ADR-224 | embed | L | F02 | Complete | 932149154ffeccd3fec8f6e14772d0467200e6bd · test: node --test test/local.test.mjs test/embed-tokenizer.test.mjs test/finetune-import.test.mjs test/embed-builtin.test.mjs test/finetune-train.test.mjs |
| F04 | Write the fine-tune evidence and record the channel decision | research | S | F03 | Complete | 0d91480cc8150a4cccdb64b53451615331fc7d38 · test: node bin/simt.mjs check |

### F01 — Export the fine-tune dataset and prove the temporal split is leak-free

A new `simt finetune export` command, Node-only, no training. It walks the repository's git
history, turns each commit into a training pair (query text from the commit message and diff
summary; positives from the files the commit changed; hard negatives from co-changed and
near-miss files), and writes three deterministic artefacts under a gitignored output dir:

- `train.jsonl` — pairs from commits at or before the cutoff, deduplicated.
- `eval.jsonl` — the future holdout: pairs from commits after the cutoff, mined the same way
  the bench panel is mined so the result is comparable to the ADR-224 bar.
- `manifest.json` — the cutoff SHA and date, the counts on each side, the dedupe rule, and a
  **leakage report** that is the slice's real deliverable.

The leakage report must prove, as assertions a test can check:

1. No evaluation source-commit SHA appears in any training pair.
2. No exact `(query, gold)` pair is duplicated across the train/eval boundary.
3. The frozen ADR-224 panel is partitioned into leaked tasks (source commit ≤ cutoff) and
   clean tasks (source commit > cutoff), so F03 knows which frozen tasks it may bench on
   without disclosure and which it must disclose.

The export is canonical and deterministic — sorted, no timestamp in the payload, two runs
byte-identical — in the same discipline as `src/measure/corpus.mjs`. The command reuses the
commit-walking and mining machinery already in the tree (`bench mine`, `src/measure/corpus.mjs`,
the commit-message reasoning in `src/index/training-context.mjs`) rather than duplicating it.

**Acceptance.** `node --test test/finetune-export.test.mjs` passes: the split is leak-free
against the three assertions above, the export is deterministic across two runs, and the
manifest records the cutoff and counts. The command is a row in `src/commands/spec.mjs` and
`test/spec.test.mjs` stays green. No training code, no Python, no new dependency.

### F02 — Drive the external trainer and record the training-code boundary

The Python trainer lands under `packages/embed/train/` (sentence-transformers / PyTorch, a
ranking loss such as MultipleNegativesRankingLoss over the F01 pairs), and a new
`simt finetune train` command orchestrates it: it shells out to a user-provisioned
environment, points the trainer at the F01 dataset, and consumes the produced ONNX export plus
its INT8-quantised bundle. The Node side imports nothing from Python; the orchestration
contract — command shape, artefact paths, exit handling — is testable with a stub trainer.

This slice also records the boundary as a decision: training code is a checkout-channel
artefact under `packages/embed`, invoked and never imported, `package.json` stays empty, and
ADR-012 is not violated because training-time code is not a runtime dependency. If the
existing ADR-292 wording does not already cover it, `simt decide` writes a new record rather
than editing a ruling in place.

**Acceptance.** `simt finetune train` drives the external trainer end-to-end on the F01
dataset and produces a loadable ONNX + INT8 bundle; `node --test test/finetune-train.test.mjs`
passes with a stub trainer asserting the orchestration contract; the diff adds no runtime
dependency; the boundary decision record exists.

### F03 — Land the fine-tuned bundle as a selectable model and bench against ADR-224

The produced bundle is imported into `packages/embed/models/` as a new `MODELS` registry entry
(ADR-292 selection by name; it does not replace `simt-embed-v1`). The quantised bundle is
re-validated, because INT8 quantisation can cost quality and the bundle that trains is not
automatically the bundle that serves. The model is benched with the existing harness
(`scripts/qualify-retrieval.mjs --embed-model <fine-tuned>`, `packages/bench` retrieval
ablation, `evaluateRetrievalGates`) against the ADR-224 bar: first on the F01 future holdout
(clean by construction), then on the frozen panel restricted to the clean (post-cutoff) tasks
F01 identified, with the leaked subset disclosed rather than quietly dropped.

**Acceptance.** The fine-tuned model is selectable by name and `simt local doctor` reports it
without substitution; the bench runs and `evaluateRetrievalGates` reports the recall delta vs
the baseline MiniLM on both the holdout and the clean frozen subset; the quantised bundle is
re-validated; `node --test` on the touched embed/bench tests passes.

### F04 — Write the fine-tune evidence and record the channel decision

Write `docs/research/evidence/0017-finetune-embedding-report.md`: the paired ΔR@10 of the
fine-tuned variant against the bundled `simt-embed-v1` baseline, the exact commands and SHAs,
the leakage disclosure (which frozen tasks were clean, which leaked), the quantisation cost,
and the ADR-224 verdict stated as a release-gate finding, not a default flip. If F02's record
did not fully settle the training-code boundary, this slice closes it with `simt decide`.

**Acceptance.** The evidence doc names exact commands and SHAs and quotes only runs that
actually executed; `npm run lint` and `simt check` pass on the doc; the ADR-224 verdict is
recorded as report-only.
