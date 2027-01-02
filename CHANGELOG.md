# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `/simt:icons` adds SIMT Icons by the repository's stack: `@simt-dev/web-ui` on the web, the `app.simt:app-icons` coordinate for Compose, and named SVG files elsewhere. It never edits a Gradle file.
- `/simt:design` also adds the SIMT library for the stack, and guides new interface by the installed specification. `/simt:adopt` offers SIMT Icons as a third add-on.
- `/simt:font` installs Simt Display and Simt Text, with one stylesheet that declares both, from a release that publishes them. An earlier release installs Simt Font as before, now with SemiBold at `font-weight: 600` where it has it (from 0.8.1).
- An update from Simt Font to the pair deletes nothing: the old files are named and stay in `.simt/addons.lock`.
- `/simt:font` installs WOFF2 webfonts from a release that publishes them for every face installed, and WOFF otherwise. An update from WOFF deletes nothing: the `.woff` files are named and stay in `.simt/addons.lock`.

### Changed

- `simt plan new --kind reviews` scaffolds a Waves table, as a plan does, so `simt plan add --wave` and `simt plan batch --wave` work on a new review. Existing documents are not changed. In a new review the tracker is now section 4.

### Removed

- Dependabot support (`ADR-342`). `simt init` no longer writes `.github/dependabot.yml`, `simt check` no longer offers it, and `simt init --json` has no `dependabot` key. A file an earlier version wrote is yours: no command changes or deletes it. A `dependabot` field in a record under `.simt/ecosystems/` is ignored.

## [0.18.0] — 2026-12-24

### Added

- `local.embed.use` in `simt.json` (`ADR-341`) asks every ranking run for embeddings: `simt map`, `simt brief`, the prompt hook and the MCP `brief` tool. `simt conf set local.embed.use true --yes` writes it, and the default is off. It covers the builtin model and loopback endpoints, never a remote one. The builtin model needs the `@simt-dev/embed` package, which npm does not serve at this release: until it does, use a loopback server. Where the model or the vectors are missing, or the encoder is too slow for the prompt hook's 3 seconds, the run returns the ranking without embeddings and says why once. In a single-task packet whose task matches files by path or symbol, embeddings reorder those files and add none.
- `simt index --embed` also embeds past commit messages, and ranking with embeddings scores files by the past commits a task resembles (`ADR-341`). On 404 plain-words requests reworded from commits of three open-source libraries, embeddings raised the mean reciprocal rank of the first right file in `v3` by 0.034 (95% interval 0.025 to 0.043), with a severe loss on 2.0% of commits. The first result found without embeddings keeps the lead. `index` reports how many commits have a vector beside the file coverage.
- `simt local doctor` and `simt index --embed` warn with both names when an embedding server answers as a model other than the configured one. The exit status does not change.
- A repository's decision records are found without a `decisions` declaration (`ADR-340`). The directory is the one conventional `docs/` or `doc/` path that holds records, and the profile follows the filenames: `ADR-NNN-title.md` reads as `simt`, `NNN-title.md` as `numbered`. Templates (`0000-*.md`) and files named by date (`2026-01-15-title.md`) are not records. A declared directory or profile is used as written. `simt conf show decisions` and `simt doctor` say whether each was declared, detected or defaulted.
- Three findings: `decision-source-ambiguous` and `decision-profile-ambiguous` (blocking), and `decision-file-unrecognized` (warning), for a file that looks like a record but that the profile cannot read.
- A `Postponed` tracker state (`ADR-338`), for a slice that still has to be done but has been deprioritized: `simt plan done <id> --state postponed --yes`. It is never returned as ready work, a slice that depends on it does not wait for it, it does not count as done in progress, and `simt plan archive` treats it as unfinished. A document whose unfinished rows are all postponed reads `postponed`. A repository that declares its own `states` list adds it itself, with `"role": "postponed"`.
- A `Planned` tracker state for research rows (`ADR-337`). `simt plan done M1 --state planned --plan "plan 7" --yes` closes a research milestone whose plan now exists: the row counts as complete (dependents become ready, progress counts it done), and the plan's repository path is written as its evidence, which `simt plan archive` keeps current when the plan moves. `--plan` takes `<word> <number>`, a name as `plan list` prints it, or a path. `simt plan lint` reports a Planned row that names no other tracked document (`planned-without-plan`) and a state used outside the kinds it is scoped to (`state-outside-kind`); `plan done` refuses Planned in a document that is not research. A state may carry an optional `kinds` list in the tracker template. A repository that sets nothing gets the state in research documents only; one that declares its own `states` list adds it itself.

### Changed

- Upgrading can raise findings where records were silently ignored before. A repository with records in two conventional directories now gets a blocking finding until `simt conf set decisions.dir <path> --yes` names one. One with both filename styles gets a blocking finding until `simt conf set decisions.profile <id> --yes` names one. Until then none of the ambiguous records are read.
- The built-in profiles read status from a `Status:` or `**Status:**` line, a `## Status` section or frontmatter, and accept `:`, `—`, `–` or `-` in a heading. Two status forms that disagree are a finding. A number padded past three digits is the same record, so `0001-title.md` is `ADR-001` (`ADR-340`).
- One unreadable record no longer refuses the others. `simt rules why`, `simt why` and the MCP `rules_why` tool answer and list the unread files in `incomplete`; `simt decide lint` and `simt check` still fail.
- `simt why <path>` exits 3 when the decision configuration is invalid or ambiguous. It used to leave the repository's records out without saying so.
- Shipped rule and agent instructions for reading a citation name the package source, `simt:`. No behaviour is invalidated. Adopted rule regions report stale until `simt sync --yes`.
- In a repository that already has file vectors, the first `simt index` after upgrading also embeds its commit history, even when no file changed.
- `simt map --recall` ranks through the function `simt map` uses and honours `--retrieval`. It reports mean reciprocal rank and the paired gain with its interval. Its JSON gains `retrieval`, `mrr`, `embedMrr`, `mrrDelta`, `mrrCi95` and `gainClearsBar`, and loses `embedAccepted`, which applied a 10-point recall bar that no longer decides anything.
- `simt finetune export` writes the text the index embeds: a commit message with an earlier message on the same files, and with each changed file as it was before the commit. The dataset schema is 2, so an earlier export is refused and has to be run again. `simt finetune evaluate` ranks past commits as `simt map` does, and its output no longer has `bar`.

### Fixed

- `simt rules why` and `simt rules show` read the repository they run in, from any of its directories, without `--root`. A local rule with a shipped rule's id is the one both answer with.
- Shipped rule text cites only records the package ships, so a repository's own record is no longer reported as restated by a shipped rule.
- Plans, reviews and research filed in the default `.simt/docs/` directories are found by `simt brief` when no index has been built, as they already were with one.
- `simt index` no longer stores tracked files the live reader refuses: `.env` files, `node_modules`, and everything under `.simt/` outside `.simt/docs/` (`ADR-339`). The text of a committed `.env` file was in the local search table. An index built by an earlier version keeps those rows until `simt index` runs again, which removes them. If a removed path held a package manifest, that run re-extracts every file, and stored vectors need `simt index --embed` again.
- `simt slice finish` reports the real reason when the gate refuses before running, such as a version pin that does not match, instead of failing with a `TypeError`.
- `simt watch` no longer reports a new directory as deleted on macOS versions that announce it with a rename event.

## [0.17.0] — 2026-12-15

### Added

- Lifecycle hooks for the plan and slice commands (`ADR-336`). `simt.json` declares gate names per event, just as for `gates.preCommit`: for example `"gates": {"postSliceStart": ["deps"], "commands": {"deps": "npm ci"}}`. There are fourteen events, a `pre-` and a `post-` for `slice start`, `slice finish`, `slice abandon`, `plan new`, `plan add`, `plan done` and `plan archive`. A pre hook's exit status answers whether the command may proceed. Pre hooks run in order and the first failure refuses the action before anything is written. A post hook runs once the action is done, never rolls it back, and a failure exits 1 with a rerun command, `simt hooks run <event> --slice <id>` or `--plan <document>`. `post-slice-start` runs inside the new worktree. A hook receives its context as `{slice.id}`-style placeholders in an argv command, as `SIMT_HOOK_*` environment variables, and as a JSON file named by `SIMT_HOOK_CONTEXT`. Hooks run only on `--yes`, and a preview lists them. `simt hooks status` lists the declared events and flags names that do not resolve. `simt check` and `simt conf` report a name that cannot run on a lifecycle event, and a placeholder the event does not define. A repository that declares nothing sees no change.
- A Claude Code plugin, `simt`, in the `simt-dev` marketplace at this repository's root (install with `/plugin marketplace add QuazarMedia/simt-dev`). `/simt:adopt` installs the latest simt-dev, pinned exactly, through the channel the git hooks look in: a devDependency where there is a `package.json`, otherwise the checksum-verified release binary in `.simt/bin`. It then runs `simt init --harness claude`. `/simt:design` and `/simt:font` are opt-in add-ons. They pin the current SIMT Design agent skill (plus token CSS for a web project) and the newest Simt Font webfonts, and record each file's sha256 in `.simt/addons.lock`. The plugin is not part of the npm tarball.
- `plans.archiveDirectory` (`ADR-332`): a repository that already keeps finished plans in a folder such as `docs/plans/completed/` names it with `simt conf set plans.archiveDirectory completed --yes`. `simt plan archive` then files documents there, and `plan list`, `plan status`, `plan next`, `plan lint` and `plan graph` count that folder, and no other, as closed. The value is one directory name: a separator, `.`, `..`, a dot-only name, a control or bidirectional character, an empty value or more than 64 characters is refused, and an archive destination that resolves outside the repository through a link is refused before anything is created. The default stays `archive`, so a repository that sets nothing sees no change.
- `simt plan archive` rewrites the Markdown links and exact repository paths that name the document it moves, re-bases the document's own relative links, and lists every change before `--yes` and again after it.
- `simt plan done` keeps a plan's or review's `Status:` line in step with its slice rows, in the same locked, journaled write as the row it changes.
- Tracker row ids may carry a dotted or dashed numeric tail (`X23.4`, `R17-11`); a leading, trailing, doubled or letter-adjacent separator is still refused.
- `simt plan archive`, `add`, `next`, `status` and `show` take a document as `plan list` prints it: with or without `.md`, or as a path.
- `simt doctor` reports the installation findings `simt check` fails on (version pin, region drift, gate placement, ecosystem records, packs, knowledge inputs, lock) and exits with the configuration code on any error-severity finding. It also reports a lease file or a slice status it cannot read, and `slice status` names the damaged file and how to set it aside.
- `simt gate` records each focused run in the evidence ledger, so status, commit-message claims and a slice's acceptance fallback see a passing focused run; the pre-push skip still asks for the full suite.

### Fixed

