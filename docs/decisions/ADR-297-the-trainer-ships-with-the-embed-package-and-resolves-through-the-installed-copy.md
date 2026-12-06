---
simt-affects: ["src/finetune/train.mjs", "src/commands/finetune.mjs", "packages/embed/package.json", "packages/embed/train/train.py", "packages/embed/train/README.md"]
simt-supersedes: [{ adr: "ADR-296", ruling: 3, kind: "superseded" }, { adr: "ADR-296", ruling: 2, kind: "narrowed" }]
---
# ADR-297 — The trainer ships with the embed package and resolves through the installed copy

Status: accepted · 2026-12-06

## Context

Plan 0018 R02 makes fine-tuning repo-agnostic: any repository that installs
`@simt-dev/embed` from the registry must be able to produce its own fine-tuned model.
ADR-296 ruled that the published tarball carries no trainer, so a registry reader had to
name their own script with `--trainer` — an instruction to copy training code out of the
very package that publishes the models that code produces, and a standing failure for every
reader outside the simt-dev checkout. The boundary worth keeping is invocation versus
import: training code is a spawned child process, never a module. That invariant is not
what ruling 3 settled; ruling 3 settled a directory layout, and the layout was wrong for
the channel the package now serves.

## Ruling

1. **The trainer ships with the published package.** `packages/embed`'s `files` carries
   `train/` — `train.py`, `requirements.txt` and its README. A reader who installs the
   package from a registry fine-tunes without a simt-dev checkout. The pack list stays
   exact: the trainer ships, nothing else grows — a fine-tuned bundle is promoted by a
   release decision, not by this record.
2. **The default trainer path resolves through the installed copy.** `simt finetune
   train`'s default trainer is the `train.py` beside the installed `@simt-dev/embed`
   entry point, found by the same bare-specifier resolution the adapter import already
   uses. A reader without the adapter installed gets a usage error naming both remedies:
   install `@simt-dev/embed`, or pass `--trainer`. There is no source-checkout fallback:
   the trainer that ships beside an inference runtime is the one that knows that runtime's
   contract — bundle shape, artefact names, quantisation — and a trainer from elsewhere
   produces bundles the installed runtime cannot import.
3. **The invocation boundary is unchanged.** The trainer is spawned as a child process
   and never imported: no import, require, build step or binding makes training a
   load-time dependency. The Python environment — torch, sentence-transformers,
   onnxruntime — is provisioned by the reader from the shipped `requirements.txt` and is
   never installed by the package. ADR-012 stands: training-time code is not a runtime
   dependency.

## Consequences

- A missing or unresolvable trainer fails as a usage error before any spawn, and the
  remedy names the two acts a reader can take.
- The trainer version and the inference contract travel together: a tarball's `train/`
  produces bundles its own `src/` imports.
- ADR-296 rulings 1 and 4 stand as accepted; ruling 3 is superseded by this record and
  ruling 2 is narrowed to its `--python` and reader-provisioned-environment clauses.
- `finetune` stays experimental in disposition: the data path is deterministic and
  dependency-free; the model path requires an environment the reader provisions.