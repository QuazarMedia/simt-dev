---
simt-affects: ["src/finetune/store.mjs", "src/finetune/import.mjs", "src/index/embed-builtin.mjs", "src/index/encoder.mjs", "src/local/config.mjs", "src/commands/local.mjs", "packages/embed/src/index.mjs"]
---
# ADR-298 — A fine-tuned model is declared in the repository and served from its own store

Status: accepted · 2026-12-06

## Context

ADR-292 made the builtin embedding one bundled-model channel: a name the adapter's
`MODELS` registry carries resolves to a directory inside `@simt-dev/embed`, and a name it
does not carry is refused rather than answered with another model's vectors. That is
right for the models the package ships, and wrong for the model a repository trains on
its own history.

Plan 0017 landed its fine-tuned bundle under `packages/embed/models/` — inside the
checkout — because import had nowhere else to write: the adapter's registry was the only
thing that could name a model, and every dir it named lived in the installed package. The
consequences were measured, not hypothetical. The bundle died with the checkout, so no
repository that installed the package could ever serve a model it trained. The tarball
could not carry it (ADR-297 keeps the pack set exact; a fine-tuned model is promoted by a
release decision, not by an import). And the registry declared a name whose directory did
not exist in the shipped package at all — `simt-embed-ft-v1-int8` — so selecting it
produced a load failure (ENOENT) instead of the by-name refusal ADR-292 and ADR-295
require.

Plan 0018 FT04 gives a fine-tuned model a durable home in the consuming repository. The
question this record settles is where a model lives, which channel answers a name first,
and what a declaration may promise.

## Ruling

1. **Two channels, resolved in one order.** A builtin model name resolves through the
   repository's declaration first (this record's overlay channel), then through the
   adapter's bundled registry (ADR-292's channel), and a name neither carries is refused
   by name. The order is the rule: a repository that declares a name means that model on
   that repository's machine, and the package cannot silently answer it from a different
   directory. A declared name whose bytes are gone is reported absent — never substituted
   with a bundled model that happens to share the spelling.

2. **The store is the repository's, and the declaration is the committable half.** An
   imported bundle lands under `.simt/local/models/<name>/` in the consuming repository,
   covered by the same `.simt/local/` gitignore entry the trainer environment uses. The
   manifest declares it under `models.<name>`: a repository-relative `path`, the
   `bundleSha256` over the inference artefacts, their per-file hashes, and the model's
   `dimensions` and `sequenceLength`. The declaration is committed; the bytes are not.
   A clone reproduces the store by re-importing the bundle the declaration names.

3. **Import is the only writer, and it writes after the bytes.** `simt finetune import`
   verifies the trainer's declaration and the runtime before anything lands, copies only
   the inference contract's artefacts, verifies each copy against its declared hash, and
   only then records the name in the manifest. A copy that fails is rolled back; a
   declaration that cannot be written rolls the copy back, so the store and the manifest
   never disagree. The bundle's extra files — the fp32 export, the trainer's declaration
   — stay where the trainer wrote them.

4. **A name is a promise.** A name is required, is a safe identifier, may not shadow a
   name the adapter bundles, and is immutable once declared: the same name with a
   different digest is refused, naming both digests. That refusal is what makes the
   recorded SHA meaningful — a clone that re-imports the recorded bundle gets the bytes
   the declaration promises, and a different bundle needs a different name.

5. **Absence is named, and the encoder carries the declared bytes.** A declared model
   whose directory is missing fails with the command that restores it
   (`simt finetune import --name <name> --yes`), and `simt local doctor` reports a
   declared model with its store path and digest. The builtin encoder's identity includes
   that digest, so vectors cached under the old bytes are not served as the new model's
   answers (ADR-295).

6. **The package registry carries only what the package ships.** `simt-embed-ft-v1-int8`
   is removed from `packages/embed`'s `MODELS`: its directory was never part of the
   tarball, and an entry pointing at bytes that do not ship turns a by-name refusal into a
   load failure. The tarball still carries exactly `simt-embed-v1-int8` (ADR-292, ADR-297).

## Consequences

- The package is never written to. Import into a repository succeeds with the package
  installed read-only, and two repositories that train on the same history hold two
  independent models.
- A `git clone` has the declaration and not the bytes; the first run that selects the
  model reports it absent by name with the import command as the remedy, and the store is
  reproducible by re-importing the recorded digest.
- `models` is a repository-owned manifest key. A hand-edited path that is absolute or
  walks out of the repository is a schema problem, and resolution refuses it even when the
  schema did not run.
- ADR-292's channel is unchanged. This record extends it; it does not replace, narrow or
  supersede it.
