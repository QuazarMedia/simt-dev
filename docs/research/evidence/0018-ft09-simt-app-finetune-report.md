# Plan 0018 FT09 — fine-tuning simt-app end to end: evidence report

FT09 proves plan 0018's loop on a foreign repository rather than a fixture: simt-app, a
Gradle/Kotlin Android repository with 4,057 commits at the run's HEAD and its own
projected rule surface. The run provisioned a trainer environment inside simt-app's
gitignored local state, exported its history into a leak-free temporal split, trained the
bundle, imported it into simt-app's model store, selected it by name, and evaluated it
against the bundled baseline with FT06's holdout evaluator. Every command below ran on
this tree and every figure is quoted from the receipt or log it produced.

**Verdict:** the loop holds end to end on a foreign repository. The fine-tuned model
raises holdout recall@10 from **0.2910** to **0.3023**, a paired delta of **+0.0113**
(95% CI −0.0071..+0.0289 over 2,000 resamples). That is below ADR-224's `+10`-point bar
and indistinguishable from no change at 95%, so the finding is **report-only**: the
shipped embedding default stays untouched, exactly as FT06 and FT08 settled. The bundle
carries FT08's verdict quant — INT8 — at 23,026,209 bytes.

## Provenance

| Item | Value |
| --- | --- |
| simt-dev HEAD at run | `9fd91da7d5257b068e674b0d3da5a2e97666fc64` |
| Target repository | `../simt-app` |
| Target HEAD | `e4131f13c381436335435c51cd39ecdbb880036e` |
| Target commits | 4,057 |
| Trainer | `packages/embed/train/train.py`, resolved through `@simt-dev/embed` (ADR-297) |
| Pins | `packages/embed/train/requirements.txt` |
| This report | `docs/research/evidence/0018-ft09-simt-app-finetune-report.md` |

The target's `simt.json` carries no `local` or `models` block at HEAD, and its
`.gitignore` covers `.simt/` and `.simt/local/`, so every artefact this run produced
stayed inside its gitignored local state.

## 1. Trainer environment

```
node bin/simt.mjs finetune env --root ../simt-app \
  --python /opt/homebrew/bin/python3.14 --yes
```

| Field | Value |
| --- | --- |
| Interpreter | Python 3.14.7 (`/opt/homebrew/bin/python3.14`) |
| Environment | `../simt-app/.simt/local/finetune-env` (1.2 GB) |
| torch | 2.15.0 |
| sentence-transformers | 3.4.1 |
| transformers | 4.57.6 |
| onnx / onnxruntime | 1.23.2 / 1.32.0 |

The pins resolved as written (`sentence-transformers>=3.0,<4`, `onnx>=1.14`,
`onnxruntime>=1.16`) on Python 3.14; no substitute pin was needed. The environment was
left in place: it is gitignored and reusable for the next fine-tune in that repository.

## 2. Dataset export

```
node bin/simt.mjs finetune export --root ../simt-app --yes
```

