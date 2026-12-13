# Review 0007 — Review of the check, lint and doctor commands

Status: **closed** — 26 row(s): 26 Complete · 2026-12-13

Verdict: **BLOCK**. `simt check` can report a green repository that has red findings, `simt doctor` crashes on the one input it was written to explain, and `simt graph lint` (the `lint` gate) cannot say what it did not verify. Five defects turn a failing check into `CURRENT` and exit 0: git missing from `PATH`, a corrupt git index, a `diff.noprefix` git setting, a working diff over 8 MiB, and a marker whose argument contains `>`. `doctor` exits 0 on `error` findings that make `check` exit 1, and it is blind to version, drift and `gates.cwd` failures that `check` reports. `graph lint` verifies none of the eight workspace-sourced byte counts on any machine and still prints `OK`. Fix the false greens first, then the crashes, then the three places where one policy is implemented several times.

Reviewed baseline: `60020b92` on `main`, the commit that reworded the file-length text ([ADR-319](../decisions/ADR-319-agent-facing-text-names-the-file-length-tiers-not-their-default-numbers.md)); the review started from its ancestor `57bdb861`.

## 1. Scope

- This review covers three commands and the code they run: `simt check` (the CLI, `--json` and the MCP `check` tool), `simt graph lint` (also `simt skills lint`, which is what `npm run lint` and the pre-commit `lint` gate run), and `simt doctor`.
  - `check`: [`src/commands/sync.mjs`](../../src/commands/sync.mjs) (`checkRepo`, `checkCommand`), [`src/projection/project.mjs`](../../src/projection/project.mjs) (`checkTargets`), [`src/projection/markers.mjs`](../../src/projection/markers.mjs), [`src/kernel/checks.mjs`](../../src/kernel/checks.mjs) and the graph checks beside it, the `--line` cache in [`src/status.mjs`](../../src/status.mjs).
  - `graph lint`: [`src/commands/graph.mjs`](../../src/commands/graph.mjs), [`src/graph/`](../../src/graph), the frontmatter reader it shares with the disclosure projection, and the wiring of the `lint` and `lint:imports` scripts to the gates.
  - `doctor`: [`src/commands/doctor.mjs`](../../src/commands/doctor.mjs) and the diagnoses it calls.
- It answers two questions: where does each command give an answer the repository's state does not support, and which code is written several times, or by name, where one table would do?
- **Observed** means this review ran it and saw the result. **Observed by reviewer** means a read-only reviewer reproduced it in a fixture and this review did not re-run it. **Source** means the behaviour follows from the cited code and needs a regression test during implementation.
  - Three reviewers each read one lane and reproduced what they reported in copies under a scratch directory. This review re-ran the P0 and several P1 claims in fixtures of its own, and each row below says which.
  - Nothing here is a claim about a test that was not run. The reviewers did not run the suite.
- Priority: P0 blocks trust in the verdict, P1 blocks the release, P2 is cleanup.

### Headline evidence

| Command | Input | Expected | Observed |
| --- | --- | --- | --- |
| `check` | the same repository with `git` off `PATH` | the findings it reports with git, or a finding saying it could not read git | `CURRENT AGENTS.md`, exit 0 (baseline: 3 findings, exit 1) |
| `check` | `head -c 100 /dev/urandom > .git/index` | the same | `CURRENT AGENTS.md`, exit 0 |
| `check` | `git config diff.noprefix true` | `FORBIDDEN-PATH` and `FORBID-REGEX` as before | both gone, only `FILE-LINES` left |
| `check` | `forbid-regex Array<any>` marker | the pattern enforced | marker inert, copied raw into the receiving AGENTS.md |
| `check` | a 1100-line `.py` with `simt:generated` in one comment | `FILE-LINES` | no finding |
| `check` | AGENTS.md with CRLF line endings | `CURRENT`, or a finding naming the endings | `UNMANAGED`; `sync --yes` then adds a second region |
| `doctor` | `--root <missing directory>` | an `unreadable-root` report | `Cannot read properties of undefined (reading 'some')`, remedy `run: simt --help` |
| `doctor` | two records with the same ADR number | exit with `check`'s code | `ok: true`, exit 0, finding has `severity: "error"`; `check` exits 1 |
| `doctor` | `projection.version` pinned to another release | `VERSION-MISMATCH` | not reported; `check` fails |
| `graph lint` | registry file `{}` | exit 4 with a message | `Cannot read properties of undefined (reading 'length')`, exit 1 (`--json` gives exit 4) |
| `graph lint` | this repository, `npm run lint` | every declared byte count measured | `WARN 3`, 8 of 10 sources unmeasured, `OK no findings`, exit 0 |

## 2. Decision basis

