---
simt-affects: ["src/finetune/train.mjs", "src/commands/finetune.mjs", "packages/embed/train/train.py"]
simt-supersedes: []
---
# ADR-296 — Training code is an invoked checkout-channel artefact, never a runtime dependency

Status: accepted · 2026-12-06 · ruling 3 superseded by
[ADR-297](ADR-297-the-trainer-ships-with-the-embed-package-and-resolves-through-the-installed-copy.md),
which ships the trainer with the published package and resolves the default through the
installed copy; ruling 2 narrowed by the same record to its `--python` and
reader-provisioned-environment clauses. Rulings 1 and 4 stand as accepted. The text below
is left as it was accepted.

## Context

Plan 0017 F02 adds `simt finetune train`: the command drives a Python trainer over the
`finetune export` dataset and validates the ONNX + INT8 bundle it produces. ADR-012 keeps
the Node runtime dependency-free, and ADR-292 settles the bundled-model channel — which
model bytes ship and how they are selected — but says nothing about the code that produces
a model. Without a ruling, "the trainer lives in the package" reads as "the package
depends on the trainer", and both readings are wrong: the Node side must not import
Python, and the Python environment must not be installed by npm.

## Ruling

1. **The trainer is a checkout-channel artefact.** Training code lives under
   `packages/embed/train/` and is spawned as a child process by `simt finetune train`. It
   is never imported by the Node side: no import, no require, no build step, no binding
   that would make training a load-time dependency.
2. **The Python environment is provisioned by the reader.** The command takes `--python`
   (interpreter; default `python3`) and `--trainer` (script; the default resolves against
   a source checkout). The environment the trainer runs in — torch, sentence-transformers,
   onnxruntime — is installed by the reader from `packages/embed/train/requirements.txt`
   and is never installed by the package. The root `package.json` gains no runtime
   dependency, so ADR-012 is not violated: training-time code is not a runtime dependency.
3. **The published tarball carries no trainer.** `packages/embed` is already outside the
   root package's `files` (ADR-292); the trainer inherits that boundary. A reader who
   installed the package from a registry names their own script with `--trainer`; a reader
   in a source checkout gets the default path.
4. **The orchestration contract belongs to the command, and is testable without a
   trainer.** `simt finetune train` validates the dataset (files present, manifest schema
   version), spawns `[python, trainer, --dataset, <dir>, --out, <dir>]`, and verifies the
   bundle the trainer declares: every required artefact exists and matches the sha256 and
   byte size the trainer's `train-result.json` declares. A stub trainer exercises this
   contract in `test/finetune-train.test.mjs`; no test requires Python, torch, or a GPU.

## Consequences

- A wrong trainer fails as a failed spawn or a failed verification, never as a corrupted
  bundle: the bytes on disk must match the hashes the trainer declared before the command
  reports success.
- The boundary keeps `finetune` experimental in disposition: the data path is
  deterministic and dependency-free; the model path requires an environment the reader
  provisions.
- F03 imports a verified bundle into `packages/embed/models/` by name (ADR-292 selection);
  this record governs how the bundle is produced, not which models may ship.