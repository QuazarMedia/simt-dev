# Plan 0026 — Embed past commit messages

Status: **closed** — 11 row(s): 11 Complete · 2026-12-25

## 1. Scope

Lanes: contract, bench, dense, ranking, surfaces, finetune

The optional embedding channel compares a prompt with the start of each file. This plan
makes it compare the prompt with **past commit messages** and credit the files those
commits changed. It keeps the bundled model.

Goals:

- `v3` with embeddings ranks prompts written in plain words measurably better than `v3`
  without them, and causes few severe losses.
- A repository opts in once, and then `brief`, the prompt hook and MCP use the channel.
- A repository that has not opted in reads no vector and gets identical rankings.

**What is wrong today.** Each row was checked in the source at `3ba142e6`.

| # | Defect | Where | Consequence |
| --- | --- | --- | --- |
| F1 | A file gets one vector, from its path plus its first indexed section, cut at 128 tokens. | `src/index/encoder.mjs`, `src/index/embed-build.mjs` | Path and symbol names fill the window. Used alone, the channel scores a mean reciprocal rank of 0.15 to 0.22. |
| F2 | The confidence gate of dev:ADR-304 silences the channel in `v4` and `v5`. `v3` has no gate and a fixed weight of 1.5. | `src/index/channels.mjs`, `src/index/map-v2.mjs` | It moved 3 of 876 `v4` rankings and 7 `v5` rankings. |
| F3 | `simt brief` refuses `--embed`. MCP and the prompt hook have no setting for it. | `src/commands/spec.mjs`, `src/agenthooks/prompt.mjs` | The packets agents read never use embeddings, even in a repository that built vectors. |
| F4 | Fine-tuning trains and evaluates on commit subject against file **path**. The index embeds path plus content. | `src/finetune/dataset.mjs`, `src/finetune/evaluate.mjs` | The model is tuned for text it is never served. The measured gains were +0.006 and +0.011 recall@10. |
| F5 | `simt map --recall --embed` scores the `v1` ranking, not the default. | `measureRecall` in `src/index/map.mjs` | The +10-point bar of dev:ADR-224 judges a ranking no default run uses. |
| F6 | An HTTP server can answer with a different model than the one configured, and nothing reports it. | `src/index/embed-build.mjs`, `src/index/vectors.mjs` | One local server answered a made-up model name with another model's vectors. |
| F7 | The retrieval guide says the package exists only in a checkout and that vectors depend on their batch. | `docs/guides/retrieval.md` | ADR-297 publishes the package, and each input is now encoded alone. |

**Not in this plan.**

- A larger or different model. `nomic-embed-text-v1.5` was no clear improvement over the
  bundled model on commits or on file text.
- Turning embeddings on by default. That is a release decision with its own record.
- Changing which retrieval mode is the default. The v6 research document covers that.
- Changing the ranking of any run that does not use embeddings.

## 2. Decision basis

### Evidence

Measured on 2026-12-22 on simt-echo and simt-dev, with the bundled model.

**Plain-words prompts.** 126 past commits were reworded as user requests by a model that
saw the commit message but no file list. The reworded prompts share 15% of their words
with the commit subject. Each was ranked at a checkpoint before its commit, by `v3` in a
patched scratch copy whose unmodified `v3` matched the real one in 252 of 252 rankings.

| Arm | Mean reciprocal rank | Change from `v3` (95% interval) | Right file in top 10 | Severe losses / gains |
| --- | --- | --- | --- | --- |
| `v3` | 0.381 | — | 69% | — |
| `v3 --embed` as shipped | 0.397 | +0.016 (+0.004 to +0.032) | 68% | 0 / 3 |
| `v3` + extra keyword commit weight 0.7 (control, no model) | 0.386 | +0.004 (−0.019 to +0.028) | 68% | 4 / 3 |
| `v3` + commit vectors, weight 0.7 | 0.420 | +0.038 (+0.005 to +0.073) | 74% | 4 / 12 |
| `v3` + commit vectors + file windows, 0.7 each | 0.428 | +0.047 (+0.009 to +0.086) | 73% | 4 / 13 |

**Commit-message prompts.** 460 commits, estimated by adding the channel to recorded `v3`
rankings, not by running the pipeline:

| Weight | Average change from `v3` | `lexical-heldout` | Commits with a severe loss |
| --- | --- | --- | --- |
| 0.35 | +0.028 (+0.020 to +0.036) | +0.012 (+0.003 to +0.023) | 3.3% |
| 0.7 | +0.049 (+0.037 to +0.061) | +0.011 (−0.002 to +0.025) | 5.7% |

