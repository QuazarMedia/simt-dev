#!/usr/bin/env python3
"""The external trainer `simt finetune train` invokes over a `finetune export` dataset.

This script ships with the @simt-dev/embed package (ADR-297): the Node side spawns it and
never imports it, and the Python environment that runs it is provisioned by the reader
from requirements.txt beside this file (ADR-012 keeps the package dependency-free). The
orchestration contract lives in src/finetune/train.mjs of the simt-dev package; this file
owns the model side.

Contract:

    --dataset <dir>   the directory `simt finetune export` wrote: train.jsonl, eval.jsonl
    --out <dir>       where the bundle lands; created if absent

The bundle mirrors the bundled model directory (models/simt-embed-v1-int8/ in this
package): config.json,
tokenizer.json, tokenizer_config.json, onnx/model.onnx (the fp32 export), and
onnx/model_int8.onnx (what the builtin runtime serves), plus train-result.json declaring
every artefact's sha256 and byte size. `simt finetune train` re-hashes each declared file
and fails the command if any declaration and byte disagree - the bundle that trains is not
automatically the bundle that serves, so the declaration is what makes it checkable.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

# The bundled baseline (ADR-224's bar is measured against this model), so a fine-tune run
# starts from the same weights the shipped bundle ships.
DEFAULT_BASE = "sentence-transformers/all-MiniLM-L6-v2"

# The files the bundle contract names, in the order the declaration lists them.
BUNDLE_ARTEFACTS = [
    "config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "onnx/model.onnx",
    "onnx/model_int8.onnx",
]


def read_jsonl(path):
    """One object per non-empty line; the export writes canonical JSON per line."""
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            rows.append(json.loads(line))
    return rows


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_dataset(dataset):
    train_path = dataset / "train.jsonl"
    eval_path = dataset / "eval.jsonl"
    if not train_path.is_file() or not eval_path.is_file():
        sys.exit(f"no dataset at {dataset}; run: simt finetune export --yes")
    train_rows = read_jsonl(train_path)
    eval_rows = read_jsonl(eval_path)
    if not train_rows:
        sys.exit(
            f"the dataset at {dataset} has no training pairs; re-run simt finetune export"
        )
    return train_rows, eval_rows


def training_examples(train_rows):
    # MultipleNegativesRankingLoss trains (anchor, positive) pairs: the commit message is
    # the query; an earlier commit message or a changed file's text, as the index embeds
    # them, is a positive. A row without a query or a positive is not an example a ranking
    # loss can use, and is dropped rather than padded.
    from sentence_transformers import InputExample

    examples = []
    for row in train_rows:
        query = (row.get("query") or "").strip()
        if not query:
            continue
        for positive in row.get("positives") or []:
            examples.append(InputExample(texts=[query, positive]))
    return examples


def export_onnx(model, out_dir):
    """Export the encoder backbone to the I/O contract the builtin runtime feeds.

    src/inference.mjs of @simt-dev/embed feeds int64 input_ids, attention_mask and
    token_type_ids and reads last_hidden_state back, mean-pooling over the mask - so the
    export is the bare encoder, not the pooled sentence-transformer wrapper.
    """
    import torch

    # .cpu() before export: the trainer may leave the model on MPS, and the legacy exporter
    # traces the CPU dummy inputs below through it - a device mismatch fails the export.
    backbone = model[
        0
    ].auto_model.cpu()  # the transformers encoder inside the ST wrapper
    dummy_ids = torch.zeros(1, 8, dtype=torch.long)
    dummy_mask = torch.ones(1, 8, dtype=torch.long)
    dummy_type = torch.zeros(1, 8, dtype=torch.long)
    onnx_path = out_dir / "onnx" / "model.onnx"
    torch.onnx.export(
        backbone,
        (dummy_ids, dummy_mask, dummy_type),
        str(onnx_path),
        # torch >=2.9 defaults to dynamo=True, whose exporter requires onnxscript and ignores
        # dynamic_axes; the legacy TorchScript path is what dynamic_axes/opset_version target.
        dynamo=False,
        input_names=["input_ids", "attention_mask", "token_type_ids"],
        output_names=["last_hidden_state"],
        dynamic_axes={
            "input_ids": {0: "batch", 1: "seq"},
            "attention_mask": {0: "batch", 1: "seq"},
            "token_type_ids": {0: "batch", 1: "seq"},
            "last_hidden_state": {0: "batch", 1: "seq"},
        },
        opset_version=14,
    )
    return onnx_path


def quantize_int8(onnx_path, out_dir):
    from onnxruntime.quantization import QuantType, quantize_dynamic

    int8_path = out_dir / "onnx" / "model_int8.onnx"
    # Dynamic quantisation: weights to INT8, activations stay fp32 - the shape the bundled
    # simt-embed-v1-int8 bundle ships, and the file the builtin runtime loads.
    quantize_dynamic(str(onnx_path), str(int8_path), weight_type=QuantType.QInt8)
    return int8_path


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--dataset", required=True, help="the directory `simt finetune export` wrote"
    )
    parser.add_argument("--out", required=True, help="where the trained bundle lands")
    parser.add_argument(
        "--base",
        default=DEFAULT_BASE,
        help="base model to fine-tune (default: %(default)s)",
    )
    parser.add_argument(
        "--epochs", type=int, default=3, help="training epochs (default: %(default)s)"
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=16,
        help="training batch size (default: %(default)s)",
    )
    args = parser.parse_args()

    train_rows, eval_rows = load_dataset(Path(args.dataset))

    try:
        from sentence_transformers import SentenceTransformer, losses
        from torch.utils.data import DataLoader
    except ImportError as error:
        sys.exit(
            f"the trainer environment is missing {error.name}; provision it with "
            f"python3 -m venv .venv && .venv/bin/pip install -r {Path(__file__).parent / 'requirements.txt'}"
        )

    out_dir = Path(args.out)
    (out_dir / "onnx").mkdir(parents=True, exist_ok=True)

    print(
        f"fine-tuning {args.base} on {len(train_rows)} train pairs ({len(eval_rows)} eval pairs held out)"
    )
    model = SentenceTransformer(args.base)
    examples = training_examples(train_rows)
    if not examples:
        sys.exit(
            "no (query, positive) examples survived; the dataset has queries without positives"
        )
    loader = DataLoader(examples, shuffle=True, batch_size=args.batch_size)
    # old_fit is the pre-v3 training loop. v3's fit() rebuilds training on the HF Trainer and
    # pulls in datasets + accelerate for a job this small; requirements.txt pins
    # sentence-transformers <4, the range where old_fit still exists.
    model.old_fit(
        [(loader, losses.MultipleNegativesRankingLoss(model))], epochs=args.epochs
    )

    # The bundle the builtin runtime loads: the encoder config and the tokenizer files,
    # then the fp32 export and its INT8 quantisation, then the declaration the orchestrator
    # verifies. The eval side is read for the record but never trained on - the split is
    # the export's proof to keep (ADR-224).
    (out_dir / "config.json").write_text(
        json.dumps(model[0].auto_model.config.to_dict(), indent=2, sort_keys=True)
        + "\n",
        encoding="utf-8",
    )
    model.tokenizer.save_pretrained(str(out_dir))
    onnx_path = export_onnx(model, out_dir)
    quantize_int8(onnx_path, out_dir)

    result = {
        "schemaVersion": 1,
        "base": args.base,
        "epochs": args.epochs,
        "batchSize": args.batch_size,
        "trainPairs": len(train_rows),
        "evalPairs": len(eval_rows),
        "artifacts": [
            {
                "path": rel,
                "bytes": (out_dir / rel).stat().st_size,
                "sha256": sha256_file(out_dir / rel),
            }
            for rel in BUNDLE_ARTEFACTS
        ],
    }
    (out_dir / "train-result.json").write_text(
        json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print(f"wrote bundle -> {out_dir}")


if __name__ == "__main__":
    main()
