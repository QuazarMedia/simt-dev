# ADR-271 — The Node floor is 24.0.0

Status: **accepted** · 2026-11-29
**Affects:** `package.json`, `src/node-version.mjs`, `scripts/build-sea.mjs`, `python/simt_dev/cli.py`, `.github/workflows/`.

## Context

ADR-053 set the floor at `>=22.20.0` because `path.matchesGlob` and `node:sqlite` with FTS5
both land there. On Node 22, `node:sqlite` is an experimental feature, and loading it prints
an `ExperimentalWarning` on stderr. Two tests in the suite run `simt doctor --json` and parse
the combined output as one JSON document; on Node 22 the warning is a second document and
both fail (`test/genericity.test.mjs`, `test/shared.test.mjs`), while the same tree is green
on 24 and 26. The own gate runs the floor, so the matrix was red on the very version the
package declares it supports.

## Ruling

**One.** `engines.node` is `>=24.0.0`. Ruling 1 of ADR-053 is superseded by this record. The
floor stays one number, carried by `package.json`, `src/node-version.mjs` and the PyPI
launcher, compared by a test. The artefacts that *run* on a node - the SEA base and the
publish, gate and qualify jobs - pin the floor's major (`24`), not the floor itself: the
first release of a major can carry stderr warnings its successors dropped, and a `--json`
reader concatenating the streams parses them as a second document. `v24.0.0` prints two of
them (`node:sqlite`, `fs.glob`; measured 264 bytes on stderr), `v24.19.0` prints none.
Ruling 2 of ADR-053 stands: `matchesGlob` is `path.matchesGlob`, which is stable on 24.

**Two.** The matrices drop the now-redundant middle version: the own gate and qualification
run `[floor, 26]`. `24` was coverage above the old floor; with the floor at 24 it would test
the same major twice.

**Three.** The binary channel is unaffected in kind: the SEA packages a runtime from the
floor's family, so it now ships v24.19.0, and a machine with no Node at all runs the same
command.

## Rejected

**Suppressing the warning on Node 22.** `--no-warnings` must be threaded through every entry
path, and it silences the signal that the runtime is telling us the API the index builds on is
experimental. Raising the floor to a stable API is the fix the warning points at.

**Reordering imports so a cold repository never loads `node:sqlite`.** The warning fires on
any load of the module, and an adopted repository loads it unconditionally. That moves the
symptom; it does not remove the experimental dependency.

## Consequences

- An npm or PyPI install on Node 22 exits 5 with a remedy naming 24.0.0, instead of failing
  inside the index.
- The gate and qualification matrices run `24` and `26`; the publish job runs `24`.
- The SEA base download is v24.19.0, a 24.x at or above the floor whose stderr is clean.