**Limits of this evidence.**

- The lead over the shipped `--embed` is not proven: +0.031 (−0.006 to +0.071) with file
  windows, +0.023 (−0.012 to +0.058) without.
- File windows on top of commit vectors are not proven: +0.009 (−0.001 to +0.024).
- Severe losses are above the 3% cap of dev:ADR-307 at both weights.
- Both repositories have one owner, one model wrote the rewordings, and the weights were
  chosen on this data. EM06 therefore uses tasks this work has not seen.
- `v4` and `v5` were not tested with commit vectors.

### Rulings that apply

- ADR-131 ruling 2 and ADR-278: only an explicit request loads vectors. EM01 widens what
  counts as a request.
- ADR-292: an absent adapter is reported and never replaced. ADR-204: a remote endpoint
  needs explicit permission.
- dev:ADR-295: vectors are bound to one encoder generation. Commit vectors follow it.
- dev:ADR-304: confidence rules for file vectors. Commit vectors need their own.
- dev:ADR-306 and dev:ADR-307: gates, margins and the 3% severe-loss cap.
- dev:ADR-224: the +10-point bar. EM01 replaces it.
- dev:ADR-241: prompts and gold stay separate. dev:ADR-313: scratch artefacts are deleted.
- ADR-012: no runtime dependency is added.

### Owner's rulings (2026-12-22)

The owner accepted the recommended option for D1, D2 and D3. EM01 records them.

| # | Question | Confirmed | Alternative, and its cost |
| --- | --- | --- | --- |
| D1 | How does a repository opt in? | One boolean, `local.embed.use`, false by default. It covers `brief`, the hook, MCP and `map`, for the builtin model and loopback endpoints. A remote endpoint still needs `--allow-remote` on each run. | A flag on every command. The hook and most agents would never pass it. |
| D2 | What replaces the +10-point bar? | On plain-words prompts, a gain over `v3` of at least 0.03 with an interval above 0. No existing stratum may be worse than its margin, and severe losses stay within 3% of commits. | Keep +10 points of recall@10. The best arm here gained about 3, so the channel could never pass. |
| D3 | May the test panel include public repositories by other owners? | Yes, at least two. | Only this estate, so the result says little about other teams. |

## 3. Waves

EM06 is a go/no-go. If it fails, EM07 and EM08 do not start. EM09, EM10 and EM11 fix
defects that exist either way.

| Wave | Slices |
| --- | --- |
| **0: contract and independent fixes** | EM01, EM02, EM11 |
| **1: build** | EM03, EM10 |
| **2: rank** | EM04, EM05 |
| **3: go/no-go** | EM06 |
| **4: reach and follow-ups** | EM07, EM08, EM09 |

## 4. Tracker

