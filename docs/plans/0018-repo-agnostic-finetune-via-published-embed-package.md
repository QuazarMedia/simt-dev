# Plan 0018 — Repo-agnostic fine-tuning via the published embed package

Status: **complete** · 2026-12-06 — FT01–FT09 complete; the loop ran end to end on
simt-app (`docs/research/evidence/0018-ft09-simt-app-finetune-report.md`)

## Scope

Plan 0017 proved fine-tuning works on this repository's own history: the dataset exported
leak-free, the external trainer ran, the bundle imported, and the paired bench cleared the
ADR-224 bar. Everything it produced is, however, a simt-dev checkout artefact — the trainer
lives in the source tree, the model in `packages/embed/models/`, the bench machinery in
`scripts/` and this repository's manifests. This plan makes the same capability
**repo-agnostic**: a user with any repository, and that repository's agent, can trigger a
fine-tune end to end.

The work is to publish the embed package (FT01), ship the trainer with it and provision its
environment per repository (FT02, FT03), give fine-tuned models a durable repo-local store and
a declarative name registry (FT04), prove the full loop from a fixture repository that is not
this checkout (FT05), ship the holdout evaluator that reports the recall delta against the bar
as a gate finding (FT06), and project the trigger surface so a foreign repository's agent can
read and act on it (FT07). Two further slices answer what 0017 left open: which quant the local
fine-tuning bundle keeps (FT08), and whether the loop holds on a real repository with a
different stack and history (FT09). Training still runs in an external Python environment; simt
never imports torch and never computes a gradient.

### Design constraints (settled before slicing)

1. **Publish precedes everything.** FT01 gates the plan: the first tarball of
   `@simt-dev/embed` ships `simt-embed-v1-int8` only (~23 MB). The fine-tuned model stays an
   overlay artefact until a release decision with a record promotes it; the tarball never
   carries a model this plan has not benched. `npm publish` itself is a separate
   approval-gated act (ADR-001) — the slice prepares the path; the publish waits for approval.
2. **Invoked, never imported.** ADR-296's boundary carries over: the Node side spawns the
   trainer as a subprocess and imports nothing from Python. ADR-012's zero-runtime-dependency
   set stays empty — the trainer is an optional dev-time tool, so shipping it in the tarball
   (FT02) changes what the package carries, not what the runtime requires. FT02 moves the
   trainer's channel from checkout-only to package-shipped and records that amendment.
3. **The name registry gets a durable home.** A fine-tuned model is selectable by name in any
   repository: bundles live in a repo-local store under the consuming repository's own
   gitignored local directory, declared in that repository's manifest, never baked into the
   published package. FT04 extends ADR-292's bundled-model channel with a record of its own.
4. **ADR-224 is a precondition, not a switch.** The evaluator reports the recall delta as a
   release-gate finding (FT06); the shipped default stays `off` unless a separate release
   decision with a record moves it.
5. **Leakage discipline carries over.** The temporal cutoff is declared in the export and
   recorded in the manifest; leaked and clean tasks are disclosed by content, not assumed;
   evidence quotes exact commands and SHAs and only runs that actually executed (0017's
   F01/F04 pattern).
6. **A foreign repository's agent must be able to act on every byte.** The projected trigger
   surface (FT07) obeys the reader-actionability rule: every path resolves in the consuming
   repository, every command exists under the name this package ships, and the rendered
   region is read as that repository's agent would read it.
7. **The quant verdict is a record, not a flip.** The experiment reports measurements (FT08);
   a decision record settles what the bundle keeps and the export path follows the record —
   the same posture ADR-224's finding holds against the shipped default.
8. **A real-repo run is read-only against the target.** FT09 fine-tunes on simt-app's history
   without writing to it: no commit, no index or ref mutation there, and every artefact stays
   in the consuming repository's local store.

### Out of scope

- Flipping the shipped default embedding. A passing bar is a finding, not a config change.
- Publishing a fine-tuned model. The fine-tuned bundle stays a checkout/overlay artefact
  until a release decision with a record promotes it.