| Field | Value |
| --- | --- |
| Cutoff | `1794687690` (kind `median`, source `median`) = 2026-11-14T20:21:30Z |
| Commits mined | 400 (the command's default window, newest first) |
| Pairs before / after dedupe | 400 / 399 (1 removed; rule: query + positives, earliest kept) |
| Train / eval split | 201 / 198 |
| Corpus files | 528 |
| Leak-free | **true** — `evalSourceShasInTrain: []`, `duplicatePairsAcrossSplit: []` |
| Frozen panel | **unavailable** — simt-app has no `.simt/bench/tasks/` panel |

No `--cutoff` was passed and simt-app has no frozen corpus to take a freeze point from,
so the command used its documented median fallback: it split the mined window at its
median author date. The 198 eval pairs are therefore the newer half of that 400-commit
window, not a hand-picked future date. The leakage report still proves the property that
matters for the split: no eval pair's source commit appears in training, and no pair
crosses the boundary.

## 3. Training

```
node bin/simt.mjs finetune train --root ../simt-app \
  --python "$(cd ../simt-app && pwd)/.simt/local/finetune-env/bin/python" --yes
```

| Field | Value |
| --- | --- |
| Base model | `sentence-transformers/all-MiniLM-L6-v2` |
| Epochs / batch size | 3 / 16 (trainer defaults) |
| Train / eval pairs | 201 / 198 |
| Bundle | `../simt-app/.simt/local/finetune-model` |

Declared artefacts, verified byte-for-byte by `simt finetune train` after the spawn:

| Artefact | Bytes | sha256 |
| --- | --- | --- |
| `config.json` | 2,093 | `7f8c9b3ab0d2db2353d7a09b78bd0f29bd7dcc4fe19042a8568b4cf67795c2ed` |
| `tokenizer.json` | 711,649 | `851ca67100d372ca3ae031a6abd168f53489eebfd7d89523f35c5c9b4d372c3c` |
| `tokenizer_config.json` | 1,464 | `c128cee663cc23ce44cf253471d2a538d1623c7c3ead5e465b13519a017ca1f0` |
| `onnx/model.onnx` (fp32) | 90,976,394 | `a709896d851475207442bb5bed723847431cb1b2e6b733e2c30d762b08e392a6` |
| `onnx/model_int8.onnx` (served) | 23,026,209 | `2a61f4b7f6ced2f297630ea3e5ef6d7181f527991a467e97a5eac86f6cd05a1b` |

The served file is the dynamically quantised INT8 export — the quant ADR-299 keeps.
The digests differ from FT08's bundle, as they must: different repository, different
training pairs, different weights.

## 4. Import and selection

```
node bin/simt.mjs finetune import --root ../simt-app \
  --name simt-app-ft-v1-int8 --from ../simt-app/.simt/local/finetune-model --yes
```

| Field | Value |
| --- | --- |
| Model name | `simt-app-ft-v1-int8` |
| Store | `../simt-app/.simt/local/models/simt-app-ft-v1-int8` (23 MB, 4 inference artefacts) |
| Bundle digest | `2119c0acd36ae09ccbe3aa0a4c76319c4a14ad0c736d3eaf76f2fda65037f286` |
| Runtime validation | tokenizer and INT8 session load and answer, 384 dimensions |
| Declaration | `models."simt-app-ft-v1-int8"` in simt-app's `simt.json` |

Selection is the `local.embed.model` line the import prints; the manifest edit has no
dedicated writer command, so the value was set directly:

```
"local": { "embed": { "model": "simt-app-ft-v1-int8" } }
```

`simt local doctor --root ../simt-app` then reported:

```
local    ok
embed    ok  simt-app-ft-v1-int8  builtin  dimensions=384
         store=.simt/local/models/simt-app-ft-v1-int8
         sha256=2119c0acd36ae09ccbe3aa0a4c76319c4a14ad0c736d3eaf76f2fda65037f286
```

## 5. Holdout evaluation

```
node bin/simt.mjs finetune evaluate --root ../simt-app \
  --model simt-app-ft-v1-int8 --yes
```

| Field | Value |
| --- | --- |
| Corpus | 2,000 of 3,534 tracked files at `HEAD` `e4131f13` (limit 2,000, `path-v1`) |
| Tasks | 193 evaluated, 5 unmeasured, of 198 |
| Recall@10 baseline (`simt-embed-v1-int8`) | 0.2910117084987552 |
| Recall@10 model (`simt-app-ft-v1-int8`) | 0.3023345968941824 |
| Paired delta | +0.011322888395427255 |
| 95% CI | −0.007081174438687392 .. +0.028853112920470436 |
| Bootstrap | 2,000 resamples, seed 1397312852 |
| ADR-224 bar | 0.1 (`+10` points): **below** |
| Leakage | leak-free; panel leaked 0, clean 0, unresolved 0 |

The receipt, verbatim:

```json
{"bar":{"mode":"report-only","value":0.1,"verdict":"below"},"baseline":{"dimensions":384,"name":"simt-embed-v1-int8","sha256":null,"source":"bundled"},"ci":{"confidence":0.95,"high":0.028853112920470436,"iterations":2000,"low":-0.007081174438687392,"seed":1397312852},"command":"finetune evaluate","corpus":{"available":3534,"documentPolicy":"path-v1","files":2000,"limit":2000},"dataset":{"cutoff":{"kind":"median","source":"median","timestamp":1794687690,"value":"1794687690"},"dir":"/Users/saidelimam/Documents/GitHub/simt/simt-app/.simt/local/finetune","leakage":{"duplicatePairsAcrossSplit":[],"evalSourceShasInTrain":[],"leakFree":true,"panel":{"available":false,"clean":[],"leaked":[],"total":0,"unresolved":[]}}},"model":{"dimensions":384,"name":"simt-app-ft-v1-int8","sha256":"2119c0acd36ae09ccbe3aa0a4c76319c4a14ad0c736d3eaf76f2fda65037f286","source":"local"},"recall":{"baseline":0.2910117084987552,"delta":0.011322888395427255,"model":0.3023345968941824},"schemaVersion":1,"tasks":{"evaluated":193,"total":198,"unmeasured":5},"tree":{"commit":"e4131f13c381436335435c51cd39ecdbb880036e","corpusRef":"HEAD"}}
```

The receipt stays at
`../simt-app/.simt/local/finetune-eval/simt-app-ft-v1-int8.json` (gitignored); this
report is its durable copy.

## 6. Read-only proof

simt-app's state was hashed before the run and after the evaluation:

| Check | Before | After |
| --- | --- | --- |
| `git rev-parse HEAD` | `e4131f13c381436335435c51cd39ecdbb880036e` | same |
| `git for-each-ref` sha256 | `bf3768e5ebcb9af88b517e44bc4b64ed4fbd0edab87fc1848a4cd5e577928de5` | same |
| `git status --porcelain` sha256 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` (empty) | same |

No commit was made in simt-app, no index or ref was written, and no tracked file differs
from `HEAD` at the end. Two working-tree writes were needed to exercise the loop honestly
and were reverted after the evaluation: `simt finetune import` declared the model in
simt-app's `simt.json` through the manifest writer, and selection added
`local.embed.model`. `git checkout -- simt.json` restored both to `HEAD`; the model bytes,
dataset, environment and receipt remain under `.simt/`, which simt-app's `.gitignore`
covers.

Artefacts left in place (all gitignored): `.simt/local/finetune-env` (1.2 GB),
`.simt/local/finetune` (dataset), `.simt/local/finetune-model` (90.9 MB fp32 + 23.0 MB
INT8), `.simt/local/models/simt-app-ft-v1-int8` (23 MB), and
`.simt/local/finetune-eval/simt-app-ft-v1-int8.json`.

## Limitations

- The cutoff is the documented median fallback over the newest 400 commits, not a
  hand-picked date: the holdout is the newer half of that window. A different window or
  cutoff is a different measurement.
- simt-app has no frozen bench panel, so the panel partition is unavailable (0 leaked,
  0 clean, 0 unresolved). Leakage evidence covers the pair split only.
- The evaluation capped the corpus at 2,000 of 3,534 files, which is the evaluator's
  documented limit; 5 of 198 tasks are unmeasured because their gold files fall outside
  the capped corpus.
- The delta's 95% interval spans zero, so this run does not show a detectable gain, and
  it is far below the ADR-224 `+10`-point bar either way. The verdict is report-only.
- This is one repository, one training run at the trainer's defaults (201 pairs, 3
  epochs, batch 16). It proves the loop, not the model's general quality.