| ID | Slice | Lane | Tier | Files | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| EM01 | record the commit-vector contract, the opt-in and the new bar | contract | S | `docs/decisions/`, `docs/dev-decisions/`, `docs/decisions-index.md` | — | Complete | 6584bdf9bc6b88442487a532033bb19ad880e0cb |
| EM02 | add a plain-words stratum to the retrieval benchmark | bench | M | `packages/bench/src/plain-words.mjs`, `packages/bench/src/multitask-corpus.mjs`, `packages/bench/src/retrieval-contract.mjs`, `packages/bench/src/retrieval-ablation.mjs`, `test/bench-plain-words.test.mjs` | EM01 | Complete | 2d42adb481c021ad30584b1656e62e95d400dbbf |
| EM03 | store one vector per past commit | dense | L | `src/index/commit-vectors.mjs`, `src/index/encoder.mjs`, `src/index/persist.mjs`, `src/index/store.mjs`, `src/index/sqlite-read.mjs`, `test/index-commit-vectors.test.mjs` | EM01 | Complete | bfd3efd4a81c0bb18296c753eaf40d8bc37df751 |
| EM04 | rank files by the past commits a prompt resembles | ranking | M | `src/index/commit-dense.mjs`, `src/index/commit-ir.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `test/index-commit-dense.test.mjs` | EM03 | Complete | d8d7f671a24dc753d5a94f76dbd77afbccd50189 |
| EM05 | hold severe losses under the cap | ranking | M | `src/index/commit-dense.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `test/index-commit-dense-guard.test.mjs` | EM02, EM04 | Complete | ea350c0622f016505f7244095edea10f5690bbe0 |
| EM06 | measure once on unseen tasks and decide go or no-go | bench | M | `scripts/qualify-retrieval.mjs`, `docs/research/evidence/` | EM05 | Complete | 8a17cf6ec0ba3660614bb02808615a62cfc4aef3 |
| EM07 | one opt-in reaches brief, the prompt hook and MCP | surfaces | M | `src/local/config.mjs`, `src/brief/assemble.mjs`, `src/brief/multi.mjs`, `src/commands/map.mjs`, `src/agenthooks/prompt.mjs`, `test/embed-opt-in.test.mjs` | EM06, EM10 | Complete | e6debfbfd73c84403d40726a2ec0e3fb6fbcdc7a |
| EM08 | replace the single file vector with file windows, if they earn it | dense | L | `src/index/encoder.mjs`, `src/index/embed-build.mjs`, `src/index/vectors.mjs`, `src/index/vector-store.mjs`, `test/index-file-windows.test.mjs` | EM06 | Complete | 878b5f9bf6175cc9257c96c6dd8bcb29f31886a2 |
| EM09 | fine-tune on the text the index embeds | finetune | M | `src/finetune/dataset.mjs`, `src/finetune/evaluate.mjs`, `packages/embed/train/train.py`, `test/finetune-served-text.test.mjs` | EM06 | Complete | 78ffad130add3007a7e1ba66699dbfdf938e4a76 — 60c36f3c0c1e5f9c1bb47418b381a703996a859e |
| EM10 | measure recall on the ranking that is served | bench | S | `src/index/map.mjs`, `src/commands/map.mjs`, `test/map-recall-served.test.mjs` | EM01 | Complete | 3056c4b349d8f1f59069e5ed2d1407c0853c852d |
| EM11 | report a substituted model and correct the guide | surfaces | S | `src/local/client.mjs`, `src/commands/local.mjs`, `docs/guides/retrieval.md`, `test/local-model-mismatch.test.mjs` | — | Complete | a7b9edad656c71485db1de45892cc1f89ff27ea6 |

### EM01 — record the commit-vector contract, the opt-in and the new bar

The owner settled D1, D2 and D3 (section 2). Write two records:

- **Package decision**, by hand in `docs/decisions/` under the next shipped number. It
  defines the opt-in (D1) and narrows ADR-131 ruling 2 and ADR-278: a manifest opt-in
  counts as an explicit request.
- **Repository decision**, with `simt decide`. It defines what is embedded for a commit,
  how files are credited, and the new bar (D2), and supersedes dev:ADR-224 ruling 1.

**Accept.** Both records are accepted and name what they supersede. The decision indexes
are regenerated. No code changes.

**Files.** `docs/decisions/`, `docs/dev-decisions/`, `docs/decisions-index.md`

**Verify.** `node bin/simt.mjs decide lint`, `node --test test/shipped-decisions.test.mjs`

### EM02 — add a plain-words stratum to the retrieval benchmark

Every mined prompt today is a commit message, so it shares vocabulary with the code. Add a
`plain-words` stratum whose prompts are rewordings, scored by reciprocal rank.

- The rewording is done outside the harness. The harness reads a fixed file of prompts and
  calls no model.
- The writer gets the commit message only, never paths or gold.
- A validator rejects a prompt that names a gold path, file name or identifier, and one
  that shares more than 30% of its words with the commit subject.
- Build a development panel for EM05 and a separate sealed panel for EM06. The sealed
  panel needs at least 350 tasks: with the spread seen here (about 0.20), that gives 80%
  power for a gain of 0.03.

**Accept.** The validator rejects one fixture for each rule. Existing strata and their
task ids are unchanged. The two panels share no commit, and the sealed panel shares none
with the 460-commit replay or the 126 reworded tasks.

**Files.** `packages/bench/src/plain-words.mjs`, `packages/bench/src/multitask-corpus.mjs`, `packages/bench/src/retrieval-contract.mjs`, `packages/bench/src/retrieval-ablation.mjs`, `test/bench-plain-words.test.mjs`

**Verify.** `node --test test/bench-plain-words.test.mjs test/bench-multitask-corpus.test.mjs test/retrieval-ablation.test.mjs`

### EM03 — store one vector per past commit

`simt index --embed` embeds each commit that `commit_fts` holds: subject, newline, body.
Use the raw text, not the tokenised form, and the same history window.

- Key each vector by commit SHA and encoder identity (dev:ADR-295). A new commit costs one
  inference; an unchanged history costs none.
- Drop vectors for commits that left the window or the branch.
- A reindex on any path adds missing commit vectors when a generation exists, as it does
  for changed files.
- Report commit coverage next to file coverage.

Expected cost: about 9 seconds for 2,002 commits on an M4 Max, and 3 MB of vectors.