- Windows. The package declares `"os": ["darwin", "linux"]` and the trainer path is POSIX
  only; a Windows port is a new plan, not a slice of this one.

## Sequence

Publish the package first (FT01) — every later slice consumes the installed package rather
than this checkout. The trainer and its environment follow (FT02, FT03), then the durable store
and registry (FT04). With those in place the loop is proven from a fixture repository (FT05)
and made measurable by the holdout evaluator (FT06); the projected surface (FT07) makes both
discoverable to a foreign repository's agent. FT08 settles the bundle's quant from measured
drift and CPU runnability, and FT09 carries the whole loop onto a real foreign repository. Each
slice is independently valuable: FT01 yields a published package; FT02/FT03 yield a trainer any
repository can run; FT04 yields models that survive the checkout; FT05 yields the proof; FT06
yields the number; FT07 yields the surface; FT08 yields the quant verdict; FT09 yields the
real-repo proof.

## Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| FT01 | Publish the embed package with the bundled model | embed | M | plan 0017 F03,plan 0017 F04 | Complete | eb73f17717cf63ac466a427e450e007618ece2f0 — eb73f177 · test: node --test test/embed-package.test.mjs test/embed-builtin.test.mjs test/embed-tokenizer.test.mjs test/embed-tokenizer-parity.test.mjs test/packaging.test.mjs test/binary.test.mjs test/node-version.test.mjs test/release-classify.test.mjs |
| FT02 | Ship the trainer with the package and record the channel amendment | embed | M | FT01 | Complete | 9dba4e354f5b8cc146107eeae43912dc79626856 — 9dba4e35 · test: node --test test/embed-package.test.mjs test/finetune-train.test.mjs |
| FT03 | Provision the trainer environment per repository | embed | M | FT02 | Complete | 9ca6de2cfec790b36c99efe4cd2911be96bb6664 · test: node --test test/finetune-env.test.mjs test/finetune-train.test.mjs test/finetune-import.test.mjs test/help.test.mjs test/spec.test.mjs test/naming.test.mjs test/agent-references.test.mjs test/embed-package.test.mjs |
| FT04 | Give fine-tuned models a durable repo-local store and registry | embed | L | FT01 | Complete | 9706ab55 · test: node --test test/finetune-store.test.mjs test/finetune-import.test.mjs test/finetune-loop.test.mjs · ADR-298 |
| FT05 | Prove the full loop from a fixture repository | bench | L | FT02,FT03,FT04 | Complete | 9706ab55 + 8fde8bd3 · test: node --test test/finetune-loop.test.mjs (export, env, train, import, doctor, evaluate; real runtime) |
| FT06 | Ship the holdout evaluator as a gate finding | bench | L | FT01,FT04 | Complete | 8fde8bd3 · test: node --test test/finetune-evaluate.test.mjs · paired delta, 95% bootstrap CI, ADR-224 verdict line, leakage in the receipt |
| FT07 | Project the trigger surface for foreign repositories | rules | M | FT05,FT06 | Complete | 8fde8bd3 · test: node --test test/finetune-surface.test.mjs test/help.test.mjs test/spec.test.mjs · simt check current; doctor names store and digest |
| FT08 | Export FP16 and INT8 from one checkpoint and record which quant the bundle keeps | bench | L | FT02,FT03 | Complete | 71f2b635 — ADR-299 · run: node .simt/local/finetune-bench/quant-recall.mjs at 12b9511f (119/138 tasks) · FP16 runs on CPU; keep INT8 — 23,026,209 B / 5.536 ms/query vs FP16 45,600,618 B / 16.501 ms; paired delta −0.0090 (95% CI −0.0418..+0.0229) |
| FT09 | Fine-tune and benchmark a foreign repository end to end (simt-app) | embed | L | FT05,FT06,FT08 | Complete | 4a0d0dad · test: node --test test/finetune-loop.test.mjs test/finetune-evaluate.test.mjs test/finetune-store.test.mjs · run: simt finetune env/export/train/import/evaluate on ../simt-app at e4131f13; 193/198 tasks, delta +0.0113 (CI -0.0071..+0.0289), below the ADR-224 bar; report docs/research/evidence/0018-ft09-simt-app-finetune-report.md |