- `simt doctor --fix` no longer replaces the decision index with one missing rows when a decision source cannot be read: it reports the failed fix and leaves the index as it was (`ADR-317`).
- `simt check` reports a git failure as a blocking `git-unreadable` instead of a green pass, a directory that is not a repository as a non-blocking `check-unbuilt`, and a damaged lock as a blocking `lock-unreadable`. It reads the work-tree change set once from git's raw output, counts lines in every tracked file the exemptions skip, reads the file-length policy from one module, normalises a path argument and refuses a glob, and reads a check marker to its closing `-->`, only on a list item.
- A graph check names each tracked language it has no import extractor for, and each graph remedy names the manifest key it edits.
- `simt graph lint` fails a registry that contradicts itself or its skill bodies, reports a malformed registry as a registry error, counts a source as verified only when it was measured (`--strict` fails on an unmeasured one), and prints remedies that work. Skill frontmatter is read as the YAML it is.
- A generated region is recognised and written in CRLF in a CRLF file, and a region after a code fence that never closes is refused rather than appended.
- An unknown gate is reported under the name the manifest spells, with the nearest defined gate; profile keys are type-checked; and the workflow check no longer depends on whether `simt` is on the `PATH`.
- A pre-commit gate that runs in the working tree reuses a recorded pass only for the same working tree.
- `simt doctor` reports an unreadable root instead of crashing.
- `simt hooks install`'s refusal to take over another tool's hooks names that takeover as the repository owner's decision instead of offering a flag to force it.
- `simt slice start` lists only the unmet dependencies when it refuses, in the tracker's own spelling of each state.
- `simt plan lint` no longer warns about two lanes sharing a file when a dependency orders the pair, and a Depends-on cell resolves ids in other documents and ranges such as `U02–U16`.
- The file watcher treats an event that names the watched directory as that directory changing, and sweeps watches whose directory is gone.
- Every reindex path re-embeds the files it rewrites when the index holds vectors of the configured encoder, and an incremental reindex keeps doc-expansion terms the same as a cold build.
- The builtin embedder encodes each input alone, and the onnxruntime version is part of the encoder identity, so a change to either makes stored vectors a new generation.

### Changed

