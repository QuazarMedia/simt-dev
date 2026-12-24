# The external trainer

This directory is the training-code boundary of the fine-tune channel (ADR-296, amended
by ADR-297): it ships with the package, and `simt finetune train` spawns `train.py` from
a Python environment the reader provisions; the Node side never imports it, and the
package never installs its dependencies (ADR-012). Training-time code is not a runtime
dependency.

## Provision

The environment is yours, not the package's. `simt finetune env` provisions it from
these pins into the repository's own gitignored local directory:

```sh
simt finetune env --yes
```

The manual steps remain:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

The first training run downloads the base model from the Hub; later runs use the cache.

## Run

```sh
simt finetune export --yes                 # the dataset: a leak-free temporal split
simt finetune env --yes                    # the trainer environment: repo-local, pinned
simt finetune train --python .simt/local/finetune-env/bin/python --yes
```

Without `--python` the command uses `python3`; without `--trainer` it uses this
directory's `train.py`, resolved through your installed `@simt-dev/embed` (ADR-297) -
the trainer that ships beside the runtime your bundle must satisfy. A dry run (no
`--yes`) prints the exact command and spawns nothing.

## The contract

Training pairs hold the text the index embeds: a commit message with, as positives, an
earlier commit message that changed one of the same files and each changed file as it
stood before the commit. `simt finetune evaluate` ranks past commit messages for each
holdout commit and scores the files they changed.

`train.py --dataset <dir> --out <dir>` reads `train.jsonl` / `eval.jsonl` from the
dataset directory and writes a bundle that mirrors the bundled model directory
(`models/simt-embed-v1-int8/` in the package):

| File | What it is |
| --- | --- |
| `config.json` | the fine-tuned encoder config (the runtime reads `hidden_size`) |
| `tokenizer.json`, `tokenizer_config.json` | the vocabulary and sequence length |
| `onnx/model.onnx` | the fp32 export (inputs `input_ids`, `attention_mask`, `token_type_ids`; output `last_hidden_state`) |
| `onnx/model_int8.onnx` | the INT8 quantisation the builtin runtime serves |
| `train-result.json` | every artefact above with its sha256 and byte size |

`simt finetune train` re-hashes every declared file and fails if any declaration and
byte disagree. The eval side of the dataset is read for the record and never trained on:
the temporal split's leak-free proof is the export's to keep (ADR-224), and the bench
verdict on the produced bundle is a later slice's work, not this script's.