### FT01 — Publish the embed package with the bundled model

Unprivate `packages/embed/package.json` and cut a real version; the first tarball ships
`src/`, `models/simt-embed-v1-int8/` and nothing else — the fine-tuned bundle stays out until
a release decision promotes it. Mirror the bench-package publish steps in
`.github/workflows/publish.yml` (build at the tagged version, the already-published check,
`npm publish --access public --provenance --tag latest`), and register the package for npm
trusted publishing. The registry-side acts — the npmjs.com trusted-publisher registration and
the first `npm publish` — are approval-gated (ADR-001); this slice makes the path runnable
and proves the tarball's contents.

**Acceptance.** `npm pack --dry-run` from `packages/embed` lists exactly `src`,
`models/simt-embed-v1-int8` and the manifest — no trainer, no fine-tuned bundle, no
dev-only files; installing the packed tarball into a scratch consumer resolves
`simt-embed-v1-int8` by name; the manifest version equals the tag the workflow would publish;
`node --test` on the embed tests passes against the packed contents.

### FT02 — Ship the trainer with the package and record the channel amendment

ADR-296 made the trainer a checkout-channel artefact: it ships in the source tree, not in the
tarball. FT01 changes that premise — consumers install the package, so the trainer must be
reachable from an installed copy. Add `train/` to the package's `files`, resolve the trainer
by installed path (never by a checkout-relative one), and record the amendment with
`simt decide`: invoked-never-imported is retained, the channel moves from checkout-only to
package-shipped, and ADR-012's empty runtime dependency set is untouched. The trainer's own
dependency pins move with it.

**Acceptance.** `simt finetune train` runs from a consumer that has the package installed,
not merely linked to this checkout; the new ADR records the channel amendment and cites
ADR-296; `npm pack` carries `train/`; no Node module imports anything from the Python side.

### FT03 — Provision the trainer environment per repository

The trainer needs a Python environment, and no two repositories may share one. `simt
finetune` provisions a repo-local environment from the pins the package ships
(`sentence-transformers>=3.0,<4`; 0017 proved torch 2.15.0 on cp314 macOS-arm64), under the
repository's own gitignored local directory. If a pinned dependency fails to build on the
repository's Python, the command reports the blocker with the exact failing package — it
never papers over it with a different pin.

**Acceptance.** From a staged fixture repository, provisioning completes and a trainer smoke
run exits 0; the environment lives inside the repository's local directory and is gitignored;
a deliberately broken pin fails with a named blocker, not a silent fallback.

### FT04 — Give fine-tuned models a durable repo-local store and registry

0017's import landed the fine-tuned bundle under `packages/embed/models/` — a checkout
artefact that dies with the checkout. This slice adds the durable home: bundles import into
the consuming repository's local model store, a declarative registry in the repository's
manifest maps names to bundles with their SHAs, and `simt finetune import`, name selection
and `simt local doctor` all resolve through it from any repository. The record extends
ADR-292's bundled-model channel with the overlay channel; an absent or unregistered model is
still reported by name, never substituted.

**Acceptance.** From a fixture repository: import a bundle, select it by name in the
embedding path, `simt local doctor` reports it with its SHA, and a removed bundle is reported
absent by name; the declaration is committed and the store is reproducible from it by re-import
at the recorded SHA; `node --test` on the touched import/registry tests passes.

### FT05 — Prove the full loop from a fixture repository

The acceptance test for "a user can trigger a fine-tune on any repository" is running the
whole loop from a repository that is not this checkout. Using the staged-fixture discipline
(ADR-031: nothing in `test/` reaches outside the checkout), drive `simt finetune export` →
provision → train → import → select by name → evaluate against a fixture repository's own
history, and assert each stage's artefacts. The fixture's history is small and synthetic; the
point is the path, not the number.

**Acceptance.** The loop test passes end to end from a fixture repository with no read
outside the checkout; each stage's artefact — manifest, environment, bundle, registry entry,
evaluation receipt — exists where the slice says it does; the suite passes from a copy at a
path with no siblings.