**Accept.** A rebuild with no new commits runs no inference. Adding one commit adds one
vector. After a history rewrite no orphan remains. Changing the encoder replaces the whole
generation. Without `--embed` or a stored generation, nothing is embedded.

**Files.** `src/index/commit-vectors.mjs`, `src/index/encoder.mjs`, `src/index/persist.mjs`, `src/index/store.mjs`, `src/index/sqlite-read.mjs`, `test/index-commit-vectors.test.mjs`

**Verify.** `node --test test/index-commit-vectors.test.mjs test/embed-builtin.test.mjs test/index-commit-ir.test.mjs`

### EM04 — rank files by the past commits a prompt resembles

Add a `commit_dense` channel to `v3`, `v4` and `v5`. It runs only when embeddings are
requested. This is the method that was measured:

1. Take the cosine of the prompt with every stored commit, and express it as `z`, the
   distance from the scan's mean in standard deviations.
2. Keep the 30 closest commits. Weight each by `max(0, z)^4`, times the age decay and size
   penalty the keyword commit channel uses.
3. Score a file as 0.7 of its best commit plus 0.3 of its second best.
4. Fuse the top 40 files at weight 0.7, with the confidence multiplier capped at 1.25.

Share the crediting code with `commit-ir.mjs` instead of copying it. In `v5`, put the
channel in the history family. Training must see only commits older than its checkpoint
(dev:ADR-315).

Decide by measurement whether the existing file vector stays at weight 1.5 in `v3`. The
measured arms ran without it.

**Accept.** Without embeddings, all three modes return byte-identical rankings and the v3
freeze test passes. A staged history whose commit matches the prompt in meaning but shares
no words brings its file into the top 10. `--explain` names the commit behind each
credited file.

