# Inspect retrieval, impact and repository policy

Run these commands from the receiving repository. Use paths and export names
from that repository. Prepare the local index before using retrieval v2 or v3 in
a prompt hook or MCP brief.

```sh
simt index
```

`simt index` builds the local v8 SQLite cache plus regenerable zero-copy binary
sidecars under `.simt/local/` (`lexical.bmw`, `lexical.delta`, `graph.csr`,
`hyper.csr`, `latent.svd`, `commit-graph.csr`), falling back transparently to
SQLite whenever a sidecar is missing or stale (`ADR-285`). `v3` remains the
default query mode (`ADR-289`, `ADR-291`), and `--retrieval v1`, `--retrieval v2`,
`--retrieval v3`, `--retrieval v4`, and `--retrieval v5` all run on the exact
same cache with zero rebuild required.

## Optional embeddings

Embeddings are off until a run asks for them. `local.embed.use: true` in `simt.json` asks on
every run, and `simt map --embed` asks for one (`simt rules why simt:ADR-341`). Configuring a
model is not a request: without one of the two, no run reads a stored vector or sends a query
embedding.

### Set it up

1. Install the `@simt-dev/embed` package beside simt-dev. It brings `onnxruntime-node`, which
   took 293 MB on disk on the machine measured; sizes differ by platform.
   If npm answers 404, the package is not published yet: declare a loopback server in step 2
   instead (see Models below).
2. Declare the model in `simt.json`:
   `"local": { "embed": { "mode": "builtin", "model": "simt-embed-v1-int8" } }`.
3. Build the vectors: `simt index --embed`. It embeds files and past commit messages. Run it
   again in a repository whose vectors predate commit vectors, or after changing the model.
4. Turn it on: `simt conf set local.embed.use true --yes`.

`simt map`, `simt brief`, the prompt hook and the MCP `brief` tool then rank with embeddings.
Commit the key to turn it on for everyone who works in the repository. Each machine needs the
package and its own vectors. Where something is missing, the run returns the ranking without
embeddings and says why (stderr, `notices` in JSON, `note` in MCP), so two machines can rank
the same tree differently. The prompt hook waits at most 3 seconds for the query embedding.
The opt-in never contacts a remote endpoint.

### What to expect

On 404 plain-words requests reworded from the commits of three open-source libraries,
embeddings raised the mean reciprocal rank of the first right file in `v3` by 0.034 (95%
interval 0.025 to 0.043), and 2.0% of commits had a severe loss (0.25 or more). The gain is
modest. It measures the file order of `simt map`, not whether an agent finishes more tasks,
and a repository with few or terse commit messages was not tested. A single-task packet lists
only the files a path or symbol in the task matches, when any does, so there embeddings
reorder those files and add none.

### Models

Two modes exist behind `local.embed`:

- `{"url": "http://127.0.0.1:11434/v1", "model": "nomic-embed-code"}` calls an
  OpenAI-compatible endpoint. Non-loopback URLs are refused without `--allow-remote`.
- `{"mode": "builtin", "model": "simt-embed-v1-int8"}` runs the bundled INT8 model
  in-process and opens no socket. The model comes in the `@simt-dev/embed` package, not
  in simt-dev itself (`ADR-297`). Without it, the channel is reported as unavailable
  (`simt local doctor` names the remedy) and no placeholder vector is written.

`simt index --embed` on a build that cannot provide the channel exits 1 and prints the
cause and the remedy. It does not write placeholder vectors or report success.

Run `simt index --embed` after changing an encoder. When an HTTP server changes
weights or preprocessing behind a stable model name, set `local.embed.revision`
to the new deployment revision before rebuilding. Dense search uses sparse
ranking until the query and stored vectors have a compatible encoder identity.

Builtin vectors cover at most 128 tokens (`tokenizer.json` `truncation`), so a long file is
represented by its first ~90 words. Each input is encoded on its own, so a file's vector
does not depend on which other files are embedded with it.