- `simt sync` plans the generated decision index with its other files (`ADR-318`): a record written by hand or merged in is listed by `sync --yes`, `--diff` and `--json` name the index, and `undo` restores it. A stale index is now drift, so `sync --check` and a preview exit 1 where they exited 0 before; `check` still treats it as advisory. Only an index that already exists is touched.
- `simt decide --yes` keeps the generated decision index current in the same journaled run (`ADR-317`): the new record's row is written with it, `simt undo` restores both, and `--json` gains `index`. Only an index that already exists is touched, so no repository gains a file, and a refresh that cannot be trusted is a note rather than a failed `decide`. Nobody has to run `simt rules decisions --yes` after filing a decision.
- A package decision can never supersede a repository decision (`ADR-310`): an edge from a shipped record to a repository record is rejected with the blocking finding `decision-authority-package-over-repository`, so a package upgrade cannot reverse a ruling a repository made. Only the repository may supersede the package.
- Shipped decisions are tool contracts (`ADR-305`): 102 implementation records (retrieval research, qualification, the bench corpus, the release pipeline, the repository's own suite) moved to `docs/dev-decisions`, a repository source declared as `dev` that does not ship, and four whole-superseded records were deleted. The shipped set drops from 297 to 195 records, and `simt rules why dev:ADR-NNN` still reads the moved ones in the source checkout.
- A status line states no ruling claim (`ADR-309`): the 29 status clauses that named a ruling are gone, `simt-supersedes` is the only record of a ruling-level move, and `simt rules why` no longer appends `(superseded by ADR-NNN)` to a ruling or prints a `partial` line. The per-ruling edge and the authority computation are unchanged; seven digest pins were re-pinned because the records those edges target changed.
- `simt help --all` groups the commands under the same capability domains as `simt help --json` and the `simt-commands` skill, in workflow order. It used to list them in the order they were added. `simt --help` and a group's own page (`simt help plan`) now list subcommands alphabetically, the reference lists the finetune steps in pipeline order (export, env, train, import, evaluate), and the descriptions of `--strict` and `--base` are whole again. Their second lines had ended up under other flags.
- `simt graph lint`, `plan lint`, `decide lint` and `conf lint` report findings in one shape (code, severity, subject, detail, remedy) with one exit table per command.
- `simt hooks status` exits 1 when a declared lifecycle hook names a gate that does not resolve.
- Retrieval (v4 and v5): the dense channel is weighted by its own cosine confidence; correlated history evidence is pooled by family behind a confident lexical leader; every limited ranking query has a total order and identical evidence ranks identically; `commit_ir` scores with SQLite's bm25; and the learned rankers, calibration and family weights are trained on the lists serving fuses and adopted only on pooled out-of-fold evidence. Stored learned state refits on the first run after upgrading.
- Faster ranking: term lookups are covered by the index, document lengths are stored, one query shares one read transaction, dense vectors are read once per build with a top-k heap, walk sidecars are decoded once, and v4/v5 expansion terms are scored from the BMW sidecar.

### Removed

- `simt docs commands` is no longer a command: every page it rendered described simt-dev itself, so in any other repository it only wrote pages about this tool. Its renderers left `src/` with it, so they no longer ship in the tarball, wheel or binary. simt-dev renders its own reference with `node scripts/docs-commands.mjs --yes` (`--check` fails on drift), and the shipped `simt-commands` skill drops the line. No adopting repository loses a capability.

## [0.16.0] — 2026-12-10

### Added

- Builtin embed mode: `local.embed: { "mode": "builtin", "model": "simt-embed-v1-int8" }` runs the bundled INT8 model in-process with no socket. It ships in the source checkout under `packages/embed`, is reported unavailable where the adapter is absent, and is not part of the published tarball (`ADR-292`).
- Full harness support for **Qoder**, **Pi** (`pi-coding-agent`), and **Mistral Vibe**:
  - Data-driven harness records (`harnesses/qoder.json`, `harnesses/pi.json`, `harnesses/vibe.json`) wired through rule projection, context loaders, hooks, payload extraction, post-tool lesson recall, MCP config, skills, subagents, and plugins.
  - Qoder per-rule projection (`.qoder/rules/*.md` with documented frontmatter), `settings.json` hooks and `mcpServers` (including HTTP transport), `.qoder/agents/*.md` subagents, `.qoder/skills`, and `.qoder-plugin/` packages.
  - Pi JS extension hooks (`.pi/extensions/simt-dev.js` for `tool_call`, `before_agent_start`, and `tool_result`, with `oldText`/`newText` and `edits[]` region guards), `.pi/mcp.json`, `.pi/skills`, and `pi-package` bundles.
  - Mistral Vibe TOML hooks (`.vibe/hooks.toml` with `pre_tool`, `pre_agent`, and `post_tool` delivery), `[[mcp_servers]]` TOML array-table install/status in `.vibe/config.toml`, `.vibe/agents/*.toml` subagents, `.vibe/skills`, and Agent Plugins 1.0 packages.
- Retrieval v4/v5 index, fusion, calibration, and packing upgrades (`x02`–`x15`):
  - `HyperCodeWalk` heterogeneous hypergraph diffusion (`src/index/hyper-csr.mjs`, `src/index/hyper-walk.mjs`).
  - `CodeLSA` rank-64 SPPMI-SVD semantic channel and morphological identifier bridge (`src/index/code-lsa.mjs`, `src/index/svd.mjs`, `src/index/morph.mjs`).
  - Length-conditioned query term distillation, CCAE expansion, and churn-damped `doc-expansion`.
  - Binary Block-Max WAND and BMMS BM25F lexical engine (`src/index/bmw-format.mjs`, `src/index/bmw-index.mjs`) and `SIMTCSR2` entity hashes, reverse edges, and conceptual neighbors (`src/index/csr-v2-sections.mjs`).
  - `PhaseGraph` DBSF rank-score energy fusion with 4-family consensus (`src/index/phase-fusion.mjs`), serve-parity leakage-free training pipeline (`src/index/training-channels.mjs`), `ResLambdaGAM` bounded residual MRR `LambdaLoss` + asymmetric `RiskLoss`, and smooth tiered shrinkage adoption guard (`src/index/ranker-guard.mjs`).
  - Out-of-fold margin-entropy top-1 calibration (`CORD`/`ZAEC`) & conformal sizing, `VRisker` CVaR risk-minimizing tail diversification (ranks 4..30), anchor-first two-tier exact leximin submodular packer, and precision-gated role projection with inter-subtask nugget deduplication.
- Typed `plans` configuration, external tracker templates, and lifecycle rulings (`ADR-279`, `ADR-280`): `simt.json` `plans` is validated against one shared key table with `simt conf`, templates resolve as built-in presets or repo-contained JSON data files, and the default tracker template adds optional `files`/`priority` columns and a `blocked` state role.
- Milestone research template (`ADR-302`): research directories declare `shape: "milestones"`, `plan new --kind research` scaffolds a milestone tracker (Milestone/Plan columns, Kind/Condition/Accept sections) by default, and each milestone owns a plan that breaks it into slices. `--slices` keeps the direct slice tracker for small research, `--milestones` forces the shape in any directory, and existing documents parse unchanged.
- Scaffolds carry the data the engine reads (`ADR-303`): slice sections prompt for **Accept.** criteria, **Files.** paths, and **Verify.** commands; the plan tracker scaffolds a Files column (and Reviewer when `plans.slice.reviewGate` is true); review directories declare `skeleton: "review"` and scaffold Verdict/reviewed-baseline front matter, a Priority column, and Observed/Change findings; `plan add` extends milestone and review tables with their own section vocabulary.
- Standalone static multi-language landing site under `landing/` for `dev.simt.app` (EN/FR/AR with RTL support, interactive SVG illustrations, and Cloudflare Workers static assets).
- A shipped decision record that states a ruling was superseded, narrowed or withdrawn must name a record the package ships; a test sweeps every shipped status line and fails the gate when a claim names nothing, names another source, or names a record the package does not carry (`ADR-307`).

### Changed

- Document directories resolve without configuration (`ADR-304`): a tracker directory entry may omit `path`; the compiler adopts an existing `docs/<kind>` directory, then `doc/<kind>`, and otherwise derives `.simt/docs/<kind>` from the kind. The `.simt/docs/` namespace is reserved for tracked content, so document kinds cannot collide with runtime names. A repository files elsewhere by declaring `plans.directories` in `simt.json`; declared paths win. Everything under `.simt/docs/` is repository content and the rest of `.simt/` is runtime: the PR body, brief, fingerprint cache and decision memory share that one boundary, and plan writes stay journaled for `simt undo` in the default layout.
- `agents/simt-agent.md` gives explicit precedence to `simt` commands (`plan status`, `plan list`, `plan next`, `why`) over raw file searches when `simt` directly answers the question (`simt.lock.json` updated to match).
- `docs/research/0004`–`0008` status lines updated to reflect current plan completion state.
- The shipped decision set grew from 196 to 205 records (`ADR-307`): `ADR-058`, `ADR-097`, `ADR-098`, `ADR-099`, `ADR-117`, `ADR-199`, `ADR-225`, `ADR-237` and `ADR-252` ship again, so every record a shipped status names can be read by someone who has only the package. The five statuses that stated a change with no id name it again, and `ADR-306` ruling 3 is superseded by `ADR-307`.
- A status claim that names no target is a blocking `DECISION-AUTHORITY-MISSING-TARGET` finding in every source, not only in the package (`ADR-307`). The parser keeps the targetless form so the finding is visible rather than dropped.

### Fixed

- The embed package test warms the npm cache from `packages/embed` before its `--offline` installs. The root `npm ci` does not reach that package, so a cold runner had no `onnxruntime-node` cached and the 0.16.0 tag failed with `ENOTCACHED`.
- `publish.yml` skips `@simt-dev/embed` with a notice while the package does not exist on npm. Trusted publishing cannot create a package, so the first publish is an owner action with a token; the release no longer fails on that 404.
- The slice brief reads the acceptance spelling the scaffolds write: `parseSliceSection` accepts `**Accept.**` and `Accept:` alongside `**Acceptance.**`, so the SLICE CONTRACT acceptance line is no longer empty for scaffolded slices (`ADR-303`).
- Retrieval v4/v5 fixes: decoupled the GAM fallback cliff, isolated R09 preload, wired qualification suite v5, and broke a circular `V4_METADATA` initialization.
- Git test fixtures (`test/fixture.mjs`, `test/isolate.mjs`) strip inherited `GIT_DIR`/`GIT_WORK_TREE` selectors and require `ensureGit` to create repository-local ownership rather than adopting an ancestor repository (`ADR-031`).
- Builtin embeddings: `[CLS]`/`[SEP]` resolved as the ids of the tokens named "101"/"102", accented text tokenized to `[UNK]`, an unavailable adapter stored zero vectors the cache accepted as answers, `simt local doctor` reported builtin mode as an unreachable server, and `map --recall` reported an empty dense arm as a +0.0 delta (`ADR-292`). `simt index --embed` now exits 1 with the cause and a remedy when the builtin model cannot load, and a model name this build does not bundle is named as such rather than reported as a missing adapter.

## [0.15.0] — 2026-11-29

Retrieval v4 lands as an opt-in channel with v3 retained as the default (ADR-274 to
ADR-278): a two-stage candidate pool and channel registry, calibrated log-odds fusion
across channels (including an optional local dense channel), a guarded glass-box monotone
ranker, and a leakage-safe self-supervised training set. The brief sizes itself with
conformal prediction sets and packs evidence with an exact knapsack. `@simt-dev/bench`
gains paired v3-vs-v4 qualification with non-inferiority gates, `simt plan list` surfaces
every plan, research and review document, and the release classifier no longer misreads a
tagged HEAD as an empty self-diff.

### Added

- Retrieval v4, opt-in (`--retrieval v4`); v3 remains the default (ADR-278). A two-stage candidate pool and channel registry feed graded selective query expansion; channels fuse through calibrated log-odds with an optional local dense channel, and a guarded glass-box monotone ranker plus protected-head xQuAD diversification order the result over a leakage-safe self-supervised training set.
- v4 index channels: a CSR bipartite commit click-graph walk, a hunk-aligned IBM Model 1 statistical translation channel, mined change-set grammar with setCompletion, deterministic key-concept query term weighting, and `history_terms` / `anchor_terms` doc expansion fields.
- v4 performance: the entity directory is served from SQLite with exact MaxScore BM25F pruning, a typed-array CSR graph snapshot hydrates lazily, and learned artefacts keep a canonical ordering across v8.
- The brief projects composite subtasks through the v4 ranker and change grammar, sizes itself with conformal prediction sets, and packs evidence with an exact leximin / Nash-welfare DP knapsack.
- `@simt-dev/bench`: pinned v4 held-out, masked, verbose and composite strata; BH non-inferiority gates with a per-task regression ledger; a reproducible failure-forensics command; and the completed paired v3-vs-v4 qualification and scale report.
- `simt plan list` lists every active plan, research and review across configured directories, including documents without tracker rows; archives are counted by default (`--all`, `--archived`), with text and JSON output. `simt plan next` and `plan done` gain a `--doc` flag.

### Changed

- `@simt-dev/bench` reaches its core modules through exact `simt-dev/src/...` exports; the six modules it imports are now declared in the core `exports` map.

### Fixed

- The release classifier resolved a tagged HEAD with `git describe HEAD`, an empty self-diff that read a full release as content-only; it now steps back to the previous tag.
- The focused pre-push gate proved a `node --test` run by its parsed test results rather than file-name mentions, so a run that executed is no longer reported unproven.
- CI runs the suite on the newest 24.x instead of the v24.0.0 floor pin, whose ExperimentalWarnings corrupted `--json` output (ADR-271).
- Concurrent index builders no longer race on a shared temp file: the CSR and commit-graph snapshot writers named their temp file by `process.pid` alone, so two `reindex` builders in one process wrote to the same path and the second rename failed with ENOENT; each now uses a per-write unique suffix.
- The `doc` flag (plan next|done) is now described in `--help`; the parser accepted it but `--all` never documented it, which the help-mirror test caught.

## [0.14.0] — 2026-11-29

Retrieval v3 becomes the default: a field-weighted SQLite index with calibrated
fusion, a repository-mined concept map for zero-overlap queries, and 50k-file scale
qualification (ADR-263 to ADR-268). The brief decomposes a task into scoped clauses
and subtasks and packs evidence by marginal utility per byte. Repository decision
authority lands: source-qualified ADRs persisted in SQLite, wired into brief, impact
and the MCP surface (ADR-269, ADR-270). MCP servers are declared like skills and
installed per harness, the release fast lane classifies content-only releases, and
`publish.yml` ships npm with trusted publishing.

### Added

- Retrieval v3, now the default (ADR-268): field-weighted SQLite retrieval with per-field BM25F normalization and whole-identifier tokenization, a bilingual PPMI concept map mined from the repository for zero-overlap queries (ADR-263), a v7 commit-history IR FTS5 channel, QPP-weighted adaptive fusion (ADR-264), precomputed HITS hub/authority scores with intent-aware walks (ADR-265), and an SDM bigram reranker. `--retrieval v1|v2|v3` selects the channel, and the opt-in upgrade path rolls back to v2 without a rebuild (ADR-267).
- The brief's scoped decomposition (ADR-266): a prompt is decomposed into scoped clauses with planned intent and task dependencies, anchors bound to individual subtasks, and guards and excluded targets extracted. Composite packets assemble with fair budget accounting and a round-robin subtask floor; evidence is packed by marginal utility per byte and rendered compact with tags. `--seen <session>` gives deterministic anti-redundancy, and line-scoped spans overlay the live worktree.
- `@simt-dev/bench` grows its qualification suite: a stratified retrieval corpus, grading of retrieval, coverage and impact, deterministic ablations with v2/v3 arms and promotion gates, a map-phase profiler, v3 adversarial strata, and the 50k-candidate scale suite with isolated incremental-index timings.
- `simt impact` traces dependents of a bound export, reports change-set evidence on the CLI and over MCP, joins code changes with knowledge evidence, and gains `--only <section>` and `--max-hops` to bound the answer. `simt why` materializes current governance facts and explains them with typed witness paths.
- The gate selects tests from bound diff hunks, and the focused pre-push run answers what a push carries: at or below `gates.prePushFocusedCommits` it runs the focused set (ADR-258), a failed run records the failing test ids, and a test-only push re-runs exactly those (ADR-259).
- `simt check` enforces repository import direction, adds opt-in structural graph invariants, and reuses staged line counts with checks scoped to the changed files.
- MCP servers are declared like skills (Plan 0009): `graph/mcp.json` is the registry, the brief's MCP section lists them in the packet, `simt mcp status` renders the dialect table with entry-level drift, and `simt mcp install` merges the configuration per harness — opencode in the V2 shape it reads, copilot in the VS Code editor-managed shape — pinning absolute node and script paths.
- The release fast lane (Plan 0008, ADR-260): a tag push is classified as content-only or full from the diff since the previous tag. A content-only release publishes npm and PyPI but skips the three binary builds and the formula sync, which lag stated rather than hidden; the Actions variable `SIMT_RELEASE_KIND=full` forces a full release.
- Repository decision authority (Plan 0012): the decision catalog is source-qualified and explicitly superseded (ADR-269), repository decision configuration is typed data validated against the sources (ADR-270), and the source-aware authority persists in SQLite. The source-qualified rule and why surfaces are exposed, the authority is wired into brief and impact, diagnostics and projected rules read it, and the MCP surface serves decision resources with a repo-aware `rules_why`.
- The generic stack support expands (ADR-262): the root threads through every non-MCP harness view, and `mcpconfig` install and status see repo-local harness records.
- `simt plan list` lists active Markdown plans, research, and reviews across configured directories, including documents without tracker rows. Archives are counted by default; `--all` includes them and `--archived` lists only them, with text and JSON output.
- The `harness-records` skill ships and is registered.

### Changed

- `publish.yml` publishes npm with trusted publishing: `npm publish` against the `release` GitHub environment replaces `npm stage publish` and the 2FA approval step, and the `NPM_TOKEN` repository secret is removed.
- The `simt` tagline names what the tool is now, and the command reference names only commands that exist.
- Plans 0008 through 0012 are archived complete.

### Fixed

- The opencode MCP entry renders in the V2 shape opencode reads, and copilot entries render in the VS Code editor-managed shape; a cursor agent-hook allow now answers with the explicit decision document.
- `simt impact --json` keeps stdout to one document when a workspace sibling fails, and the index falls back to the slow snapshot when the git-index stamp is unsafe.
- npm 12's object shape for `pack --json` is accepted by the retrieval tests, and the four modules the bench package deep-imports are exported from the core.

## [0.13.0] — 2026-11-22

Plan 0006's local work and knowledge flow is complete (WK06–WK15): the scoped impact
graph, selected verification with recorded receipts, cited brief packets, and export and
import of committed citations. The Studio ships its live operations, evidence, context and
steering rooms, qualified from a packed install, and the skills brief retires its flags for
the packet's `--only` view (ADR-226).

### Added

- Plan 0006's local work and knowledge flow is complete (WK06–WK15): the shipped `docs/guides/local-work.md` takes a packed install from one scope and its first cited answer through impact, selected verification and a recorded receipt. Two self-contained fixtures and two opted-in repository trials cover the handbook and mixed documentation/recipe shapes, with the commands, measurements, privacy boundary and rollback recorded in `docs/reference/local-work-qualification.md`.
- `simt knowledge impact --changed --scope <id>` turns a repository diff into the scoped impact graph, including rename old/new paths, stale derived outputs, and proposed and unknown edges kept distinct.
- `simt verify select (--changed | --staged) --scope <id>` plans typed document, link, source-support, generator and procedure checks from the diff, and names every unmapped path. `simt verify run --changed --scope <id> [--yes]` runs the configured local validators and records revision- and input-bound evidence, while `simt verify status --changed --scope <id>` reports the closure and accepts manual attestations.
- `simt brief "<task>" --scope <id>` builds a small cited packet from a local knowledge scope, with follow-up commands for the source, check or receipt it names.
- Version 3 work scopes can declare a `tracker`; `simt work schedule --scope <id> [--public]` reads plan, Markdown item, Markdown table or JSON trackers, `simt work handoff --scope <id> --task <id>` builds a local resume capsule, and `simt work resume --input <file> [--scope <id>]` revalidates it against current evidence. `--public` omits a private tracker.
- `simt knowledge export --scope <id>` exports committed citations only under the scope's approved `share` paths, withholding private tracker paths and ignored sources. `simt knowledge import --input <file> --scope <id>` validates a version 1 catalogue as data and preserves unsupported edges as unknown.
- `simt knowledge debt --scope <id>` and `simt work graduate --scope <id>` derive bounded maintenance and graduation proposals from current scoped evidence, without writing policy, knowledge or tasks.
- The Studio's live operations rooms: **Pulse** tails the event log over an authenticated SSE route, with a bounded replay, ULIDs, a resync signal on rotation, and gate-bracket pairing; **Board** renders plan lanes with dependency edges, `plan next` highlighting, worktree and lease chips.
- The Studio's evidence and knowledge rooms: **Custody** groups ledger runs by tree and keeps current, stale, failed and v1 local-only links distinct, with a claim check and gate catalog; **Constellation** draws the corpus graph deterministically with its table twin and why/rank panels; **Harness wall** joins harness detection and hook status, adding live policy decisions.
- The Studio's context and command rooms: **Budget** draws a byte-proportional token treemap and the session rules/file-reads/tool-output split, refusing remote paths before reading them; **Helm** derives a read-only command palette and argument forms from the CLI spec, with writers refused before a handler runs.
- The Studio's steering and measurement rooms: **Control** previews a fixed writer allowlist and applies only the digest the reader saw, with undo from the same journal; **Library** serves lessons and the skill catalog with search and a reading pane; **Bench** serves reports, replay, calibration and two-arm comparisons, naming failing tasks and an absent optional package.

### Changed

- `simt brief --only <section>` now accepts every section the packet knows, not only `skills`, and assembly runs only the work a collected section consumes. `simt skills brief` and its `skills select` alias render that same skills view instead of a second packer (ADR-226).
- MCP `brief` and `skills_brief` in an unindexed repository now return an error whose remedy is `run: simt index`, instead of returning a registry-only packet under the same name; `skills_brief` returns the brief document with `only` applied, not a second schema (ADR-226). The command and its `skills select` alias also use the packet's 2,048-byte default, down from 20,480, and no longer inline bodies; `--budget 0` or `--all` still asks for the whole view.
- `simt map --recall` names the tree it measured in both text and JSON: the HEAD commit, indexed file count, and whether the worktree had uncommitted changes.
- Studio read routes are measured together: `statusSnapshot` resolves HEAD and its tree with one `git rev-parse`, every GET route has a recorded latency, and the suite holds reads to a 75 ms ceiling with a 200 ms gate ceiling.
- The Studio is qualified from a packed install, not only the checkout: `test/studio-release.test.mjs` opens both fixture shapes through the installed binary, completes a guarded setup/undo round-trip, and records the loopback request set and the optional surface row.
- Publish, publish-channels and qualify workflow job display names now state the action each job takes; their ids and dependency wiring are unchanged.
- The Studio qualification transcripts now state that the manual keyboard and contrast walkthrough is excluded, rather than claiming the automated suite performed it.

### Removed

- `simt skills brief --skill <name>` and `--plan` are withdrawn (ADR-226). `--skill` no longer forces a skill and `--plan` no longer switches bodies to a fetch list; the packet's `--only skills` view selects from task text and paths, and a script passing either flag now gets a usage error. Use `simt skills find` to discover a skill and `simt skills show <name>` to read its body.

### Fixed

- `simt map --recall` reports the shipped default ranking's recall rather than an accepted embedding arm's figure, explains that the embedding bar is a release gate rather than a switch, and keeps `--embed` off in both branches for the stated reason.
- Skill frontmatter descriptions containing a package name and colon are quoted, so strict YAML loaders no longer reject the descriptions as nested mappings; the registry's recorded bytes and digest match the body again.
- Index readers now use the writer's five-second busy timeout, so a transient rebuild no longer surfaces as `INDEX_BUSY` from `brief` or `skills_brief`; contention beyond the bound still reports the existing error and remedy.
- The installed local-work trials fixed scoped ranking and citation reopening on existing repositories, a crash on Python package imports during impact, and an unjournaled setup ignore edit that undo now restores. Both trials reach every labelled source in the top five.
- The Studio's control form and library shelves are restored after ST14, Bench uses native progress bars and the shared card/table styles, and unused room hooks and selectors are gone. The readable styles stay under the 120 KB asset budget.
- The Library reading pane reads the skill route's top-level metadata, so a real skill no longer appears as `skill` at `0 B`.
- Narrow Studio layouts keep their content readable: the Gate brackets table has a labelled horizontal scroll region with a minimum column width, Custody run links stack into one column below 48rem, and the horizontal room bar keeps its content height while main takes the remaining viewport.
- A corrupt index is named as corrupt rather than reported as empty, and a skills-only brief no longer starts federation or collects sections it drops.
- The full test suite no longer starts a Studio server or opens a browser through the spec-writes tier; the long-lived `studio` row is skipped with its reason.

## [0.12.0] — 2026-11-21

The local dashboard arrives (`simt studio`), the release acceptance matrix becomes one
inventory, and `@simt-dev/bench` ships as its own package, staged beside the core. The
knowledge doors query a scoped corpus directly, `simt slice finish` lands the merged
commit, and the production-readiness review closes at PR38.

### Added

- `simt init --follow-source` records `projection.follows: "source"`: a repository that runs simt-dev from a live source checkout (a sibling clone selected by `SIMT_DEV_BIN`, or `npm link`) no longer carries a release pin, so a version bump or an unrelated commit in the checkout does not make it stale. `check`, the hook dispatcher, `sync`, `upgrade` and `compare` read the declaration, and `--no-follow-source` returns the repository to a release pin (ADR-200).
- `simt studio [--port <n>] [--no-open]`: the local dashboard, served over one loopback socket guarded by a one-time token and opened only when invoked. The API bridge serves the doors' own objects, the Overview snapshot names every defect, and the shell is one design system with zero external assets. None of it writes to the repository (st01–st04, ADR-212).
- The release acceptance matrix is one inventory (ADR-214): the reproducible commands, targets, bounds and failure behaviour of a release, with the measurable startup, index and hook limits declared before data, and every unsupported combination carrying its reason and a supported exit or remedy. `docs/reference/acceptance.md` renders from the same data module (PR37).
- The knowledge doors query the repository directly: `why` and `rank` accept `--scope <id>` against the scoped corpus with `--where` narrowing, and citations carry dates (WK05).
- `@simt-dev/bench` is staged with the core as its own stage and verified by installing the pair into an empty prefix; a tag predating the pair skips bench verification.
- Two installed-consumer guards on the package surface: every exact deep export the bench uses is imported through an installed core rather than string-matched against the exports map, and the retired PR32 bindings are asserted absent from the shipped file set.

### Changed

- A follows-source manifest carries `{ follows: "source" }` instead of `projection.simtDevSha` and `projection.version`; converting one drops the stale pair on the next `init` or `sync`. The generated region is still checked and re-rendered by `sync --yes` when the rule text changes.
- The `simt-dev/src/*` wildcard is gone. The optional bench's 39 exact deep imports remain as a migration list, while the retired variant writer, test-only retry schedule simulator and exported job-state helper are removed from the shipped surface (PR32).
- Focused gate output renders from the same structured reader as the runner parsers, so TAP, Vitest/Jest, JUnit, Go and Cargo agree on pass/fail/skip counts; a report file is compacted too, and an unrecognised log carries `compact: "unavailable"` with its raw text. The index and workspace projection share one package-marker table, so nested Gradle, Maven and Mix ownership agrees between attribution, ranking and the gate (PR33).
- Legacy formats have one owner and an explicit inventory (ADR-213): the manifest, lock, markers, state paths, lease schema, ledger records and journal sets each name the module that reads both spellings and the evidence for keeping them. The lock locator is shared by the frozen check, plan and variant fold, and the disposable `.simt/check.json` cache is retired in favour of `run check` (PR34).
- `run()` resolves the same aliases and group defaults as the CLI, returns a thrown handler's failure as data with its exit code, remedy and domain code, and the CLI preserves those values instead of flattening every throw to exit 1. The generated own-repository workflow now says the repository adopts itself and names the findings that keep `simt check` red, rather than claiming it never did (PR35).
- The suite is reproducible from a relocated shallow checkout: host Git identity, signing and injected config are removed, npm packing uses its own cache and config, test concurrency is fixed at four, and CI no longer asks for full history. The incremental-index wall-clock budget moves out of the correctness test into `scripts/bench-index.mjs`, and the SEA build has an explicit `SIMT_SEA_CACHE`. `npm run qualify:offline` and `npm run qualify:artifacts` separate the offline gate from wheel, SEA and built-binary qualification, with a manual workflow across the supported matrix (PR36).
- An inline agent-hook override binds to the invocation that carries it: the `SIMT_ALLOW` a command carries is its own override, not the ambient one (PR38).
- `simt slice finish` now runs the declared gates and commits the staged work on the slice branch — or, when nothing is staged, lands the commit already on its branch — records the SHA in the main checkout's tracker, merges the branch into main, and removes the worktree and its branch; a kept worktree is named in its output (ADR-209, ADR-210).
- `simt brief` reports the mandatory proof units it selected, and a matched-0 caution survives a trimmed packet; `simt map` decides `matched` from the resolver score, names the no-match basis `unmatched`, and a body hit is context rather than the graph hub.
- Dry-run refusals are reported in JSON: a missing worktree and staged work after a committed slice both name their reason under `--json`.
- One containment check judges published claims, and a tree-wide skill path is no longer evidence for one named file.

## [0.11.0] — 2026-11-20

Plan 0004's modules are now reachable from both surfaces. Where 0.10.0 shipped the work layer as
library code with one wired command, every module in the layer answers through a command, and the
read-only doors a client needs are also MCP tools calling the same fact functions. On top of that,
the production-readiness review (PR01–PR22) repairs the gates, the tracker and the CI generation,
and the work and knowledge adoption waves (WK01–WK04) add the setup preview, the scoped corpus and
the native source lineage.

### Added

- Doors for every Plan 0004 module: `work inspect`, `schedule`, `handoff`, `resume`, `graduate`, `packet`; `knowledge why`, `rank`, `impact`, `derivations`, `debt`, `sections`, `export`, `import`; `verify plan`, `select`, `status`, `contracts`, `documents`, `procedures`; `action status`, `review`; `adapter check`; `lessons discover`; `index overlay`; and `evidence validate`. Each takes a JSON document with `--input` and returns the module's own facts (ADR-194).
- The bench doors `bench replay`, `calibrate`, `compat`, `corpus` and `world`, reached through the optional bench package rather than imported by `src/`.
- Nine MCP tools — `action_review`, `adapter_check`, `verify_contracts`, `verify_documents`, `verify_procedures`, `lessons_discover`, `work_packet`, `index_overlay` and `evidence_validate` — calling the same fact function as their command, so the transport and the terminal cannot answer differently (ADR-035).
- `simt index --open` reports the cache's counts and staleness without rebuilding it, and `--search <task>` / `--rank <task>` answer from it with `--limit`.
- `simt lease` names the enforcement it can actually claim (advisory across hosts) beside the race it leaves.
- `simt knowledge why --as-of <date> --known-at <date>` answers from the claims applicable at that time rather than the current ones.
- `packages/bench/src` ships in the package `files`, so an installed bench has its sources; a test fails when a runtime import is missing from `files`.
- `simt work setup --scope <id> --path <dir>`: declare one work scope in the manifest, previewed before it writes — local configuration, scopes and inspection, with the work schema versioned and validated (WK01–WK02, ADR-199).
- A scoped corpus built from the repository's existing files is what the knowledge doors read; a heading-less unit is cited by its file (WK03).
- Claims and source lineage reuse the document's native metadata, and a metadata sidecar reads with its document rather than as one (WK04).
- Configurable focused runners: nested and mixed-stack repositories resolve their own runners, with SEA, uv and Poetry launchers (PR11), and polyglot repositories get scoped gate ids that cannot collide across stacks (PR12).
- Reproducible CI generation with an explicit provider contract: the workflow provisions its own manager with pinned actions, and the repository's declared pre-push gates run in the workflow (PR17).
- `simt brief` carries the knowledge pointer, and `simt check` validates the inputs the knowledge doors read.
- A zero-install unused-imports detector names an unread import, a guard test holds the tree clean, and `npm run lint:imports` repairs it; the 678 it found are gone.

### Changed

- `docs/reference/mcp.md` lists all 32 tools and a test holds it to the registry; the module reference and the agent playbook name the new doors.
- `simt init` previews and refusals are side-effect free: a preview writes nothing, and the CI plan stays in the payload (PR01).
- Manifest and gate configuration are validated at the boundary, and an unknown manifest key is non-blocking in both check commands (PR02).
- The pre-push gate runs on the revisions being pushed, not the dirty tree (PR03, ADR-197).
- Gate evidence is bound to the inputs it ran on and its outcome, so a recorded pass names the tree it ran on (PR04, ADR-197).
- Multi-file writes are recoverable and race-aware, and `undo` restores every journaled effect and reports the outcome (PR07–PR08).
- A canonical repository context sets config precedence, and repository-local ecosystem records are validated and applied (PR09–PR10).
- The strict gate verdict is opted into; test-selection gaps, renames and deletions are reported with actual test outcomes (PR13, ADR-198).
- The tracker writes under a lock, a failed write names the SHA it could not record, and evidence is validated (PR18, ADR-197).
- Frozen projection and upgrades agree on the applied state: an upgrade moves the version pin with the rules (PR16).
- Projected rules and adoption reports are actionable in the consuming repository (PR15).
- Knowledge is validated with the same readers its commands use, and document-driven verification rejects malformed input (PR19–PR20).
- MCP reads are separated from cache writes and process execution, framing is bounded, and response contracts are consistent (PR21–PR22).

### Fixed

- Three defects the audit found in the work layer: an applied bundle is re-digested, a write with no path is refused, and the payload is bounded.
- A mediation returns its `reason` key on every branch, so a refusal without a reason no longer reads as an empty one.
- A missing numeric bound in an impact query was read as zero rather than unbounded.
- The audit sweep repaired the index (stale trigram rows on reindex, a quote in an FTS term, a corrupt overlay told from an empty one), the MCP surface (request-id comparison, a schema with `required` and no `type`, a cursor past the list, a failed import reporting success), the hooks (secret scanning judged consecutive lines together, a failed alias lookup failed open, a wrapped push with no git fact), and recovery (undo restored through a temp file and rename, a failed slice start left a lease behind).
- Six modules and seven test suites are split at their boundaries to stay under the line ceiling, and the knowledge impact text renders without crashing.


## [0.10.0] — 2026-11-03

Plan 0004's work layer ships mostly as library modules. Every module is reachable from `src/`,
states its ruling in a comment, and opens no socket; one of them is wired to a command, and the
rest are in-process surface the suite exercises, which this release does not present as CLI
behaviour.

### Added

- `simt agent-hooks explain`: one harness payload in, the effect class, resource set, operation identity and the mediation the boundary may claim out, read through the same adapter and policy table the hook uses (ADR-190).
- Remote-action contracts under `src/actions/`: a target identified by namespace and incarnation (ADR-167), a semantic delta that never guesses a masked field (ADR-168), authorization held against the intent rather than its rendering (ADR-169), a journal written before dispatch with cancellation left unknown (ADR-170), reconcile-before-retry with no invented idempotency (ADR-171), a pass as a stable read-back that names its target (ADR-172), and recovery that is not rollback with a fallback as a new intent (ADR-173).
- Coordination primitives under `src/coordination/`: a lease worth what can enforce it (ADR-174), readiness that needs current evidence and does not count a cycle as waiting (ADR-175), and a capsule rebuilt from ids and revalidated before reuse (ADR-176).
- The work-harness layer: a tool call named by effect rather than by harness (ADR-177), retrieved material treated as evidence with only policy changing policy (ADR-178), review bundles planned, applied or verified with promotion as a new intent (ADR-179), authority as a property of establishment rather than repetition (ADR-180), and graduation after three runs on semantic equivalence rather than transport parity (ADR-181).
- The assurance layer: a metamorphic relation declared by the contract and never invented (ADR-182), a bar declared after the numbers not counting as a bar (ADR-183), knowledge debt as a sum of named components with no invented probability (ADR-184), and adapters as data where installed is distinct from enabled (ADR-185).
- Synthetic pilots for the knowledge-repository and remote-operation cases, each over the real modules with its live half left unrun (ADR-186, ADR-188).
- `docs/playbooks.md`: five consumer paths whose every documented command is checked against the dispatch table (ADR-189).
- One canonical JSON encoder, shared by the evidence ledger and the action contracts, so two equal values have one digest (`src/util/canonical.mjs`).
- Rollout boundaries for the above: the v1 closure envelope and legacy ledger lines keep their meaning byte for byte, and new behaviour is opt-in (ADR-187).

### Changed

- The pre-push test skip is now "non-code" (ADR-147): a built-in image-and-document extension set applies when the manifest declares no `extensions` (a declared set replaces it, never unions with it), and this repo's ceiling rises to 5 commits over `docs/`, `res/`, `package.json` and `simt.json`.

## [0.9.0] — 2026-11-02

### Added

- `simt plan next --tier <name>` and `--wave <name>`: a slice carries a tier (`L (S)` is the first word, notes dropped) and/or a wave, and the two filters combine; a filter that matches nothing says which one it applied.
- `simt plan next --lane <name>`: a slice carries a lane (`Lane`, `Stream`, `Workstream`, `Track`) so two agents can take two subsystems at once; `simt plan labels` reports which header each column matched.
- A `Reviewer` column and a `To review` state: finished-but-unaccepted work is named beside the next answer instead of being handed out as ready.
- `simt plan status` reports the share of each tracker that is done and what remains; `simt plan archive <id>` retires a finished plan or review and closes its status with it.
- `simt init --harness <id>` selects one reader at adoption: rules project to that surface, only its agent file and hooks entry are written, and the agent commands follow the declaration (ADR-141).
- `simt hooks install|status --agent` delegate to the `agent-hooks` run under the name typed, and the remedy names the spelling the caller used.
- `simt help <group>` prints that group's subcommands and the flags the spec declares; `-h` is answered wherever it appears on a command line.
- `simt why <subject>` answers one entry point for every subject a reader can name — files, commands, decisions, skills.
- `simt tests --run` asks the gate's question: run the tests for the files named, through the repository's own runner.
- The `decide` command is a group with `lint` as the check it names; superseded flags say they are superseded; a bare group stays a read.
- `simt pack` is marked experimental and frozen by a ruling (ADR-130).
- Work facets describe a repository's artifact kinds, activities, execution loci and declared verification capabilities beside its stack, additively (ADR-143).
- The `work` manifest namespace is versioned and validated; adoption writes no `package.json`, `pyproject.toml` or gate a repository cannot run (ADR-144).
- Work artifacts get explicit identity that survives a rename; scopes resolve by the most specific literal path, refusing equal specificity (ADR-145).
- Three opt-in work profiles — `work/knowledge`, `work/procedures`, `work/remote-operations` — are selected only by an explicit `work` declaration, so a knowledge repository is never told to run a software test it does not have (ADR-146).
- Knowledge documents are parsed into sections and chunks with byte ranges.
- The bench becomes an optional package behind a loader, with a compatibility baseline against the predecessor, an outcome corpus with a hidden oracle, and a deterministic world that reproduces remote failure modes offline.
- The bench ships an eleven-entry adversarial probe catalogue — forged verifier receipts, wrong tenant, expired approval, crash-after-commit, expired lease and more — each with its own verdict and effect oracle, and reports verified resolution, coverage and cost by component with assurance levels (ADR-142).
- Federation queries the declared servers together and answers in declaration order; a server's whole group dies on failure, its greeting is read, and its answer is capped.
- The shipped agent keeps the harness's own task list current every turn, and says so once when the surface has no such tool.
- The command reference is generated under `docs/`, the README is bounded to it, and the contributor how-tos and reference live on their own pages.
- The `.github` refresh moves to `scripts/` and off the shipped command surface.

### Changed

- The index retires its JSON-lines backend now that the floor carries FTS5, and the vector path is isolated in one module.
- Baselines opt in by carrying the region, and leave the projection digest.
- The variants experiment runner and its arm are retired; the marker fold stays.
- The workspace commands are one group.

### Fixed

- A legacy `.simt/leases.json` no longer vanishes from the hook's view when the current lease file exists. Active claims are merged from both files, and a successful write retires the old file after the new one is in place (PR34).
- Every flag the commands implement is now declared in the command spec before the deprecation window closes, and `docs/commands` is regenerated from that spec, so `plan done --yes`, `sync --explain`, `slice start --yes` and friends stop flipping between usage error and tolerated; an undeclared flag is a usage error that says so in the JSON document.
- `simt review --local`, `simt check --frozen` and `simt compare --learn` were implemented but undeclared, so naming one warned the command does not take it; `simt sync` advertised an `--explain` nothing read.
- `simt brief`'s first dirty path lost its first character.
- `undo` reads the local git config, not the merged one, so a repository-local identity no longer shadows the shared one.
- The agent-hooks shim carries a locator a GUI harness cannot take away.
- `simt plan next` treats a bare dash as no tier, and `S (L)` is the S tier, not the L.
- The evidence-invalidation test no longer depends on filesystem timestamp resolution.

## [0.8.0] — 2026-11-01

### Added

- Every writer runs through one plan/apply engine: `init`, `sync`, `ci`, `ignore`, `rules decisions`, `pack new`, `upgrade`, `hooks install`, `agent-hooks install` and the agent plan derive create/update/remove from the bytes, journal one set per run, and a rehearsal reports the plan and writes nothing.
- An append-only event log every store writes to (`.simt/local/events.jsonl`): journal commits and undos, gate runs, lease acquire/release and lesson captures all land in it; the ledger, lease and lessons files remain the projections readers already use.
- Lease schema v2: a claim names a resource (a file, or a directory and its subtree), its holder, and a fencing token that increments per acquisition, with renew and release; a v1 lease file is read as path resources rather than dropped.
- The MCP list methods answer one page and name the cursor for the next; a subscription request is refused with its reason, and a cancelled call is answered with its interruption. The surface stays a reader. — [ADR-126](docs/decisions/ADR-126-the-mcp-surface-stays-a-reader-so-there-is-no-write-path-to-build.md)
- Index storage v4: generic nodes and edges with ownership, an `openIndex()` API, and O(n) PageRank; one `coverage()` and one `governs()` sit behind every reader that answers from the index.
- The ledger gets a seeded private index, a tail read and a rotation.
- Ecosystem/language data records — runner, gates, card, test conventions, extraction, resolution — ship in every channel beside the harness records. — [ADR-013](docs/decisions/ADR-013-genericity-by-facts-and-local-profiles.md)
- The release process is a repo-local skill the tool recognises and injects when a release task is in play.
- Bare `simt status` is the repository snapshot — the last check, git hook routing, which harnesses decide tool calls, evidence for the tree on disk, active leases, tracker counts and the last journal set — while `--line` keeps its cached one line. Each slot is read through the module that owns it and carries its own error, so one unreadable file does not blank the answer.
- `simt explain` answers the five policy ids a denial names (`push`, `rewrite`, `hooks-disable`, `generated`, `lease`), so a refusal can say `run: simt explain push`.
- A spec row declares `aliases`, and an alias resolves to that row before the registry is consulted: `skills list`, `skills lint`, `skills select`, `harness cost`, `harness hook`, `harness install`, `harness plugin`, `plan start`, `plan finish` and `plan abandon` answer, and help keeps listing the path.
- The bench has one registry per seam — arms, adapters, task schema, records and graders — and a record written by an earlier version is read as written rather than migrated.
- Production reads test conventions without the bench: `src/testing/` and `src/measure/` are separable from it.

### Changed

- `run(command, input)` answers with what the command produced — text, documents, notes, warnings, failure and exit code — instead of printing it, and one call carries one presentation state, not one per process.
- The harness facet data — the surfaces each harness loads, its pointer files, its loader chain, its hook dialect and payload keys, its plugin components — moves out of the engine modules into `harnesses/`: one JSON record per harness, shipped in the tarball, the wheel and the sdist alongside the rule bodies. The views read the record by id, so a new harness is a record, not a table edit across four modules. — [ADR-013](docs/decisions/ADR-013-genericity-by-facts-and-local-profiles.md)
- The git and process plumbing is one module: one runner behind identity, hooks, the store and `tracked()`, a bounded `spawnBounded`, and shared frontmatter and tokenizer helpers.
- `agent-hooks install` folds into `init`, and help flags the prerequisites a command needs.
- The plan tracker reads `docs/research`, and small work — fewer than three slices — skips the plan file.
- The README's command list renders from the spec table, so it cannot drift from the commands the binary dispatches.
- Bare `simt bench` summarises the vault (`bench report`) instead of mining into it: a reader who types a group name has asked a question, not given consent.
- The projection gate reads the plan the writer built instead of rebuilding it, and gate planning lives in `src/gates/index.mjs`, so the manifest module keeps only its writer. — [ADR-013](docs/decisions/ADR-013-genericity-by-facts-and-local-profiles.md)
- No source or test module is over 1,000 lines with one exclusion (the generated skill registry), and the ceiling's remaining long files — rules, MCP tools and schemas, the hooks tests, `init` — are split rather than excused.
- The tolerated-flag window moves to 0.9.0. It named 0.8.0, and closing it here would refuse flags that work: the spec has not yet declared every flag some command honours (`ci --dry-run` among them). A window that closes over an incomplete declaration list turns working invocations into usage errors, so it closes when the list is complete.

### Fixed

- A v2 lease write keeps the flat aliases and caller fields a v1 reader expects.
- The lesson event is emitted where the record is written, so it lands in the event log.
- `simt status` no longer refuses a bare invocation: the answer it declined to give was five commands away.

## [0.7.1] — 2026-11-01

### Added

- `simt --help` answers one command at a time from the spec table, and a core page that fits a terminal; `--all` prints everything.
- Every command declares the flags it reads in one spec table that owns the command list, the group defaults and the MCP tool surface; the parser accepts exactly what the table declares.
- The `simt.json` manifest has a schema in the tool: the loader names an unknown key, and the keys the tool generates come from the table, so a repository's own keys stay the repository's. — [ADR-124](docs/decisions/ADR-124-the-manifest-has-a-schema-in-the-tool-and-its-unknown-keys-stay-the-repositorys.md)
- The `simt.lock.json` lock records its own format version, and namespaces register the keys they own.
- The read commands are a library imported by name: `check`, `fingerprint`, `skills`, `doctor` and `rules` read the repository through one shared context, so a read that asked five questions walks the tree once. — [ADR-125](docs/decisions/ADR-125-a-shared-context-belongs-to-a-read-and-a-writer-reads-directly.md)
- The `Co-Authored-By` trailer is written into the commit template and into `slice finish` commits.
- `SIMT_DEV_WORKSPACE` points into a workspace the repository declared. — [ADR-119](docs/decisions/ADR-119-the-environment-variable-points-into-a-workspace-the-repo-declared.md)

### Changed

The git shims move from the top-level `.simt-hooks/` directory into the state
directory at `.simt/hooks/`, and `core.hooksPath` follows (ADR-122). Every
piece of per-repo state now has one root, and the ignore line that existed
only for the shims is dropped. A repository installed before the move
self-heals on its next `hooks install --yes`: the routing re-points, the new
shims land, and the legacy directory is removed — journaled, so `undo`
brings it back — but only when every file in it carries a simt-dev marker; a
file the tool cannot recognise as its own leaves the directory in place.
Because the shims land under the state directory, the journal records writes
to the shim directory: it is the one named exception to the unjournaled state
directory, since the undo that restores `core.hooksPath` must restore the
shims with it.

Journal sets that predate the move into `.simt/local/journal` live in the
fallback directory `.simt/journal`, which `undo` can only see while the
current directory is absent — a repository that accumulated history under the
old path lost it to `undo` on its first write after the move. The next
journal write now moves the legacy sets into the current directory, and the
fallback directory goes with its last file: a name present in both keeps
both records when the bytes differ, and a crash mid-move is finished by the
next write, so the migration is idempotent.

- The CLI loads only the command module the matched path needs, so a run pays for one command, not the registry.
- The `--json` envelope carries the canonical command path and the run's exit code, and `ok` agrees with the exit code.
- Run warnings travel in the JSON document, not only on stderr, and run notices are named distinctly from the warnings count the commands already report.
- A pre-push whose tree already passed the full suite skips the test gate on that evidence and says so, naming the push kind; the hook runs in a clone, and main is gated with a timeout that fits the run. — [ADR-120](docs/decisions/ADR-120-a-pre-push-whose-tree-is-already-proven-green-skips-the-test-gate-on-that-evidence.md)
- The decisions index is rendered from the decision records and leaves the shipped records directory, so it cannot drift from what the records say.
- The bench corpus is keyed on history, append-only, and portable as a sealed document; a re-mine no longer silently replaces it, and the Gradle and Maven graders read nothing from the corpus. — [ADR-118](docs/dev-decisions/ADR-118-the-bench-corpus-is-keyed-on-history-is-append-only-and-is-portable-as-a-sealed-document.md)
- The publish workflow's version input may be `latest`, resolved before the guard runs, and the darwin release targets build on supported macOS 15 runners. — [ADR-117](./docs/decisions/ADR-117-the-darwin-release-builds-on-supported-macos-15-runners-and-a-re-run-is-idempotent.md)
- The npm tarball excludes the decisions index, and the shipped surface is linted before publish.

### Fixed

- The parser refuses a value a flag does not accept, a second value for a flag that is not repeatable, and the tolerated flags once the release that removes them ships.
- The tool no longer lets a repository-local `user.*` setting shadow the shared `git.config` identity.
- The MCP protocol validates the envelope and the arguments it advertised.
- A gate is bounded in time, and its output is read as a tail, so a hung gate cannot hang the hook.
- The runtime floor is checked before the CLI loads, so a Node that is too old fails before the tool does.
- `simt brief` names only what this tool can resolve.
- `simt packs`: a preview stays offline, a link is pinned or refused, and the positional argument wins over the flag.
- `simt bench`: a run cannot outlive its deadline, a failed run is a record, and the small bugs report what they measured.
- `simt ledger` names the tree when `.gitignore` ignores the state directory.
- The upgrade verdict and the exit code are one thing, so `ok` and the exit code cannot disagree.

## [0.7.0] — 2026-10-31

### Added

- `simt agent-hooks install --harness <id>` writes the policies into one harness instead of all of them; an unknown id is a usage error that names the valid ones. — [ADR-107](docs/decisions/ADR-107-an-install-can-name-one-harness-and-the-skipped-ones-are-named.md)
- `simt init --yes` builds the repository index as part of the adoption, so the first `simt map` or `simt brief` in a fresh repository answers from real files. — [ADR-108](docs/decisions/ADR-108-an-adoption-builds-the-index-and-a-command-refreshes-it-on-read.md)
- The rule text names the manifest as `simt.json`, the name it has had since the rename; four rule files still said `simt-dev.json`, which resolves in no repository.

### Changed

- The projection lock is `simt.lock.json`, the name that follows the command and the manifest. — [ADR-110](docs/decisions/ADR-110-the-lock-file-follows-the-manifest-name-and-the-old-name-is-read-until-the-next-write.md)
- This repository is now a consumer of itself: `simt init` ran on its own source, so the two tests that asserted it was *not* a consumer are rewritten to assert the new state, and `AGENTS.md`'s "not self-adopted" section now says what is true — [ADR-109](docs/dev-decisions/ADR-109-simt-dev-is-its-own-consumer-and-the-guards-that-kept-it-from-being-one-are-retired.md)

## [0.6.3] — 2026-10-29

### Added

- `simt explain <CODE>` names what a `check` finding means, the decision behind it, how to fix it, and a concrete trigger — one table row per finding code, so every code `check` can emit has an entry.
- `simt doctor --fix` applies only the remedies flagged safe (local, idempotent, journaled) and lists the rest; a fixture with three safe and two unsafe findings fixes exactly three.
- `simt status --line` prints the gate state from the last `check` in under 50 ms from cache — `simt PASS ✓rules ✓hooks 3/3gates` — for shell prompts, tmux and agent status lines.
- Every write records `{path, beforeDigest, afterDigest, beforeBytes}` in `.simt/journal/`, and `simt undo` restores the last set when every file in it is untouched since.
- `--diff` on every writer prints a unified diff of the plan next to the report, changing nothing about what the run writes.
- `simt completions <bash|zsh|fish>` prints a completion script generated from the command registry, so the three shells complete exactly the commands the binary dispatches.
- One ignore list (`.simtignore`) renders `.cursorignore`, `.aiderignore`, `.geminiignore` and Claude `permissions.deny`, and a zero-dependency staged-diff secret scan (vendor patterns plus Shannon entropy over added lines only) blocks a comm
- `simt slice start <id>` isolates the work in a linked worktree on branch `slice/<id>` with the brief preloaded and flips the tracker row In progress; `simt slice finish <id>` runs the declared gates, commits a Conventional subject from the
- `simt lease <paths> --session <id>` claims files until a TTL in `.simt/leases.json`, and the pre-edit hook denies an edit leased by another session (ADR-101). — [ADR-101](docs/decisions/ADR-101-a-file-lease-belongs-to-one-session-and-the-pre-edit-hook-refuses-another.md)
- `simt pr-body [--base <ref>]` assembles the pull request body from the evidence ledger, the decision records the diff touches, the gate state from the last check, and the residual risk in ADR-008 vocabulary. — [ADR-008](docs/decisions/ADR-008-verdict-vocabulary.md)

## [0.6.2] — 2026-10-27

### Fixed

- The v0.6.1 tag run failed its own tests step: two decision-corpus lists in `test/rules.test.mjs` were not moved with ADR-099 (the partial-supersession shapes and the leaking-paths count, both designed to move with the corpus). — [ADR-099](./docs/decisions/ADR-099-the-release-verifies-served-bytes-and-the-formula-mirrors-them.md)

## [0.6.1] — 2026-10-27 (tagged, never published to npm)

### Fixed

- The release automation, which the v0.6.0 tag proved broken in two places. — [ADR-099](./docs/decisions/ADR-099-the-release-verifies-served-bytes-and-the-formula-mirrors-them.md)

## [0.6.0] — 2026-10-27

### Added

- `simt plugin <claude|gemini|cursor> --out <dir>` generates one of the three harness packages from the same tables `agent-hooks install` writes — the hooks file, the MCP registration and, for cursor, the kernel rules — each carrying a self-c
- The MCP server answers `prompts/list` and `prompts/get` with two templates: `simt-brief` starts a task from the pre-assembled brief packet, and `simt-slice` implements one slice of the working plan (the next one whose dependencies are compl
- Two fixed resources join `simt://rules/{id}` and `simt://decisions/{adr}`: `simt://kernel` serves the collaborating region rendered in kernel mode for whatever repository the server runs in — the URI promises the kernel's bytes, whatever `m
- The tool descriptions in `tools/list` are cut from 2,783 bytes to 1,949, inside the 2 KB budget plan 0003 R41 sets for a cacheable tools list; the input and output schemas stay full, per ADR-068. — [ADR-068](docs/decisions/ADR-068-the-mcp-revision-list-cites-what-was-read.md)
- `harness detect` reports the MCP registration files the loader table records — `.mcp.json` (Claude Code), `.codex/config.toml`, `.cursor/mcp.json`, `.agents/mcp_config.json`, `.gemini/settings.json`, `.vscode/mcp.json` — as `kind: 'mcp'` ro
- The loader table gains the Gemini CLI reader, whose configuration reference the table previously recorded as unavailable: it is live again (read 2026-10-26), so the row carries the GEMINI.md chain with `.git` boundary markers, the `context.
- Each release now carries a fourth artefact beside the tarball, the wheel and the formula: one single-file executable per target (`darwin-arm64`, `darwin-x64`, `linux-x64`), built from the same `files` set with a pinned Node runtime, publish
- `simt pack new <name> --source <npm:<package>|git+https://…>` scaffolds a versioned pack — `pack.json`, an unmeasured `bench.json`, one stack rule — and `simt pack lint [dir]` validates it and states its measured ΔR, rejecting a pack with n

### Changed

- `harness detect`'s "some readers read AGENTS.md" rows no longer say bare "some" when the row knows which one: the `readsAgentsMdNote` travels to the text output, and `.gemini` graduates from unverified candidate to verified detection facts
- The one-line description the three channels publish (npm, PyPI and Homebrew) now names the goal plan `0003` is building toward — an intelligence amplifier for AI coding agents — instead of the adoption-only story it grew out of.
- The per-repository state directory is renamed from `.simt-dev/` to `.simt/`: the index, ledger, lessons, bench artifacts, local-model proposals (`distilled/`, `reviews/`) and repo-local profiles all live under `.simt/` now.
- The skill registry leaves the published set again, as ADR-061 ruled when it first left in 0.2.1. — [ADR-061](docs/decisions/ADR-061-the-skill-registry-is-workspace-data.md)
- The entry point file is renamed from `bin/simt-dev.mjs` to `bin/simt.mjs`, matching the command it installs: the command has been `simt` for a long time, the package is still `simt-dev`, and the file path was the last place that carried the
- The hook shim's remedy and the generated CI workflow now install the release binary for a repository without npm, instead of the pinned global npm install (`npm i -g`) that needed the npm that repository kind is defined by not having.
- The locator resolves `.simt/bin/simt` between `node_modules` and `PATH`, so the bytes a repository downloaded are the bytes its gate runs and a machine-wide install cannot shadow them.
- Homebrew's formula downloads the release binaries rather than the npm tarball — one `url`/`sha256` pair per target, chosen at install time — and no longer declares `depends_on "node"`. — [ADR-098](./docs/decisions/ADR-098-the-fourth-channel-is-one-file-and-it-needs-no-toolchain.md)

## [0.5.0] — 2026-10-25

- **An offline distiller that proposes, never projects** — `simt distill <skill|doc>` writes a budgeted summary of a skill body or repository document with citations to source line ranges (`[L12-L15]`). — [ADR-090](docs/decisions/ADR-090-an-optional-adapter-is-off-until-named.md)

- **An advisory critic over the staged diff** — `simt review` gathers the brief — the governing decision records and scoped rules for the staged files — with no model and no network. — [ADR-008](docs/decisions/ADR-008-verdict-vocabulary.md)

- **Model and effort advice in the brief header** — `simt brief` now carries an `ADVICE` header, such as `small model, no plan mode` or `frontier model, plan first`, derived from the estate's own bench history: the brief's task kind and estimated file size pick a neighbourhood of similar ben

### Fixed

- `package.json` gained the `repository` field npm's provenance verification requires: the sigstore bundle is checked against the public source repository, and the missing URL rejected the 0.4.0 upload with `E422`.

## [0.4.0] — 2026-10-20

- **Hybrid retrieval fuses BM25, the code graph, and the resolver** — `simt index` indexes full-text tokens across `code`, `docs`, `skills`, `decisions` and `lessons` into the SQLite FTS5 `fts` table (with an Okapi BM25 fallback when the index is JSON-lines). — [ADR-091](docs/decisions/ADR-091-the-map-ranks-files-a-task-mentions.md)

- **A local model adapter that opens zero sockets until named** — `simt local doctor` probes the OpenAI-compatible `local.chat` and `local.embed` endpoints declared in `simt.json` (`/v1/models`, `/v1/chat/completions`, `/v1/embeddings` for Ollama, `llama-server`, LM Studio and MLX servers) and reports readiness — [ADR-075](docs/decisions/ADR-075-nothing-leaves-the-machine.md), [ADR-090](docs/decisions/ADR-090-an-optional-adapter-is-off-until-named.md)

- **Estate learning and ADR drafts across a workspace** — `simt compare --learn` aggregates benchmark uplift (`ΔR`, `ΔC`) per rule section across adopted sibling repositories, promotes lessons repeated across at least two repositories as shared candidates, and flags gates that fail more than 20% o

- **Rule text variants have to win on the bench** — A rule may declare candidate wordings under `simt-variants:` in its frontmatter (or supply them with `--variants-file`).

- **Decision records carry structured supersession frontmatter** — `simt decide "<title>"` scaffolds the next numbered ADR in `docs/decisions/` with structured frontmatter (`Status`, `Date`, `Supersedes`, `Superseded-by`, `Affects`) and updates the records it supersedes when `--supersedes` and `--yes` are

- **Lessons are captured from failure-to-fix pairs, recalled on match, and expire** — When a failing gate or test run in `.simt-dev/ledger.jsonl` is followed by a passing run on the same package, `simt lessons` records a deterministic candidate in `.simt-dev/lessons-candidates.jsonl`.

- **Skills compile to the Agent Skills standard and report their triggers** — `simt skills compile` validates and compiles skill sources against the Agent Skills standard (frontmatter `name` and `description`, description under 1024 characters, `SKILL.md` body at most 500 lines, and on-demand `references/` and `scrip

- **A task brief fits in the bytes a prompt can carry** — `simt brief "<task>"` assembles what a task needs into one packet: the kind of the task and the commands that kind needs, the files the map ranks highest, the tests the index knows for them, the decisions that govern them, the skills the re

- **The packet arrives without being asked for** — A repository that declares a `brief` key in its manifest gets the packet injected as context before every prompt: `simt agent-hooks install` writes a `UserPromptSubmit` hook into Claude Code's and Codex's own config, and `simt agent-hook pr

- **A brief can cite a code graph it did not build** — A repository may declare a `federation` block in `simt.json` naming external code-graph servers, each with the command that starts it and, optionally, the MCP tool to ask, the argument the question goes in, the languages it covers and the t

## [0.3.1] — 2026-10-18

- **Who a change reaches** — `simt impact` takes a tracked path or the name of one export. — [ADR-096](docs/decisions/ADR-096-impact-names-who-a-change-reaches.md)

- **A gate report keeps the failures and counts the passes** — `simt gate` compacts a report it knows how to read: TAP, JUnit XML, pytest's junit file, vitest or jest JSON, and `go test -json`. — [ADR-095](docs/decisions/ADR-095-gate-output-keeps-the-failures.md)

- **A change runs the tests that import it** — `simt gate` selects the test files that import a changed file, directly or through other files, and runs only those with the package's own runner. — [ADR-094](docs/decisions/ADR-094-a-change-runs-the-tests-that-import-it.md)

- **what governs a file is the decision, rule, skill, gate or lesson that names it** — `simt why` reads an Affects line as the tokens in backticks, including a line the paragraph wraps onto. — [ADR-017](docs/decisions/ADR-017-a-declared-gate-must-be-runnable.md), [ADR-093](docs/decisions/ADR-093-why-names-what-governs-a-file.md)

- **The tests of a file are its importers, its conventional neighbour, and its coverage** — `simt tests` lists the tests that exercise a file. — [ADR-092](docs/decisions/ADR-092-tests-are-imports-conventions-and-coverage.md)

- **The map ranks the files a task is likely to touch** — `simt map` orders the index by the task's words and by the import and call edges around them. — [ADR-091](docs/decisions/ADR-091-the-map-ranks-files-a-task-mentions.md)

- **The index names the exports and the imports** — `simt index` fills symbols and import edges from the blob it already hashes. — [ADR-090](docs/decisions/ADR-090-an-optional-adapter-is-off-until-named.md)

- **The local index is a cache of git blobs** — `simt index` rebuilds `.simt-dev/index.sqlite` from `git ls-files`. — [ADR-089](docs/decisions/ADR-089-the-local-index-is-a-cache-of-git-blobs.md)

- **A marked line is enforced by a checker** — A rule line may name a checker with `simt-check`. — [ADR-088](docs/decisions/ADR-088-a-marked-line-is-enforced-by-a-checker.md)

- **A run is evidence for one tree** — `simt evidence` prints the runs recorded against the tree on disk. — [ADR-087](docs/decisions/ADR-087-a-run-is-evidence-for-one-tree.md)

- **A workspace carries its repeated rules once** — `simt shared plan` names the rules every repository in a workspace renders with the same bytes, and where each harness would load that copy. — [ADR-084](docs/decisions/ADR-084-a-workspace-carries-its-repeated-rules-once.md)

- **The region ends with the names of what it kept out** — The generated region ends with a `## Disclosure` section: one line per scoped profile, with the patterns and the files it moved to, and one line per installed skill, with its name and the description that says when to open it. — [ADR-085](docs/decisions/ADR-085-the-region-ends-with-the-names-it-kept-out.md)

- **The stable prefix comes first** — Shipped rules lead the region, and the command card follows them, so an edit this repository makes changes only the tail. — [ADR-086](docs/decisions/ADR-086-the-stable-prefix-comes-first-and-the-lock-records-both-digests.md)

- **Kernel mode packs to the budget the repository declared** — `mode: kernel` reads `budget.bytes`, holds back a reserve for the files that load beside the region, and drops rules least-valuable-first until the region fits. — [ADR-083](docs/decisions/ADR-083-a-budget-is-met-by-cutting-the-kernel-and-hard-is-the-floor.md)

- **Vulnerability reports** — `SECURITY.md` names the two places a report goes: a GitHub issue on this repository, or `security@simt.space`.

## [0.3.0] — 2026-10-17

- **The rules and the decisions are readable as MCP resources** — A client that wants to browse this tool's rules and rulings had no way to: every answer came back from a tool call with an argument in it. — [ADR-074](docs/decisions/ADR-074-a-rule-and-a-decision-are-readable-by-uri.md)

- **A plan is resumed one slice at a time** — `simt plan next` returns the next ready slice and only its section. — [ADR-081](docs/decisions/ADR-081-a-tracker-is-read-through-the-repositorys-template.md), [ADR-082](docs/decisions/ADR-082-the-tracker-override-is-a-manifest-key.md)

- **The rules are enforced at the tool call** — Three rules that text does not hold — a `git push`, a `--no-verify`, an edit inside a generated region — are now a decision before the tool call. — [ADR-079](docs/decisions/ADR-079-the-rules-are-enforced-at-the-tool-call-from-one-policy-table.md)

- **A line the repository already proves does not ship** — A rule line may say when the repository already proves it. — [ADR-078](docs/decisions/ADR-078-a-line-the-repository-already-proves-does-not-ship.md)

- **The region leads with this repository's commands** — The projected region opens with the commands this repository actually runs, derived from its committed gates and runner, in both the full projection and kernel mode (ADR-077). — [ADR-077](docs/decisions/ADR-077-the-command-card-leads-the-region-and-reads-committed-evidence.md)

- **A change to what an agent reads can be measured** — `simt bench mine`, `run`, `report`, `ablate` and `probes` measure a change to projected context against tasks taken from this repository's own history. — [ADR-076](docs/dev-decisions/ADR-076-a-change-to-what-agents-read-is-measured.md)

- **What each reader loads, and a transcript split** — `simt harness loaders` reports what each reader loads at session start, in bytes, and what its size cap drops.

- **A name this tool owns is not reported as a repository** — `simt rules why` keeps this tool's own names (`simt-priority`, `simt-hooks`, and the rest) and still redacts a repository the reader cannot open (ADR-080). — [ADR-080](docs/decisions/ADR-080-the-tools-own-names-are-not-repositories-and-neither-reader-decides-by-shape.md)

## [0.2.2] — 2026-10-14

- **A repository can ask for a smaller projection** — `simt tokens` measured the cost and `check` now holds the line the repository draws: `budget.bytes` in `simt.json` is how many always-on bytes that repository has agreed to carry, and both the meter and the gate report the overflow with the — [ADR-073](docs/decisions/ADR-073-a-kernel-is-a-smaller-projection-the-repository-asks-for.md)

- **A repository can declare how many always-on bytes it is willing to carry** — `simt tokens` has reported that number since the meter landed, against a constant nobody could argue with. — [ADR-072](docs/decisions/ADR-072-the-budget-is-a-declaration-beside-the-gates.md)

- **A repository can declare the always-on bytes it intends to carry** — `simt tokens` measured the number; it could not be held to one. — [ADR-072](docs/decisions/ADR-072-the-budget-is-a-declaration-beside-the-gates.md)

- **A stack profile loads only when a matching file is in play** — A stack profile used to be always-on everywhere, because profiles reached a reader through the generated region in AGENTS.md and through nothing else. — [ADR-071](docs/decisions/ADR-071-a-rule-that-can-be-narrowed-is-written-narrow.md)

- **Every `--json` payload says which version it is** — An agent that parses `--json` had no way to notice that a field had moved: the parse succeeds, the lookup returns `undefined`, and the answer is quietly wrong. — [ADR-070](docs/decisions/ADR-070-the-json-payload-carries-its-own-version.md)

- **`graph lint` now checks skills against the published specification** — The Agent Skills specification sets limits nobody here was checking: a name of lowercase letters, digits and single hyphens that equals the directory it lives in; a description under 1,024 characters; a compatibility note under 500; a body

- **The MCP surface speaks three protocol revisions, and answers in the shape each asks for** — The server was pinned to one revision and returned pretty JSON in a text block, so a client could read the answer but could not validate it, could not cache it, and could not tell a read-only tool from one that writes.

- **Which harnesses a repository is set up for is now answerable** — `simt-dev harness detect` looks at the configuration directories that exist and says which harnesses this repository — and, with `--user`, its reader — is set up for.

- **A monorepo gets rules for each of its packages** — One repository, one projection: every package under the root was given the root's rules, so a React application inside a node workspace was handed the node profile and nothing else, and the profile that should have applied to it was applied

- **One rule set, shared by the repositories that agreed on it** — Several repositories want the same rules and each kept its own copy, so a policy change was several edits that could be several-minus-one, and the repository that missed it carried instructions nobody there wrote. — [ADR-065](docs/decisions/ADR-065-a-pack-is-one-shared-rule-set-pinned-by-digest.md)

- **`simt tokens` counts what a reader loads** — Review 0002 filed the estate's always-on context at 90 KB per turn, 72% of it a paragraph an earlier repository had already loaded — a number produced by reading seven repositories by hand, which ages the moment a rule is edited and cannot — [ADR-064](docs/decisions/ADR-064-the-context-meter-counts-what-the-tool-wrote.md)

## [0.2.1] — 2026-10-13

- **`init` writes in place; the backup tag and adopt branch are opt-in** — `simt init --yes` used to always tag the pre-adoption commit and branch onto a dedicated adopt branch before writing. — [ADR-063](docs/decisions/ADR-063-the-adoption-escape-hatch-is-opt-in.md)

- **A fresh adoption seeds the gates it can run — and only those** — The eight common ecosystems outside the JavaScript world — Rust, Go, .NET, Swift, Deno, Ruby, Dart and Elixir — were recognised by the fingerprint and served by nothing: no profile selected them, no gate was proposed for them. — [ADR-062](docs/decisions/ADR-062-a-fresh-adoption-seeds-the-gates-it-can-run.md)

- **The resolver is measured against a gold corpus** — `simt skills eval` scores the skill resolver against a corpus of real tasks × real repositories, each case carrying a gold list of the skills it should select and a list of the ones it must not.

- **The skill registry is workspace data; the package ships none of it** — The npm tarball and the wheel carried `graph/skills.graph.json` — the directory of skill sources for one workspace, naming the repositories whose bodies it resolves. — [ADR-061](docs/decisions/ADR-061-the-skill-registry-is-workspace-data.md)

- **No published file may name a repository from this estate** — The decision records ship in all three channels — npm, the wheel and the sdist — so a private repository name written into one is published to three registries.

- **Four shipped strings named a command this package does not install** — `0.2.0` installs one binary, `simt`, and `package.json`'s `bin` map says so.

### Fixed

- `hooks install` removes a shim whose gate was dropped from the manifest instead of leaving it to run nothing. A repository that removed its last gate was refused outright, with a remedy telling it to put the gate back; only un-routing git was left to the reader. install also no longer chains a hook to itself.
- **Dead exports and duplicated frontmatter, with a test that stops them returning (S21).**
  Eight functions were exported and called by nothing (`gateKind`, `gateWhy`, `gateAdr`,
  `resetWorkspace`, `tracksIdentity`, `isTty`, `surfaceFrontmatter`, `workspaceOrNull`),
  three `__internals` testing seams had no importer, and thirteen more bindings were
  exported while being used only inside their own file — `isExecutable` among them, which
  a first pass through this list wrongly recorded as dead and which its own callers
  proved otherwise. `KNOWN_SUBS` was a hand-kept second copy of the dispatch table, and
  had already drifted: it carried `doctor`, a bare command the group lookup can never
  reach. `mdcFrontmatter` was a second construction of frontmatter the writer now derives
  itself, with a test asserting the copy rather than the behaviour.
- **"Did you mean" offered the shortest fragment first, and a misspelt skill was
  suggested for a correctly spelled one (S22).** `nearMatches` had no test at all.
  Both directions of substring scored 0 — the same score as an exact match — so the
  alphabetical tiebreak decided the order, and `skills graphs` suggested `graph`
  before `graphs`. Worse, the containment test had no length floor, so `test` matched
  the candidate `e` and the message read `did you mean e, test-writer?`, which an
  agent has every reason to install. A prefix now scores 1 rather than 0, a fragment
  counts only when it is at least half the query, and the edit bound scales with the
  query's length — three edits is a typo in `slice-commmit` and is most of a
  four-character query.
- **The conflict scanner skipped two of the five rule surfaces, and one pointer file
  (S22).** `rulePaths` enumerated filenames by hand, so `.claude/rules/` and
  `.agents/rules/` — added to the surface table after the list was written — were
  never scanned, and a hand-written rule contradicting a generated one there was
  invisible. A conflict detector that only looks where it was pointed looks nowhere
  new. The scan list is now derived from the surface table and the pointer table.

## [0.2.0] — 2026-10-11

- **Publishable from PyPI and Homebrew as well as npm** — simt-dev is a *repository* tool, and the people who adopt a repository are not all Node developers. — [ADR-058](./docs/decisions/ADR-058-one-tool-three-channels-and-the-order-is-forced.md)

## [0.1.1] — 2026-10-11

- **A foreign hook on an event this repo does not gate is chained** — `0.1.0` chained the wrong set of hooks and is worth replacing rather than recommending. — [ADR-018](docs/decisions/ADR-018-an-unset-hooks-path-is-not-an-absent-hook.md)

## [0.1.0] — 2026-10-11

- **The command is `simt`** — The package is `simt-dev` and the command is `simt`.

- **The manifest is `simt.json`** — The manifest was called `simt-dev.json`; it is now `simt.json`. — [ADR-056](docs/decisions/ADR-056-three-names-one-of-which-is-cheap-to-move.md)

- **The region markers are `simt:`** — The generated region was stamped `<!-- simt-dev:begin -->` / `<!-- simt-dev:end -->` — and so was the provenance header inside it; every one of those lines is now `simt:`. — [ADR-056](docs/decisions/ADR-056-three-names-one-of-which-is-cheap-to-move.md)

- **A hook you already had keeps running** — `hooks install` points `core.hooksPath` at `.simt-hooks/`, and git reads **every** hook from that one directory — not just the two events this tool gates. — [ADR-018](docs/decisions/ADR-018-an-unset-hooks-path-is-not-an-absent-hook.md)

- **What a first release has to say out loud** — These are the behaviours a reader is most likely to trip over. — [ADR-010](docs/decisions/ADR-010-runner-invocation.md), [ADR-012](docs/decisions/ADR-012-drop-windows-support.md), [ADR-017](docs/decisions/ADR-017-a-declared-gate-must-be-runnable.md), [ADR-018](docs/decisions/ADR-018-an-unset-hooks-path-is-not-an-absent-hook.md), [ADR-021](docs/decisions/ADR-021-one-surface-per-repo.md), [ADR-035](docs/decisions/ADR-035-one-write-decision-and-one-json-document.md), [ADR-036](docs/decisions/ADR-036-a-writer-that-writes-says-so-and-the-instructions-naming-it-move-with-it.md), [ADR-046](docs/decisions/ADR-046-one-rule-one-copy.md)

- **Packaging** — - Licence set to Apache-2.0; the `LICENSE` file is the canonical, unmodified text.

- **Notes for anyone upgrading a hook** — A shim installed by an earlier version looks for `SIMT_DEV_BIN`, then for `node_modules/simt-dev/bin/simt-dev.mjs`, then for a program named `simt` on `PATH`.