- [ADR-088](../decisions/ADR-088-a-marked-line-is-enforced-by-a-checker.md) makes a marked line the thing a checker enforces, so a checker that cannot run is a rule nobody enforces. CL01–CL04 bring the checkers in line with it.
- [ADR-300](../decisions/ADR-300-the-default-file-length-review-trigger-is-800.md) and [ADR-319](../decisions/ADR-319-agent-facing-text-names-the-file-length-tiers-not-their-default-numbers.md) make the file-length tiers a repository's own numbers. CL06 gives them one reader.
- ADR-051 separates what `check` fails on from what `sync` refuses. CL09–CL11 and CL13 keep that line and make `doctor` obey it.
- ADR-013 keeps content as data and the engine as code. Section 4 lists where a table would replace a chain of names.
- ADR-281 lets a recorded pass skip a gate on the same staged tree. CL20 narrows what counts as the same tree for a gate that runs in the working tree.
- Every remedy string in the three commands must name a command, flag and path that exist for a reader who has only the receiving repository (this repository's own rule). Several rows below fix a remedy that does not.
- A change to what a checker reports is a change to every repository at once. Each row that changes a verdict states it under **Change**.

## 3. Tracker

| ID | Slice | Priority | Lane | Tier | Files | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| CL01 | A git failure no longer makes the git-backed checkers pass | P0 | checkers | M | `src/kernel/checks.mjs`, `src/index/live.mjs`, `src/sys/git.mjs` | — | Complete | 030cfeaa · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · a directory that is not a git work tree reports the existing non-blocking check-unbuilt, not a new check-skipped: the status sets are pinned by test/surfaces.test.mjs |
| CL02 | Read the work-tree change set once, from git's raw output | P0 | checkers | L | `src/kernel/checks.mjs`, `src/kernel/change-set.mjs`, `src/sys/git.mjs` | CL01 | Complete | cb18fa90 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · worktreeChanges in src/index/live.mjs is not rebuilt on the new change-set reader |
| CL03 | Parse a marker's argument to its closing `-->` and apply markers to list items only | P1 | checkers | M | `src/kernel/checks.mjs` | CL02 | Complete | 5c33a620 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL04 | Normalise the `forbidden-path-edit` path and refuse a glob | P1 | checkers | S | `src/kernel/checks.mjs` | CL03 | Complete | 15dbfb50 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL05 | Count lines in every tracked file the exemption does not name | P1 | checkers | M | `src/index/live.mjs`, `src/kernel/check-sources.mjs`, `src/index/source-lines.mjs` | CL01 | Complete | 872de685 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL06 | One file-length policy for the check, the hook and the manifest schema | P1 | checkers | L | `src/limits/file-lines.mjs`, `src/kernel/checks.mjs`, `src/agenthooks/post.mjs`, `src/projection/manifest.mjs`, `src/manifest/schema.mjs`, `docs/reference/manifest.md` | CL05 | Complete | 268ec166 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL07 | A graph check says what it cannot see, and its remedies resolve | P1 | checkers | M | `src/kernel/graph-invariants.mjs`, `src/kernel/graph-checks.mjs`, `src/kernel/checks.mjs` | CL06 | Complete | 87a82806 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL08 | A CRLF or fenced AGENTS.md keeps exactly one region | P1 | gate | M | `src/projection/markers.mjs`, `src/projection/region.mjs` | — | Complete | d0458875 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL09 | One check-state record: written best-effort, only for a plain run, read with a staleness test everywhere | P1 | gate | L | `src/commands/sync.mjs`, `src/status.mjs`, `src/commands/status.mjs`, `src/status-snapshot.mjs`, `src/prbody.mjs`, `src/agenthooks/prompt.mjs`, `src/mcp/tools-facts.mjs`, `src/mcp/schemas.mjs` | — | Complete | 6e5b0e78 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · the check record is written when the root has a manifest or is a repo top; scoped and changedFiles appear only on a scoped run |
| CL10 | Gate remedies resolve, repo-local profile typos fail, and the verdict does not depend on `PATH` | P1 | gate | M | `src/gates/index.mjs`, `src/projection/project.mjs`, `src/projection/rules.mjs` | — | Complete | 7cda8e58 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · its tests moved to test/gate-remedy.test.mjs and test/workflow-resolvable.test.mjs in e8a00de2 |
| CL11 | A bad lock file is a finding; dead sets and stale comments go | P2 | gate | S | `src/projection/lock.mjs`, `src/projection/lock-file.mjs`, `src/commands/sync.mjs`, `src/projection/manifest.mjs` | CL06,CL09 | Complete | 0fb62357 · test: node scripts/run-tests.mjs gate (397 files, exit 0, tree at 06a7f8b6) · widened the existing --frozen-only lock-unreadable to every check, so no new id; one check lists files once (6-10 spawns to 1); sync --yes itself still fails on a lock that is a directory (ADR-325) |
| CL12 | `doctor` reports an unreadable root instead of crashing | P0 | doctor | S | `src/commands/doctor.mjs` | — | Complete | 53e7693a · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · the commit message says four new tests; five were added |
| CL13 | `doctor` reports what `check` fails on, exits by severity, and its ids resolve in `explain` | P1 | doctor | L | `src/commands/doctor.mjs`, `src/kernel/installation-findings.mjs`, `src/commands/sync.mjs`, `src/explain.mjs` | CL07,CL11,CL12 | Complete | 4e009cb8 · test: node scripts/run-tests.mjs gate (399 files, exit 0, tree at 0d45d79b) · doctor exits 3 on a repository check fails on, where it exited 0; manifest-unreadable stays a warning because tests pin it (ADR-330 ruling 6), so doctor and check still differ on an unparseable simt.json |
| CL14 | A corrupt lease store and a failed slice status show up in `doctor`; the header stops describing steps | P2 | doctor | S | `src/commands/doctor.mjs`, `src/commands/slice-ops.mjs` | CL13 | Complete | 9bae08b8 · test: node scripts/run-tests.mjs gate (399 files, exit 0, tree at 0d45d79b) · slice-lease-unreadable and slice-status-unreadable are warnings, so doctor still exits 0 on a corrupt lease file |
| CL15 | `graph lint` reports a malformed registry instead of crashing | P1 | lint | S | `src/commands/graph.mjs`, `src/graph/load.mjs` | — | Complete | 42c09823 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL16 | Lint says what it did not verify, and the verdict does not depend on the directory name | P1 | lint | L | `src/graph/load.mjs`, `src/graph/speccheck.mjs`, `src/commands/graph.mjs`, `src/commands/spec.mjs` | CL15 | Complete | b9de4f31 · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · adds --strict, and accepts [<registry>] and --registry |
| CL17 | One frontmatter reader that follows the YAML a skill file may use | P1 | lint | M | `src/graph/spec.mjs`, `src/text/frontmatter.mjs`, `src/projection/disclosure.mjs` | — | Complete | 6494025c · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) |
| CL18 | The lint wiring does what its name says: help, remedies and the scripts | P1 | lint | M | `src/commands/help.mjs`, `src/commands/graph.mjs`, `package.json` | CL16 | Complete | f74eed2d · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · lint:imports no longer passes --fix; fix:imports repairs |
| CL19 | Registry integrity gaps and report text | P2 | lint | M | `src/graph/load.mjs`, `src/commands/graph.mjs`, `src/graph/spec.mjs` | CL16,CL17 | Complete | 863d6e8d · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · an unregistered skill is now a registry error (exit 4) |
| CL20 | A script gate's recorded pass is reused only for the working tree it ran on | P1 | hooks | M | `src/ledger/index.mjs`, `src/hooks/dispatcher.mjs` | — | Complete | 654d7c6f · test: node scripts/run-tests.mjs gate (397 files, exit 0, merged tree) · a working-tree gate is reused only when the recorded pass has the same worktreeTree and either the same indexTree or worktreeTree equal to indexTree |
| CL21 | A checker registry replaces the string switches | P2 | checkers | L | `src/kernel/checks.mjs` | CL04,CL07 | Complete | caa09d82 · test: node scripts/run-tests.mjs gate (397 files, exit 0, tree at 06a7f8b6) · validate is not a row field because the argument kind owns it; needs gained 'none'; CHECK_NON_BLOCKING in sync.mjs stays until CL22, pinned to the table by test |
| CL22 | One finding registry: severity, blocking, explain and remedy beside the code | P2 | gate | L | `src/kernel/finding-registry.mjs`, `src/commands/sync.mjs`, `src/explain.mjs` | CL13,CL21 | Complete | 26f7bc7f · test: node scripts/run-tests.mjs gate (400 files, exit 0, tree at dd5e4e04) · landed as three commits, 7129b598 (the table), 900829e2 (weight, severity and slots read from it) and 26f7bc7f (explanations and remedies derived); sync.mjs 775 to 709 lines and explain.mjs 903 to 338; explain answers four toolchain codes it never did; rulesOk keeps its positional capture point, and only the gates slot drives code; the record is ADR-333, renumbered before landing because another change in flight took the number it was written under, so the `Refs:` trailers of the three CL22 commits cite that earlier number and mean this record |
| CL23 | One report and exit contract for every lint, with rules as table rows | P2 | lint | L | `src/commands/graph.mjs`, `src/commands/plan.mjs`, `src/commands/decide.mjs`, `src/graph/load.mjs` | CL19 | Complete | 9485aafd · test: node scripts/run-tests.mjs gate (399 files, exit 0, tree at 56461a40) · exit codes unchanged (graph 4, plan 1, decide 1, conf 3); JSON keys added, none removed; pack lint is not on the table |
| CL24 | One pins-versus-disk verifier and one resolved context for root, registry and workspace | P2 | lint | M | `src/graph/load.mjs`, `src/graph/speccheck.mjs`, `src/workspace.mjs` | CL16 | Complete | ab3b91d5 · test: node scripts/run-tests.mjs gate (399 files, exit 0, tree at 56461a40) · a localSkills pin that has drifted now fails lint with exit 4 (ADR-329); the simt-commands pin was re-recorded with skills install and docs-commands now re-records it on regeneration |
| CL25 | A graph policy table, and language coverage declared as data | P2 | checkers | L | `src/kernel/graph-invariants.mjs`, `src/manifest/architecture.mjs`, `src/index/extract.mjs` | CL07 | Complete | 007077df · test: node scripts/run-tests.mjs gate (397 files, exit 0, tree at 06a7f8b6) · statuses replaces a row-level blocking; a new limit is one row plus its runner, and until CL22 its advisory statuses also need CHECK_NON_BLOCKING and an explain row; one-line import edit in src/manifest/schema.mjs |
| CL26 | A validated command-reference helper for remedy strings | P2 | gate | M | `src/name.mjs`, `src/commands/spec.mjs`, `test/naming.test.mjs` | CL16 | Complete | 59cc58fb · test: node scripts/run-tests.mjs gate (400 files, exit 0, tree at dd5e4e04) · the scan covers about 900 references in src, scripts and bin and about 275 in rules, skills and agents, and flagged none: the nonexistent ci command the review cites is node scripts/ci.mjs, which exists; it fails on a seeded bad command and flag; cmd() carries the registry remedies, about 790 other interpolations are checked by the scan and not rewritten |