An HTTP server can answer with a model other than the one `local.embed.model` names.
`simt local doctor` and `simt index --embed` then warn with both names. The warning does
not change the exit status, because some servers answer under an alias of the same model.

## Brief a prompt with several tasks

Write a clause for each intended change. Include a path or symbol when you
know it, and state which files the change must leave alone. The following
example uses `source_path` for a file already tracked in the repository.

```sh
simt brief "Fix the calculation in $source_path and add a regression test for it"
simt brief "Fix the calculation in $source_path and add a regression test for it" --subtask 2
simt map --task "Find the calculation that applies the current rate" --explain
```

Use the numbered subtasks in the first packet to select a detailed brief.
Default retrieval (`v3`) combines commit-history FTS, repository-mined concept
expansion, post-retrieval QPP channel weighting, construct SDM (`invocations` and
`string_literals`), HITS authority walks, and bound symbol-scope line spans
(`path:L1-L2 sym`) on files longer than 200 lines. `map --explain` prints the
ranking channels, feedback expansion terms, and QPP diagnostics.

Optional `simt brief` flags work across modes:

- `--scopes`: emit bound symbol-scope line spans (`path:L1-L2 sym`) for files
  over 200 lines (enabled automatically by default under `v3`).
- `--nash`: enable Nash Social Welfare fair packing across subtasks and facets.
- `--seen <paths|ledger>`: down-weight unchanged items already delivered in a
  prior turn; edited files reset to full weight automatically.

Use `--retrieval v2` or `--retrieval v1` to restore v2 or legacy v1 ranking on
the same index, or `--retrieval v4` / `--retrieval v5` to opt into newer
retrieval modes. Prompt hooks default to `v3` when `"brief": {}` is configured
in `simt.json`, and honour `"brief": { "retrieval": "v5" | "v4" | "v3" | "v2" | "v1" }`
(plus `"brief": { "seen": true }` for session anti-redundancy). MCP `brief`,
`skills_brief`, and `impact` accept the same `retrieval` modes (`v1`–`v5`) with
CLI parity, and MCP `brief` accepts `scopes`, `nash`, and `seen` without
mutating any session ledger on disk.

## Opt into retrieval v4

`--retrieval v4` opts into margin-preserving calibrated log-odds fusion with
within-family correlation damping and an independent adoption guard, two-stage
candidate generation, confidence-gated selective query expansion, empirical-Bayes
hunk-aligned translation, hub-damped two-hop commit-graph walks, intent-aware
change-set grammar completion, a mode-isolated guarded monotone GAM ranker,
protected-head `xQuAD` diversification, recency-recalibrated conformal brief
sizing, precision-gated role projection, and exact leximin subtask packing on
top of the same v8 cache (`ADR-290`, `ADR-291`; `v5` replaces several of these
stages with hypergraph, spectral, phase-fusion, and residual-GAM upgrades
described below).

- **Reading `simt index` adoption output:** When the repository has enough
  untangled commit history, `simt index --json` trains mode-isolated `v4` and
  `v5` models from the same causal pass and reports `learning` adoption
  decisions (`calibration`, `ranker`, `conformal`). If the held-out bootstrap
  lower bound on `ΔMRR` is not positive or severe drops (`ΔRR <= -0.25`) exceed
  the adoption risk cap (`1.5%`), `ranker` records `adopted: false` (or
  `eta: 0`). Refusing a learned layer disables only that learned layer while
  keeping all deterministic retrieval channels active.
- **Reading `nats` in `map --explain`:** Under `--retrieval v4`,
  `simt map --task "..." --retrieval v4 --explain` prints each channel's
  calibrated log-odds contribution in `nats` (how much each channel moves the
  log-odds relative to the base rate) alongside per-feature GAM bin
  contributions when the ranker is adopted.
