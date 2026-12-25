# Plan 0026, EM09: fine-tuning on the text the index embeds

Run on 2026-12-25 at `c6763f00`. **Verdict: not adopted.** Trained on the text the index embeds,
the model does not measurably beat the bundled one. The bundled model stays.

## What was run

- **Pairs:** the last 400 commits this repository's export mines, split at their median date.
  201 commits train, as 947 pairs of a commit message with an earlier commit message or with a
  file's indexed text. 199 later commits evaluate. The export reports no evaluation commit in
  training and no duplicate pair across the split.
- **Training:** `packages/embed/train/train.py` at its defaults: `all-MiniLM-L6-v2`, 3 epochs,
  batches of 16. It took 21 seconds on an Apple M4 Max, with Python 3.14.10, torch 2.16.0,
  sentence-transformers 3.4.1 and transformers 4.57.6.
- **Scoring:** each model embeds the same 676 commit messages and ranks files the way the
  index's commit channel does. The score is recall@10 of the files the commit changed.

```
simt finetune export --yes
simt finetune env --yes
simt finetune train --python .simt/local/finetune-env/bin/python --out .simt/local/finetune-model-v2 --yes
simt finetune import --name simt-embed-ft-v2-int8 --from .simt/local/finetune-model-v2 --yes
simt finetune evaluate --model simt-embed-ft-v2-int8 --yes
```

## Result

| Model | recall@10 |
| --- | --- |
| Bundled `simt-embed-v1-int8` | 0.5598 |
| Fine-tuned | 0.5520 |
| Paired difference, 199 tasks | -0.0078 (95% interval -0.0329 to +0.0156) |

## Limits

- One training run. The trainer sets no random seed, so another run gives different weights and
  a somewhat different figure. The interval covers the choice of tasks, not that variation.
- The score is the commit channel alone, not the full `v3` ranking.
- One repository and 201 training commits. This does not show that fine-tuning cannot help
  with more history.

## Decision

The interval includes 0 and the point estimate is below it, so the model is not declared in
`simt.json`. No setting was tuned after seeing the result. The bundle measured has digest
`6ec91ba51db6d2345d43695f2cd5e0d3257709470d74f99611a32ec75c21d18f`.