### CL01 — A git failure no longer makes the git-backed checkers pass

**Observed.** [`runDeclaredChecks`](../../src/kernel/checks.mjs) turns any error from `readWorktreeState` into "no git state" when no graph policy is on, and [`workDiff`](../../src/kernel/checks.mjs) swallows every `git diff` failure.

- **No git on `PATH`.** The fixture with 3 findings and exit 1 prints `CURRENT AGENTS.md` and exits 0 with `PATH=/nonexistent`. A `node:alpine` CI image has no git. Observed.
- **Corrupt index.** `head -c 100 /dev/urandom > .git/index` gives the same green result. With `limits.graph` set the same index crashes the run with `ERROR 1 … index file corrupt` and remedy `run: simt --help`. Observed (green case), observed by reviewer (crash).
- **Not a git repository.** `max-file-lines`, `forbid-regex` and `forbidden-path-edit` are skipped without a word while the region says "Enforced: by `simt check`". A repository with no commits does flag the same file. Observed by reviewer.

**Change.** Tolerate one case only: the directory is not a git repository. Report every other git failure as a blocking finding whose detail names the git error and whose remedy names the repair. In a directory that is not a repository, emit a non-blocking `check-skipped` finding that names the checkers that did not run, so a repository told "Enforced" is told when it is not. Use one rule for graph and non-graph runs. This changes the verdict for a repository whose git state could not be read: it fails where it passed.

**Accept.** With `git` off `PATH`, with a corrupt index and outside a repository, `check` reports a finding for each and never prints a bare `CURRENT` for a repository it could not read. The graph and non-graph paths give the same finding for the same failure. A repository with no commits keeps its current findings.

**Files.** `src/kernel/checks.mjs`, `src/index/live.mjs`, `src/sys/git.mjs`, `src/explain.mjs` (the new statuses).

**Verify.** `node --test test/checks.test.mjs test/check-incremental.test.mjs test/explain.test.mjs`

### CL02 — Read the work-tree change set once, from git's raw output

**Observed.** The two diff checkers run `git diff --no-ext-diff --unified=0 HEAD` once per marker and parse its text with a pattern that needs `a/` and `b/` prefixes.

- **Prefix configuration.** With `diff.noprefix`, `diff.mnemonicPrefix` or `diff.srcPrefix`/`dstPrefix` set, `parseDiff` finds no file and both checkers return nothing. The fixture drops from three findings to one. Observed.
- **Large diff.** A diff over the 8 MiB `maxBuffer` throws, and the salvage of `error.stdout` is dead because [`git()`](../../src/sys/git.mjs) attaches only `stderr`. A 10.6 MB append to an unrelated tracked file removed a `FORBIDDEN-PATH` finding in one fixture and both findings in another. Observed by two reviewers independently.
- **No commits.** `git diff HEAD` fails when `HEAD` does not exist, so a staged `TODO` and a staged edit under `vendor/` are missed while the same files untracked are caught. Observed.
- **Renames.** `git mv vendor/v.txt other/v.txt` records only the new path, so an edit that leaves the forbidden path is invisible. Observed by reviewer.
- **Lines starting `++`.** An added line `++i; // TODO` is dropped because the diff line `+++…` is read as a header. Observed.
- **CRLF.** Added lines keep `\r`, so a pattern ending `TODO$` misses. Observed by reviewer.
- **Cost.** Twenty diff markers cause about 22 `git diff HEAD` and 22 `ls-files --others` spawns, each re-reading untracked files. Observed by reviewer.

**Change.** Build one `ChangeSet` per run from `git diff --raw -z` and `--numstat -z` against `HEAD`, or against the empty tree when there is none: `{path, oldPath, status, addedLines()}`. Pass explicit prefixes and `--no-textconv`, read added lines per file with a bound, and treat an overflow as a blocking finding rather than an empty diff. All three diff-reading checkers and `worktreeChanges` read that set, in `src/kernel/change-set.mjs`.

**Accept.** Each case above has a fixture that produces its finding. A diff over the buffer yields an overflow finding, never silence. `git mv` out of a forbidden path is a finding naming both paths. A run spawns the diff once however many markers there are.

**Files.** `src/kernel/checks.mjs`, `src/kernel/change-set.mjs`, `src/sys/git.mjs`.

**Verify.** `node --test test/checks.test.mjs test/check-incremental.test.mjs test/check-knowledge.test.mjs`

### CL03 — Parse a marker's argument to its closing `-->` and apply markers to list items only

**Observed.** [`MARKER`](../../src/kernel/checks.mjs) is `<!--\s*simt-check:\s*([^>]*?)\s*-->`, so an argument containing `>` does not match.

- **Inert and leaked.** `forbid-regex Array<any>` is never a checker, `checkDefect` sees no marker, `check` stays green with `Array<any>` added, and the raw comment is copied into the receiving repository's AGENTS.md. Observed.
- **Whitespace.** `parseCheck` collapses runs of whitespace, so `forbid-regex a  b` becomes `a b`. Observed by reviewer.
- **Non-list markers.** A marker outside a list item replaces its whole blank-line block: in a table, one row replaced the table with `Enforced:…`. Observed by reviewer.
- **Fences.** Fence tracking ignores fence length, so a four-backtick fence with a three-backtick sample folds the sample and registers a phantom `required-file X`; an unclosed fence swallows later markers. Observed by reviewer.