**Files.** `src/index/commit-dense.mjs`, `src/index/commit-ir.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `test/index-commit-dense.test.mjs`

**Verify.** `node --test test/index-commit-dense.test.mjs test/index-commit-ir.test.mjs test/index-dense-calibrated.test.mjs test/retrieval-v3-freeze.test.mjs test/index-training-parity.test.mjs`

### EM05 — hold severe losses under the cap

Compare a small, fixed set of guards on the development panel:

- keep the first result found without the channel unless its confidence clears a threshold,
  as `guardDenseTop1` does for file vectors;
- a lower weight, 0.35;
- both.

Backing off when the keyword match is strong is not a candidate by itself: at 0.4 it
changed nothing measurable. Freeze one guard and its constants before EM06.

**Accept.** On the development panel, at most 3% of commits have a severe loss, and the
plain-words gain is still at least 0.03. If no guard meets both, record the slice as
blocked with the figures. The repository decision from EM01 gains the chosen constants.

**Files.** `src/index/commit-dense.mjs`, `src/index/channels.mjs`, `src/index/map-v2.mjs`, `test/index-commit-dense-guard.test.mjs`

**Verify.** `node --test test/index-commit-dense-guard.test.mjs test/index-commit-dense.test.mjs test/retrieval-v3-freeze.test.mjs`

### EM06 — measure once on unseen tasks and decide go or no-go

Run the sealed panel once, in the real pipeline. Arms, for `v3`:

- without embeddings;
- the shipped file vector;
- commit vectors with the frozen guard;
- the no-model control: the keyword commit channel at the added weight.

Run commit vectors in `v4` and `v5` too, as report-only arms. Also record index time and
the added query latency.

**Go** needs all of these:

- the bar in D2 is met;
- commit vectors beat the no-model control on plain-words, with an interval above 0;
- commit vectors score higher on average than the shipped file vector.

If only the control passes, stop: the gain needs no embeddings, and reweighting the keyword
channel is the better change.

**Accept.** An evidence report states every arm, interval and severe-loss count, the
verdict, and per-repository results. The constants were frozen in a commit that predates
the run. Scratch data is deleted.

**Files.** `scripts/qualify-retrieval.mjs`, `docs/research/evidence/`

**Verify.** `node --test test/qualify-dense.test.mjs test/qualify-receipt.test.mjs`, `node bin/simt.mjs plan lint`

### EM07 — one opt-in reaches brief, the prompt hook and MCP

Read `local.embed.use` in one place and use it on every surface that ranks files. CLI and
MCP must agree (ADR-126).

- If the adapter or the vectors are missing, the run answers with the sparse ranking and
  says once why embeddings were not used. It never fails the prompt.
- The hook must stay inside its existing time limit. If the encoder is not ready in time,
  use the sparse ranking.
- Never contact a remote endpoint because of the opt-in alone.
- Document the key in the manifest reference and the retrieval guide, with the install
  size. `onnxruntime-node` took 293 MB on the machine measured.

**Accept.** In a staged consumer that opted in, `brief`, `map`, the hook and MCP `brief`
use the channel and agree on file order. With the key absent, each reads no vector. With
the adapter absent, each still answers. A remote endpoint is not contacted.

**Files.** `src/local/config.mjs`, `src/brief/assemble.mjs`, `src/brief/multi.mjs`, `src/commands/map.mjs`, `src/agenthooks/prompt.mjs`, `test/embed-opt-in.test.mjs`

**Verify.** `node --test test/embed-opt-in.test.mjs test/agenthooks.test.mjs test/mcp.test.mjs test/brief-multitask.test.mjs`, `node scripts/docs-commands.mjs --check`

### EM08 — replace the single file vector with file windows, if they earn it

Embed a file as up to 16 windows of about 800 characters, each prefixed with its path, and
score the file by its best window. Read up to 256 tokens per window. This raised the file
channel's own score from 0.22 to 0.34 on simt-echo and from 0.15 to 0.23 on simt-dev, but
its gain on top of commit vectors is unproven.

Measure on the development panel before changing the stored format.

**Accept.** Windows ship only if they add to commit vectors with an interval above 0 and
stay within the severe-loss cap. Index time and size are reported. Otherwise the slice
closes with the figures and no change, and states whether the single file vector should be
removed.

**Files.** `src/index/encoder.mjs`, `src/index/embed-build.mjs`, `src/index/vectors.mjs`, `src/index/vector-store.mjs`, `test/index-file-windows.test.mjs`

**Verify.** `node --test test/index-file-windows.test.mjs test/index-vector-matrix.test.mjs test/index-dense-calibrated.test.mjs`

### EM09 — fine-tune on the text the index embeds

Export training pairs with the same input functions the index uses:

- commit message to an earlier commit message that changed at least one of the same files;
- commit message to file text as indexed, read from before the commit.

The evaluator embeds the same text and ranks commits the way EM04 does. Keep the time
split, and keep both sides of a pair on the same side of it.

**Accept.** A test compares the exported text with the index's input for the same commit
and file, byte for byte. No evaluation commit appears in training, on either side of a
pair. One run on this repository reports the paired change against the bundled model,
whatever it is.

**Files.** `src/finetune/dataset.mjs`, `src/finetune/evaluate.mjs`, `packages/embed/train/train.py`, `test/finetune-served-text.test.mjs`

**Verify.** `node --test test/finetune-served-text.test.mjs test/finetune-export.test.mjs test/finetune-evaluate.test.mjs test/finetune-train.test.mjs`

### EM10 — measure recall on the ranking that is served

`measureRecall` ranks through the same function and options as `simt map` in the default
mode, with and without embeddings, and reports against the bar from EM01.

**Accept.** For one staged task, the files `--recall` scores are the files `simt map`
returns. The output names the retrieval mode. An arm that could not run is still reported
as unmeasured.

**Files.** `src/index/map.mjs`, `src/commands/map.mjs`, `test/map-recall-served.test.mjs`

**Verify.** `node --test test/map-recall-served.test.mjs test/map.test.mjs`

### EM11 — report a substituted model and correct the guide

- When an embedding response names a different model than the one configured,
  `simt local doctor` and `simt index --embed` print both names. It is a warning, because
  some servers answer with an alias of the same model.
- In the retrieval guide, correct where the package comes from and remove the statement
  that a vector depends on its batch.

**Accept.** A stub server that answers with another name produces the warning in both
commands, and one that answers with the configured name produces none. The guide matches
ADR-297 and the current inference code.

**Files.** `src/local/client.mjs`, `src/commands/local.mjs`, `docs/guides/retrieval.md`, `test/local-model-mismatch.test.mjs`

**Verify.** `node --test test/local-model-mismatch.test.mjs test/local.test.mjs`

## 5. Risks

| Risk | What limits it |
| --- | --- |
| The gain is this owner's commit style. | D3 adds other owners, and EM06 reports each repository. |
| Short or vague commit messages carry no signal. | EM06 reports results by history size and message length. A repository with no useful history keeps the sparse ranking. |
| Rewordings by a model are not real user prompts. | EM02 bounds word overlap. Real prompts, if an owner supplies them, are reported separately. |
| Most of the gain is recency, not meaning. | EM06 must beat the no-model control. |
| New files have no history. | The sparse channels still rank them; EM08 covers their content. |