### FT06 — Ship the holdout evaluator as a gate finding

0017's bench machinery — combined manifest, holdout task ids, `evaluateRetrievalGates`,
paired deltas against the bundled baseline — becomes a command any repository can run against
its own history: temporal split at a declared cutoff, leakage disclosure by content, and the
recall delta reported against the ADR-224 bar as a release-gate finding. The verdict is
report-only: the command prints the delta, the paired CI and the leakage disclosure; it never
flips a default.

**Acceptance.** The evaluator runs from a fixture repository and emits a receipt carrying the
delta, the paired CI, the cutoff and the leakage counts; the ADR-224 verdict appears as a
finding line and the shipped default is untouched; `node --test` on the touched evaluator
tests passes.

### FT07 — Project the trigger surface for foreign repositories

The feature is only repo-agnostic if a foreign repository's agent can find and act on it.
Project the `simt finetune` trigger surface: the rule text and generated regions that carry
the command, `simt local doctor`'s fine-tuned-model line, and the docs — each checked against
the reader-actionability table (path resolves in the consuming repository, command exists
under the shipped name, instruction is addressed to the reader). Render the region for a real
foreign repository and read it as that repository's agent.

**Acceptance.** A rendered region for a fixture repository names only commands and paths that
resolve there; `simt check` reports the region current; the doctor line for an imported model
reads as an actionable instruction; the rule-text acceptance test — render, then read — is
satisfied for every projected file this slice touches.

### FT08 — Export FP16 and INT8 from one checkpoint and record which quant the bundle keeps

0017 landed the bundle as INT8 because INT8 was the quant the runtime already proved on CPU.
It was never compared against a better one. Export both candidates from a single checkpoint —
FP16 first (half the bytes of fp32 and no calibration loss, the primary better-than-INT8
candidate) and INT8 as the control — and measure each: bundle size, CPU inference latency,
cosine drift against the fp32 export, and the paired recall delta on the holdout bench. FP16
CPU runnability on the ONNX Runtime Node adapter is unverified; the experiment is designed to
discover it, and a candidate that cannot run on CPU is reported with its exact error, never
substituted silently. The declared fallbacks are BF16 and INT16, or a keep-INT8 verdict.

The verdict — which quant the local fine-tuning export keeps — is recorded with
`simt decide`, citing the exact commands, SHAs and measurements. Like ADR-224's finding, the
experiment reports; the record settles. If the verdict keeps a quant other than INT8, the
trainer's export produces it and one bench run re-validates the landed bundle in that format.

**Acceptance.** Two bundles export from the same checkpoint and both pass runtime validation;
each receipt carries size, CPU latency, drift against fp32 and the paired holdout delta; a
candidate that cannot run on CPU names its blocker and falls only to a declared fallback; the
verdict is recorded with `simt decide` citing the measurements; if the verdict changes the
export quant, the export path produces the new format and one bench run re-validates the
landed bundle; `node --test` on the touched export and bench tests passes.

### FT09 — Fine-tune and benchmark a foreign repository end to end (simt-app)

FT05 proves the loop on a synthetic fixture; FT09 proves it on a real one: simt-app, a
Gradle/Kotlin Android repository with four thousand commits of real history and its own
projected rule surface. Fine-tune on that history, import the bundle into the consuming
repository's local store, select it by name, and evaluate with FT06's holdout evaluator against
the bundled baseline; the bundle carries FT08's verdict quant. The run is read-only against
simt-app's git history and artefacts: no commit there without approval, no write to its index
or refs, and every artefact stays in the consuming repository's gitignored local store, with
the receipts published under `docs/research/evidence/` as a numbered report.

**Acceptance.** Every stage of the loop runs against simt-app and its receipt lands in the
consuming repository's evidence directory; the receipt carries the paired delta against the
bundled baseline, the cutoff, the leakage counts and FT08's quant verdict; simt-app's history
is provably untouched (clean `git status` and no new refs before and after); artefacts are
gitignored and nothing is committed to simt-app; `node --test` on the touched tests passes.