**Change.** Read the argument up to the first `-->`, report any leftover `simt-check:` text as a defect, keep the argument byte-for-byte, accept a marker only on a list item, and track fence length. A rule that carried an inert marker now fails the gate with a defect naming it.

**Accept.** `Array<any>` is enforced and does not reach the projection. A marker in a table or heading is a defect. A four-backtick fence is one fence. An unclosed fence is a defect.

**Files.** `src/kernel/checks.mjs`.

**Verify.** `node --test test/checks.test.mjs test/rules.test.mjs`

### CL04 — Normalise the `forbidden-path-edit` path and refuse a glob

**Observed.** Matching is `path === arg || path.startsWith(arg + '/')`, and `parseCheck` accepts any argument. `vendor/`, `./vendor` and `vendor/**` never match an edit of `vendor/v.txt`; only `vendor` does. Observed (`vendor/`), observed by reviewer (the others).

**Change.** Strip a leading `./` and a trailing `/`, refuse an argument containing a glob character as a defect that names the key, and report `required-file` the same way. No glob support is added here; CL06 owns the one path matcher.

**Accept.** `vendor/` and `./vendor` fire like `vendor`; `vendor/**` is a defect naming the marker.

**Files.** `src/kernel/checks.mjs`.

**Verify.** `node --test test/checks.test.mjs`

### CL05 — Count lines in every tracked file the exemption does not name

**Observed.** The line counter reads paths through the content reader's deny list, which exempts any path with a `.git`, `.simt` or `node_modules` segment.

- **`.simt/`.** A tracked 1500-line `.simt/docs/plans/0001-big.md` produces no finding; the same file at `docs-big.md` does. `.simt/docs/<kind>` is the documented default location for trackers. Observed.
- **Generated.** The generated exemption is `source.includes('simt:generated')`, so a 1100-line `.py` whose only mention is a comment is exempt. ADR-088 says the exemption is the generated-region marker. Observed.
- **Path spaces.** With `--root` below the git toplevel, `ls-files` is relative to the root and `status --porcelain` to the toplevel, so an untracked 1500-line file and an unstaged edit were both missed. Observed by reviewer.
- **Text files.** `excludeTextFiles` exempts any file under a `doc/` or `docs/` directory, code included: a 1500-line `docs/example.py` is exempt. Observed by reviewer.

**Change.** Give the line counter its own path policy, and keep the secret-scan deny list for content reads. Test for the generated marker by line, using the region parser the tool already has. Ask git for paths relative to the root. Apply `excludeTextFiles` by extension only.

**Accept.** A tracked file under `.simt/` over the ceiling is a finding. A comment that mentions the marker does not exempt a file. `check --root sub` and a standalone copy agree. A `.py` under `docs/` is counted.

**Files.** `src/index/live.mjs`, `src/kernel/check-sources.mjs`, `src/index/source-lines.mjs`.

**Verify.** `node --test test/checks.test.mjs test/check-incremental.test.mjs test/index-live-overlay.test.mjs`

### CL06 — One file-length policy for the check, the hook and the manifest schema

**Observed.** The policy is implemented three times and the copies disagree.

- **Defaults.** `800`/`1000` appear in [`checks.mjs`](../../src/kernel/checks.mjs), [`manifest.mjs`](../../src/projection/manifest.mjs) and [`post.mjs`](../../src/agenthooks/post.mjs).
- **The hook reads keys the schema does not have.** `post.mjs` reads `limits.fileLines.review` and `.max`, which `src/manifest/schema.mjs` does not define; it never reads `error`. A repository with `error: 600` is warned at 600 by `check` and at 1000 by the hook, and a repository with `warn: 1200` is nagged from 800. Source.
- **Different exemptions.** The hook's `exclude` is an exact match, where `check` takes a prefix, and it ignores `excludeTextFiles` and the generated marker. Source.
- **Partial configuration.** The schema requires both `warn` and `error`, so `{ "exclude": [...] }` alone is `manifest-invalid`, although ADR-300 says the check falls back to the default for a tier the manifest has not named. Nested unknown keys such as `excludeTextFile: true` are accepted and ignored. Observed by reviewer.
- **`exclude` has no unused-entry report.** `gen/**`, `./gen` and `/gen` match nothing and nothing says so. Observed by reviewer.

**Change.** Add `src/limits/file-lines.mjs` exporting the defaults, `readFileLinesPolicy(manifest)` returning `{warn, error, exempt(path, facts)}`, and its validator. The check, the hook, `init` and the schema call it; the schema accepts a partial block, rejects unknown nested keys and reports an `exclude` entry that matches no tracked path as advisory. Document the keys in `docs/reference/manifest.md`. A manifest that was `manifest-invalid` for a partial block becomes valid; one with a misspelled nested key becomes invalid.

**Accept.** One module holds the numbers. The hook and `check` agree on the same file for `error: 600`. `{exclude}` alone validates. An unused `exclude` entry is advisory.

**Files.** `src/limits/file-lines.mjs`, `src/kernel/checks.mjs`, `src/agenthooks/post.mjs`, `src/projection/manifest.mjs`, `src/manifest/schema.mjs`, `docs/reference/manifest.md`.

**Verify.** `node --test test/checks.test.mjs test/manifest-schema.test.mjs test/agenthooks-delivery.test.mjs test/init.test.mjs`

### CL07 — A graph check says what it cannot see, and its remedies resolve

**Observed.**

- **Blind languages.** `BY_LANG` extracts imports for 11 languages. A C `#include` cycle and a PHP `require_once` cycle with `cycles: true` and `brokenImports: true` leave `check` green, and `graph-coverage-warn` is emitted only by `deadExports`. Observed by reviewer.
- **Circular remedy.** `INVALID simt.json cannot read the import graph` names simt.json, drops the underlying error, and its remedy `run simt index` exits 5 on a corrupt index with `REMEDY run this inside a git repository`. Observed by reviewer.
- **Remedies that name no key.** `check-unbuilt` says "leave the instruction in the rule", where `explain` says to declare `architecture`; `forbidden-path` says "edit the source the rule names", which a rule like "don't edit vendor/" does not; the hub-fan remedy names neither `maxFanIn` nor `maxFanOut`. Observed by reviewer.
- **Triple report.** One violating import is reported once per layer rule, forbid rule and transitive witness. Observed by reviewer.

**Change.** When any graph policy is on, report each tracked source language with no extractor as an advisory `graph-coverage-warn`. Carry the index error into the finding and name the file to delete. Make each remedy name the key and the file it edits. Collapse duplicate reports of one import.

**Accept.** A C cycle with the policy on produces the advisory. A corrupt index names the index file. Each remedy is asserted against `explain`.

**Files.** `src/kernel/graph-invariants.mjs`, `src/kernel/graph-checks.mjs`, `src/kernel/checks.mjs`, `src/explain.mjs`.