- **Reading `confidence` in `brief --json`:** Under `--retrieval v4`,
  `simt brief "..." --retrieval v4 --json` includes an additive `confidence`
  object whenever mode-matched `CORD` calibration clears its `holdoutTop1Ece <= 0.05`
  guard (`ADR-290`):
  - `setSize`: number of files clearing the split-conformal threshold
    `1 - tau` (`1-2` selects a deep packet with scope spans; `> 6` selects a
    breadth packet).
  - `alpha`: target miscoverage rate (default `0.1`).
  - `topProbability`: calibrated probability of the top-ranked file.

## Opt into retrieval v5

`--retrieval v5` builds on the same v8 cache and binary sidecars with no
rebuild required (`ADR-289`, `ADR-291`) and upgrades the opt-in pipeline over
`v4` with (`ADR-290`):

- **Directed, intent-gated hypergraph diffusion (`HyperCodeWalk`):** multi-hop
  walks across commits, shared symbols, directed documentation links (damped on
  code queries so planning docs do not hijack source hits), and change-grammar
  edges (`hyper.csr`).
- **Deterministic spectral latent bridging (`CodeLSA`):** intent-aware rank-64
  SVD latent matching plus morphological subword matching (`latent.svd`).
- **Cross-channel consensus-anchored expansion (`CCAE`):** channel-weight-scaled
  consensus expansion when lexical confidence is low, suppressed on exact-anchor,
  scoped, or high-margin lexical queries.
- **Query-length-conditioned key-concept distillation:** preserves path-stem
  filenames on short queries and softly down-weights low-signal prose on
  verbose prompts.
- **Margin-preserving 4-family rank-score energy fusion (`PhaseGraph`):**
  head-preserving rank-score fusion across four orthogonal evidence families
  (`F_lex`, `F_hist`, `F_sem`, `F_graph`) with intra-family pooling and
  margin-gated consensus so correlated channels do not double-count (`ADR-286`,
  `ADR-290`).
- **Mode-isolated guarded residual monotone GAM (`ResLambdaGAM`):**
  zero-initialized, margin-aware bounded residual adjustments with tiered
  shrinkage `η ∈ {0, 0.125, 0.25, 0.5, 0.75, 1.0}` (`ADR-287`, `ADR-290`). When
  the adoption guard selects `eta: 0` or `adopted: false`, only the learned
  residual layer is disabled while all deterministic `v5` channels and
  `PhaseGraph` fusion stay active.
- **Recency-recalibrated prediction-preserving top-1 calibration (`CORD`):**
  out-of-fold 7x7 IRLS margin-entropy calibration with unique-commit
  regime-shift gating, decoupled from GAM adoption (`ADR-286`, `ADR-290`).
- **Normalized CVaR worst-aspect diversification (`VRisker`):** tail
  diversification over ranks `4..20` with ranks `1..3` strictly locked.
- **Anchor-first packing and precision-gated role projection:** two-tier exact
  leximin subtask packing with anchor-first pre-pruning above 64 items plus
  precision-gated subtask role projection with inter-subtask hub deduplication
  (`ADR-288`, `ADR-290`).

### Reading `--explain` telemetry under `v5`

Run `simt map --task "..." --retrieval v5 --explain --json` and
`simt brief "..." --retrieval v5 --json` to inspect per-channel evidence and
confidence diagnostics:

- **`HyperCodeWalk` witnesses (`evidence[].channels.commit_walk.witness`):**
  returns `{ seed, steps: [{ kind, dst, via }] }`, where `kind` is `commit`,
  `symbol`, `doc_link`, or `grammar_virtual`.
- **`CodeLSA` bridge concepts (`evidence[].channels.code_lsa.bridgeTerms`):**
  lists up to the top-3 filtered latent concepts bridging the query vocabulary
  to a zero-lexical-overlap file.
- **`CCAE` consensus expansion (`feedback.ccaeAnchors`, `feedback.ccaeTerms`, `evidence[].channels.ccae`):**
  lists the cross-channel anchor files and expansion terms emitted when lexical
  confidence is low (suppressed on exact-anchor, scoped, or high-margin lexical
  queries).