**Verify.** `node --test test/check-graph-invariants.test.mjs test/check-architecture.test.mjs test/checks.test.mjs test/explain.test.mjs`

### CL08 — A CRLF or fenced AGENTS.md keeps exactly one region

**Observed.**

- **CRLF.** [`markers.mjs`](../../src/projection/markers.mjs) anchors the HTML marker with `-->$` and allows no `\r`. `sed 's/$/\r/'` on an adopted AGENTS.md gives `UNMANAGED no generated region`, and its remedy `sync --yes` appended a second region (one `simt:begin` became two). Observed.
- **Unclosed fence.** With an unclosed code fence before the region, `parse` ignores markers inside the fence, `check` says `UNMANAGED`, and each `sync --yes` appends another region (16851 → 33679 → 50507 bytes). Observed by reviewer.
- **Dead branch.** "more than one region" is unreachable, because the nested-marker checks return first. Observed by reviewer.

**Change.** Strip `\r` per line when parsing and keep the file's line endings when writing. After `inject`, parse the result and report `malformed`, naming the fence line, rather than append. Give `MALFORMED` and `UNREADABLE` a remedy and print the line in text output.

**Accept.** A CRLF file is current after one sync and keeps its endings. An unclosed fence is reported, and `sync --yes` leaves one region.

**Files.** `src/projection/markers.mjs`, `src/projection/region.mjs`.

**Verify.** `node --test test/markers.test.mjs test/project.test.mjs test/loaders.test.mjs`

### CL09 — One check-state record: written best-effort, only for a plain run, read with a staleness test everywhere

**Observed by reviewer.**

- **Green while red.** `check` in a repository with no commits stores `head: null`; the stale test requires both heads non-null, so that record never goes stale. After a commit that replaces AGENTS.md, `status --line` still prints `simt PASS ✓rules` while `check` says `UNMANAGED`. `pr-body` and the agent prompt's `GATE STATUS` header read the record with no staleness test at all.
- **A write aborts the gate.** `writeCheckCache` is awaited without a catch. With .simt/local read-only, a green repository exits 1 with `ERROR 1 EACCES` and no findings.
- **A write in the wrong place.** `check --root ./typo` creates `typo/.simt/local/` and adds `MANIFEST-INVALID … ENOENT`; `check src` leaves `?? src/` in an adopted repository.
- **Runs that change the inputs still write.** `check --surfaces claude`, `--frozen` and `--dry-run` write the record, so `status --line` can read `FAIL ✗rules` for a repository whose default gate passes. Only `--changed` is excluded.
- **A scoped run is unlabelled.** On a clean tree with cycles, `check --changed` gives `ok: true` and exit 0, and `check` gives exit 1; neither the text nor the JSON says the run was scoped. The MCP `check` description is stale. Observed by reviewer; the fixture is theirs.

**Change.** One `readCheckState(root)` returning `{record, stale}` is used by `status --line`, `pr-body` and the agent prompt. A null head against a non-null head is stale. The write is best-effort, happens only for a plain run in a root that has a manifest, and failure to write is a note, never a failure. A root that does not exist fails fast. `check --changed` reports `scoped: true` and the count of files it examined in both JSON and text.

**Accept.** Each case above has a test; `status --line` cannot print `PASS` for a tree `check` fails; a read-only .simt/local leaves the verdict unchanged.

**Files.** `src/commands/sync.mjs`, `src/status.mjs`, `src/commands/status.mjs`, `src/status-snapshot.mjs`, `src/prbody.mjs`, `src/agenthooks/prompt.mjs`, `src/mcp/tools-facts.mjs`, `src/mcp/schemas.mjs`.

**Verify.** `node --test test/status.test.mjs test/prbody.test.mjs test/mcp.test.mjs test/check-incremental.test.mjs`

### CL10 — Gate remedies resolve, repo-local profile typos fail, and the verdict does not depend on `PATH`

**Observed by reviewer.**

- **A remedy that names no gate.** For an unknown gate name the remedy reads `remove "the gate" from the gates list in simt.json, then add "the gate" to gates.preCommit…`, because `getGate` returns null and the text falls back to a literal. Reproduce with `gates.preCommit: ["lintt"]`.
- **Silent profile typos.** `describeDefect` validates only array-valued `simt-applies`: `simt-applies: alway` or a scalar `has-readme` leaves the profile unapplied with `CURRENT`; a scalar `simt-scope: src/**` becomes an eager rule; the unknown-key message omits `simt-priority`.
- **`PATH`.** `workflowResolvable` passes when `simt` is on `PATH`, so the same tree is green locally and `UNRESOLVABLE` in CI. The no-package.json remedy names no command and spells `simt` instead of the configured name.

**Change.** Pass the declared gate name through to the remedy. Validate the type of every `simt-*` key and list the valid keys in the unknown-key message. Resolve the workflow by what the repository declares, not by what is on `PATH`, and make the remedy name the command and path.

**Accept.** A misspelt gate names itself and suggests the nearest declared gate. A scalar `simt-applies` is a blocking `invalid`. The workflow finding is the same with and without `simt` on `PATH`.

**Files.** `src/gates/index.mjs`, `src/projection/project.mjs`, `src/projection/rules.mjs`.

**Verify.** `node --test test/gates-e2e.test.mjs test/rules.test.mjs test/project.test.mjs test/ci.test.mjs`

### CL11 — A bad lock file is a finding; dead sets and stale comments go

**Observed by reviewer.**

- **Crash.** `simt.lock.json` as a directory, or unreadable, makes a plain `check` print `ERROR … remedy: run: simt --help`; a lock containing `null` reports `Cannot read properties of null (reading 'version')`; `version: 2` is accepted against the comment that says an unknown version is a lock it cannot judge.
- **Dead code.** `SYNC_NON_BLOCKING` is read only by `test/surfaces.test.mjs`, and `syncCommand` never reads it, so its comment about what `sync` refuses misdescribes it. `ctx` is passed to `checkTargets` and ignored, and one `check` spawns six `git ls-files --cached` for six `fingerprint` calls.
- **Stale text.** The `status` header names `.simt/check.json` (the path is `.simt/local/check.json`); two docblocks in `manifest.mjs` sit on the wrong functions; a dependabot header names a `ci` command that does not exist.

**Change.** Report an unreadable, non-object or unknown-version lock as `lock-unreadable`. Thread `ctx` through `checkTargets` so one run fingerprints once. Delete `SYNC_NON_BLOCKING` with the test that pins it, move the docblocks, correct the paths and name only commands that exist.

**Accept.** Each lock shape is a finding with a remedy. A `check` spawns `ls-files --cached` once.

**Files.** `src/projection/lock.mjs`, `src/projection/lock-file.mjs`, `src/commands/sync.mjs`, `src/projection/manifest.mjs`, `src/ci/dependabot.mjs`.

**Verify.** `node --test test/lock.test.mjs test/surfaces.test.mjs test/ci-dependabot.test.mjs`

### CL12 — `doctor` reports an unreadable root instead of crashing

**Observed.** `simt doctor --root <missing directory>` (and a path to a file) prints `ERROR 1 Cannot read properties of undefined (reading 'some')` with remedy `run: simt --help`; `--json` gives `{"ok":false,"error":"Cannot read properties of undefined (reading 'some')"}`. [`collectFindings`](../../src/commands/doctor.mjs) returns the bare `findings` array on a classification failure, where its caller destructures `{ findings, decisions }`, so the `fingerprint` finding written for this case is dead.

**Change.** Return `{ findings, decisions: null }` on that path. The existing `result.error` branches in `runDoctor` then print `<root>: <error>` and exit with the configuration code.

**Accept.** `doctor --root <missing>` prints the root and the reason, exits with the configuration code, and `--json` carries the `fingerprint` finding.

**Files.** `src/commands/doctor.mjs`.

**Verify.** `node --test test/diagnose.test.mjs test/mcp.test.mjs`

### CL13 — `doctor` reports what `check` fails on, exits by severity, and its ids resolve in `explain`

**Observed.** `doctor` collects its own findings beside `check`'s, so the two disagree about one repository.

- **Severity does not set the exit.** Two records sharing ADR-001 give `decision-duplicate-key` with `severity: "error"`, `ok: true` and exit 0, where `check` exits 1. The exit code is `CONFIG` only for three named ids.
- **Failures `check` reports that `doctor` does not.** `VERSION-MISMATCH` (a pin of another release), `DRIFT` (a hand edit inside the generated region), `GATE-CWD-MISSING` and `UNKNOWN-GATE-CWD`. `doctor` is silent and exits 0 for each. Source for the ecosystem-record, pack, manifest-drift and knowledge-input findings, which `doctor` also never calls.
- **Ids that cannot be explained.** `hooks-incomplete`, `slice-state-drift`, `slice-lease-expired`, `manifest-stale`, `decision-index-stale`, `journal-unignored`, `hooks-takeover` and `shared-copy` give `unknown finding code`. A test pins every `check` status to an `explain` entry and none covers `doctor`.

**Change.** Move the installation findings `check` already assembles (version pin, gate placement, ecosystem records, packs, manifest drift) into `src/kernel/installation-findings.mjs`, and call them from both commands; `doctor` also reports the region state. The exit code is `CONFIG` when any finding has `severity: "error"`, replacing the list of ids. Register every `doctor` id in `explain`, and extend the test that pins `check` statuses to cover them. A `doctor` that exited 0 on a failing repository now exits non-zero.

**Accept.** For each case above `doctor` reports the finding and exits as `check` does. `explain <id>` answers for every `doctor` id.

**Files.** `src/commands/doctor.mjs`, `src/kernel/installation-findings.mjs`, `src/commands/sync.mjs`, `src/explain.mjs`.

**Verify.** `node --test test/diagnose.test.mjs test/explain.test.mjs test/surfaces.test.mjs test/gate-cwd.test.mjs`

### CL14 — A corrupt lease store and a failed slice status show up in `doctor`; the header stops describing steps

**Observed.** A `.simt/local/leases.json` that is not JSON makes `readLeases` return `{error}`; `collectSliceStatus` reads `leaseRead.leases ?? []` and drops the error, `slice status` prints `(none active)`, and `doctor` reports nothing. `sliceDiagnosis` also swallows a failure of `collectSliceStatus` itself with `.catch(() => null)`. The `doctor.mjs` header still describes "Step 3 of the implementation sequence" and a sentence that begins "adds the findings table", and one block in `collectFindings` sits on one line after a semicolon with a different indent.

**Change.** Carry the lease error into the slice status and report it as a `slice-lease-unreadable` finding that names the file, with the remedy of moving it aside. Report a `collectSliceStatus` failure as a warning instead of an empty result. Replace the header with what the command does now.

**Accept.** A corrupt lease file is a finding in `doctor` and a line in `slice status`; the header describes the current command.

**Files.** `src/commands/doctor.mjs`, `src/commands/slice-ops.mjs`.

**Verify.** `node --test test/diagnose.test.mjs test/slice-ops.test.mjs test/lease.test.mjs`

### CL15 — `graph lint` reports a malformed registry instead of crashing

**Observed.** `{}`, `[]` and `{"version":2}` make text-mode `graph lint` print `Cannot read properties of undefined (reading 'length')` with remedy `run: simt --help` and exit 1, while `--json` gives a clean exit 4. `null` crashes both modes. Observed (all four).

**Change.** Validate the shape of the whole registry before reading it: an object, `skills` and `capabilities` arrays of objects, and each source an object. Every failure is a registry error with exit 4 in both modes.

**Accept.** Each input above gives exit 4 and a message naming the field, in text and JSON.

**Files.** `src/commands/graph.mjs`, `src/graph/load.mjs`.

**Verify.** `node --test test/graph.test.mjs test/graphspec.test.mjs`

### CL16 — Lint says what it did not verify, and the verdict does not depend on the directory name

**Observed by reviewer.**

- **`verified` is a claim about any repository.** `verified = members` is true when any repository the registry names exists. In this checkout it is true only because the registry names `simt-dev` itself, and everything measured comes from the package root, so zero workspace sources are verified: `WARN 3`, 8 of 10 sources carry no digest and two siblings are "not in the workspace".
- **Labels no reader can resolve.** `repo-06` and `repo-07` are pseudonyms defined only in a commit message, so the warning is permanent and unfixable for any reader.
- **The verdict depends on the directory.** A copy at `…/clean/simt-dev` prints `verified … checked`; a copy at `…/clean2/checkout` prints `NOT checked` and `OK structural checks only`. `--spec` checks 2 skills in one and 0 in the other. The exit code is 0 in both.
- **Workspace follows the working directory.** From `src/` the same registry prints `NOT checked … no workspace configured`.
- **Unverified is always green.** There is no strict mode.

**Change.** `verified` means every declared source was measured. Name unmeasured sources by their declared repository name, and drop the pseudonyms. Resolve the workspace and the registry from the repository root, not the working directory. Add `--strict`, as `plan lint` has, which makes an unmeasured source a failure. Without it the exit stays 0, and the first line says "structural checks only".

**Accept.** The verdict line is the same in a copy named differently and from a subdirectory. `--strict` fails when a source is unmeasured.

**Files.** `src/graph/load.mjs`, `src/graph/speccheck.mjs`, `src/commands/graph.mjs`, `src/commands/spec.mjs`.

**Verify.** `node --test test/graph.test.mjs test/graphspec.test.mjs test/workspace.test.mjs test/help.test.mjs`

### CL17 — One frontmatter reader that follows the YAML a skill file may use

**Observed.** [`readFrontmatter`](../../src/graph/spec.mjs) returns `"Use when releasing a package: cutting a version,"` for a plain two-line description (observed), so a longer description passes `--spec` and a short first line gives a false "16 characters" warning.