- **`PhaseGraph` family consensus (`evidence[].familyConsensusCount`):** reports
  how many of the four orthogonal families (`F_lex`, `F_hist`, `F_sem`,
  `F_graph`) support each ranked entry, alongside per-channel `normScore`,
  `rankKernel`, `phi`, `family`, and `contrib` fields.
- **`ResLambdaGAM` residual and shrinkage (`evidence[].baseScore`, `residualDelta`, `eta`, `gamScore`, `gamContribs`):**
  present when the residual GAM is adopted, showing the adopted shrinkage
  `η ∈ {0, 0.125, 0.25, 0.5, 0.75, 1.0}` and bounded residual adjustment
  relative to `baseScore`.
- **`CORD` top-1 probability and query distillation (`confidence`, `feedback.queryDistillation`):**
  in `simt brief "..." --retrieval v5 --json`, `confidence` reports `setSize`,
  `alpha`, and `topProbability` when calibrated state clears its top-1 ECE
  guard (decoupled from GAM adoption so confidence reporting stays active even
  when `eta === 0`). On verbose prompts, `map --explain --json` also emits
  `feedback.queryDistillation`.

Run `simt rules why simt:ADR-NNN` (for example `simt rules why simt:ADR-285`
through `simt:ADR-291`) to inspect the rationale behind any cited retrieval decision.

## Trace a source edit and select tests

Use a qualified export to distinguish it from another export of the same
name. Set `source_path` to a tracked file and `export_name` to one of its exports.

```sh
simt impact "$source_path#$export_name" --json
simt impact --changed --json
simt gate --changed --precise
```

The impact report distinguishes observed callers, tests, historical co-change
and conceptual similarity. Its fallback field indicates where the query
needed file-level evidence. Gate precision is opt-in. Use
`simt gate --changed --conservative` to select the full file import closure.

## Read why a file is governed

```sh
simt why "$source_path" --json
simt why --changed
```

Read the current items and their witnesses before applying a ruling.
Historical items carry the commit that mentioned the decision.
`simt why "$source_path" --retrieval v1` returns the legacy path answer.

## Enforce an import direction

Add a local profile at `.simt/profiles/architecture.md` with this content.

```markdown
---
simt-id: architecture
simt-title: Architecture
simt-applies: always
simt-priority: hard
---

- Follow the dependency direction declared in simt.json. <!-- simt-check: import-direction -->
```

In `simt.json`, add an `architecture` declaration. The example below uses
application and storage paths. Substitute globs matching the receiving
repository's modules.

```json
{
  "architecture": {
    "layers": [
      { "id": "application", "paths": ["src/application/**"], "mayImport": ["storage"] },
      { "id": "storage", "paths": ["src/storage/**"], "mayImport": [] }
    ],
    "forbid": [
      {
        "from": "src/storage/**",
        "to": "src/application/**",
        "transitive": true,
        "reason": "Storage must work without the application"
      }
    ]
  }
}
```

```sh
simt sync --yes
simt check
simt check --changed
simt explain import-direction-violation
```

Run the full check after changing the policy. For code edits, `--changed`
limits source and graph findings to changed paths and direct import neighbors
while still validating the manifest and projected regions. A violation shows
the shortest dependency witness and includes the originating import location
when available.

Optional settings under `limits.graph` enable cycles, broken relative imports,
dead-export review, and fan-in or fan-out warnings. Use `cycles: true` or
`cycles: { "exclude": [...] }`, `brokenImports: true`, `deadExports: true`,
`maxFanIn` and `maxFanOut`. Dead-export review needs entrypoints in
`limits.graph.entrypoints` or package exports, plus sufficient language
binding coverage. Remove the policy or an individual setting to disable its
check. Run `simt explain <code>` with a code from the report to see the remedy.