- **Quoted scalars.** A double-quoted multi-line value keeps a stray `"`, and ` #` inside quotes truncates (`"Use … C # code"`). A folded `>` scalar stops at the first blank line and `>2` is read as the value `>2`. Observed by reviewer.
- **It ships.** `projection/disclosure.mjs` calls the same function, so truncated trigger text is projected into every adopter's AGENTS.md. Observed by reviewer.
- **Dead check.** The `metadata` string test in `spec.mjs` cannot fire, because `scalar()` always returns a string. The closing `---` is not anchored to a full line.

**Change.** Read frontmatter with one scalar reader that handles plain, single- and double-quoted scalars across lines, quote-aware comments and block scalars, and anchor the closing delimiter. Disclosure and `--spec` both use it. A description that was truncated now projects whole, so the disclosure section of a region can change; the change is the correction.

**Accept.** Each case above reads as the YAML specifies; `projectedSkill` returns the full description.

**Files.** `src/graph/spec.mjs`, `src/text/frontmatter.mjs`, `src/projection/disclosure.mjs`.

**Verify.** `node --test test/graphspec.test.mjs test/disclosure.test.mjs test/graph.test.mjs`

### CL18 — The lint wiring does what its name says: help, remedies and the scripts

**Observed by reviewer.**

- **Help and remedies that do not resolve.** `help.mjs` documents `--registry <path>` for `graph lint`, which exits 2 as refused. `help graph lint` omits the `[<registry>]` positional that the exit-4 remedy `run: simt graph lint <path-to-registry>` depends on. The `SIMT_DEV_WORKSPACE` option in the workspace remedy is a no-op unless the manifest declares a workspace. The `no sha256` warning names no command that writes a digest. `graph.mjs` claims a skill directory can be linted without a registry, and `graph lint <skilldir> --spec agentskills` fails with `EISDIR … invalid JSON`.
- **`lint` does not lint code.** The `lint` script and the only pre-commit gate is the registry check. `lint:imports` is `eslint --fix src packages bin test scripts`, a script named lint that rewrites files, wired to no gate. eslint enforces one rule on `**/*.mjs`, and the 17 shipped `src/studio/public/*.js` modules have none. eslint 10.15.0 without `--fix` on a copy: 976 files, 0 errors, 0 warnings.

**Change.** Make help, usage and remedies match what the command accepts, and give the digest warning a remedy that exists. Rename `lint:imports` to a check that does not write and add a separate `fix` script that does. Document what the `lint` gate runs.

**Accept.** Each documented flag is accepted, each remedy resolves, and no script named lint writes a file.

**Files.** `src/commands/help.mjs`, `src/commands/graph.mjs`, `package.json`.

**Verify.** `node --test test/help.test.mjs test/graph.test.mjs test/spec.test.mjs`

### CL19 — Registry integrity gaps and report text

**Observed by reviewer.**

- **Gaps.** A skill on disk that is not in the registry passes, with and without `--spec`. A skill with no `name`, or the names `../evil name` and `Good_Skill`, passes. The registry `name` is never compared to the `SKILL.md` name; duplicate capability ids pass; a `source.path` of `../beta/skills/other` passes; `skill.bytes` of 5 against 126 passes; `deferredThreshold: "abc"` passes; `bytes:0` gives an error and a second message that there is nothing to compare.
- **Report text.** `deferred 0 over undefined bytes` when the threshold is omitted; the count uses the `deferred` flag rather than bytes; an empty workspace prints `names ()`; ambiguous members are listed in `readdir` order.
- **Disk errors.** Every error code is followed by "registry points at a path that does not exist", including `EACCES`, `EISDIR` and a dangling symlink. A file symlink out of the tree is followed and counted; a directory symlink gives `EISDIR`. A stray `.DS_Store` fails the byte count with no hint about the extra file.
- **Spec checks.** `description.length` counts UTF-16 units, so 600 emoji give 1200; the "body is ~N tokens" count includes the frontmatter; `compatibility: ""` is not flagged.

**Change.** Add the missing integrity checks as findings with remedies, give the report one default threshold, count bytes, sort ambiguous members, map error codes to plain text, name the unexpected entry, and count code points.

**Accept.** Each gap is a failing finding on a fixture, and each report line is correct for an omitted threshold.

**Files.** `src/graph/load.mjs`, `src/commands/graph.mjs`, `src/graph/spec.mjs`.

**Verify.** `node --test test/graph.test.mjs test/graphspec.test.mjs`

### CL20 — A script gate's recorded pass is reused only for the working tree it ran on

**Observed by reviewer.** The pre-commit `lint` gate is a script gate: it runs `npm run lint` in the working tree. [`passEntryForGate`](../../src/ledger/index.mjs) matches an earlier pass on `indexTree` alone, and the entry already records `worktreeTree`.

- Stage an edit to a skill, fix the registry only in the working tree and leave that unstaged: the hook prints `PASSED lint`. Checking out the index and running `graph lint` there fails (`declared 5481 bytes, on disk 5501`).
- Revert the working-tree registry so the working tree fails as well, and the hook prints `SKIPPED lint already passed on staged tree … (ledger) [ADR-281]`.
- A commit can therefore land a registry that fails lint in a fresh checkout. The same code path serves the `test` and `typecheck` gates.

The comment on `passEntriesFor` already names this defect for the pre-push skip ("a pass recorded on a working tree with a different index matched the staged tree"). Pre-commit script gates still use the index-only match.

**Change.** A script or command gate's recorded pass skips a run only when the entry's `worktreeTree` and `indexTree` both equal the current ones, or the working tree equals the index. A staged-file gate keeps the index match, because it reads only staged bytes. A run that previously skipped now runs.

**Accept.** The sequence above runs the gate at the second commit. A gate on a clean tree still skips.

**Files.** `src/ledger/index.mjs`, `src/hooks/dispatcher.mjs`.

**Verify.** `node --test test/hooks-dispatcher.test.mjs test/gate-ledger.test.mjs test/ledger-v2.test.mjs`

### CL21 — A checker registry replaces the string switches

**Observed (source).** A new checker is a four-file edit: [`RUNNABLE`](../../src/kernel/checks.mjs), the `checkSummary` switch, the `runDeclaredChecks` and `runOne` chains, the `parseCheck` branches, plus `CHECK_NON_BLOCKING` in `sync.mjs` and a prose entry in `explain.mjs`.

**Change.** `CHECKERS[name] = {arg: 'none' | 'path' | 'regex', validate, summary(arg), needs: 'diff' | 'worktree' | 'graph', run, statuses}`. The parser, folder, runner and non-blocking set derive from it, and the runner materialises each `needs` once. Deferred: no reviewed defect depends on it, and CL01–CL04 already centralise the diff read and the argument validation.

**Accept.** Adding a checker is one table row and one test.

**Files.** `src/kernel/checks.mjs`.

**Verify.** `node --test test/checks.test.mjs`

### CL22 — One finding registry: severity, blocking, explain and remedy beside the code

**Observed (source).** The blocking policy is a hand-kept pair of sets in `sync.mjs` with about ten lines of comment each; `GRAPH_ADVISORIES` and `DECISION_ADVISORY` are separate constants; decisions carry their own `blocking`; `hub-fan${side}-warn` is built dynamically; `explain.mjs` holds 79 rows whose `fix` text repeats the producers' remedies, covered only by a scan for `status:` literals; and `doctor` has its own ids and severities. After CL13 `doctor` and `check` agree by construction for the findings they share; this row removes the second place the policy is written.

**Change.** A table `status → {severity, blocking, slot, explain, remedy(params)}` from which the exit code, the cache slots, the warning counts and `explain` derive. Deferred: CL13 closes the doctor disagreement, and this refactor touches every producer.

**Accept.** A status cannot exist without a table row; the non-blocking set is derived.

**Files.** `src/kernel/finding-registry.mjs`, `src/commands/sync.mjs`, `src/explain.mjs`.

**Verify.** `node --test test/surfaces.test.mjs test/explain.test.mjs test/check-graph-invariants.test.mjs`

### CL23 — One report and exit contract for every lint, with rules as table rows

**Observed (source).** `graph lint` reports `errors[]` and `warnings[]` strings and exits 4; `plan lint` reports `{severity, code, path, line, message, remedy}`, exits 1 and has `--strict`; `decide lint` reports `{status, file, detail, remedy}` and exits 1; `conf lint` reports `problems`. `lintRegistry` is one function of inline checks and the spec rules are constants, so a new rule or a second spec is a five-file edit.

**Change.** `emitReport({command, findings, strict})` over `{code, severity, subject, detail, remedy}` with one exit table, codes registered for `explain`, and rules as `{code, severity, subject, check}` rows. Deferred: it changes the output of four commands.

**Accept.** The four lints share a report shape and exit table; graph lint findings have codes.

**Files.** `src/commands/graph.mjs`, `src/commands/plan.mjs`, `src/commands/decide.mjs`, `src/graph/load.mjs`.

**Verify.** `node --test test/graph.test.mjs test/plan-lint.test.mjs test/decide.test.mjs`

### CL24 — One pins-versus-disk verifier and one resolved context for root, registry and workspace

**Observed (source).** `lintSourcesOnDisk` is hard-wired to skill sources with a `PACKAGE_NAME` special case; `speccheck.mjs` resolves the same sources separately; `skillsinstall.mjs` and `resolve/source.mjs` measure again; simt.json `localSkills` carries `bytes` and `sha` pins nothing visibly checks (`simt-commands` pins 17439 bytes where the skill on disk is 18546). `workspace()`, `defaultRegistry` and `repoRegistryPath` each read the working directory or the implicit root.

**Change.** `verifyPins(entries, resolvers)` with resolvers for the package root, repository root and workspace member, and `{root, registry, workspace}` computed once. CL16 fixes the symptoms first. Deferred.

**Accept.** One verifier measures every pin, including `localSkills`.

**Files.** `src/graph/load.mjs`, `src/graph/speccheck.mjs`, `src/workspace.mjs`.

**Verify.** `node --test test/graph.test.mjs test/workspace.test.mjs test/install.test.mjs`

### CL25 — A graph policy table, and language coverage declared as data

**Observed (source).** `hasLimits` names each graph key, `graphInvariantFindings` dispatches by key and `graphLimitsProblem` validates by hand; import edges are fixed through `kind === 'import'`; `BY_LANG` and the Go and C# special cases declare no statement of which languages resolve imports.

**Change.** `GRAPH_POLICIES = {cycles: {validate, run, blocking, edgeKinds}, …}` from which enablement, validation, dispatch and the advisory list derive, and a per-language `{imports: 'resolved' | 'none'}` that CL07's coverage advisory reads. Deferred.

**Accept.** Adding a graph limit is a one-file edit.

**Files.** `src/kernel/graph-invariants.mjs`, `src/manifest/architecture.mjs`, `src/index/extract.mjs`.

**Verify.** `node --test test/check-graph-invariants.test.mjs test/check-architecture.test.mjs`

### CL26 — A validated command-reference helper for remedy strings

**Observed (source).** `${CLI} sync --yes` appears 40 times in 12 files and there are 515 `remedy:` sites; `test/naming.test.mjs` checks that the CLI name is interpolated, not that the command or flag exists. An automated sweep found one nonexistent command (`ci`, in a dependabot header), which shows the class.

**Change.** `cmd('sync', '--yes')` checks its path and flags against the command spec at test time and returns the string. Migrate incrementally. Deferred.

**Accept.** A remedy naming a command or flag the spec does not have fails a test.

**Files.** `src/name.mjs`, `src/commands/spec.mjs`, `test/naming.test.mjs`.

**Verify.** `node --test test/naming.test.mjs test/spec.test.mjs`

## 4. Genericity and refactor opportunities

The reviewers were asked to look for code that is written several times, or by name, where one table would do. Nine opportunities survived, ranked by the defects they remove.

| Rank | Opportunity | Where it is hard-coded today | Row |
| --- | --- | --- | --- |
| 1 | The work-tree change set read once | three diff readers, each spawning git and parsing text, beside a fourth in `live.mjs` | CL02 |
| 2 | One file-length policy | defaults in three modules; the hook reads keys the schema lacks | CL06 |
| 3 | One installation-findings source for `check` and `doctor` | two hand-ordered chains of `findings.push` | CL13 |
| 4 | One check-state record with one staleness test | the payload rebuilt for the CLI, MCP, cache, `pr-body` and the prompt | CL09 |
| 5 | One finding registry | blocking sets, `explain` rows and doctor ids | CL22 |
| 6 | A checker registry | five name switches in `checks.mjs` | CL21 |
| 7 | One report and exit contract across the four lints | four shapes and three exit codes | CL23 |
| 8 | One pins-versus-disk verifier | three measuring paths | CL24 |
| 9 | Graph policy and language coverage as data | key names and `BY_LANG` | CL25 |

Rows 1–4 are in this pass because each removes a reported defect. Rows 5–9 and CL26 are queued: nothing reviewed depends on them, and each rewrites every producer of its findings.

ADR-013 applies throughout. If a product, a language or a limit key forces an edit to the engine rather than to a table, the design is wrong.

## 5. Observed in passing and left alone

- **A foreign edit in this checkout.** `docs/reviews/0006-…md` carries an unstaged change of row RV14 from `Queued` to `In progress` that is not part of this review. It belongs to another session and was left as it was.
- **`simt gate --changed` is broad.** For a change to seven source files it selected 332 test files, because the import closure of `explain.mjs` and `checks.mjs` reaches most of the suite. The precise mode still selected 332 and ran for about three minutes.
- **A ledger entry that disagrees with its run.** The focused run for `60020b92` reported `failed 0, passed 3248, skipped 1` and the command exited 0, while its ledger entry records `outcome: failed` and exit 1. Not diagnosed here.
- **The pre-push gate's recorded runs.** A first run on an earlier tree failed `test/watch-runner.test.mjs` (a timeout in `GH15`) while three other processes were running; it passed alone, four of four.
- **`localSkills` pin.** simt.json pins `simt-commands` at 17439 bytes where the skill on disk is 18546; no check was found that verifies the pin (CL24).
