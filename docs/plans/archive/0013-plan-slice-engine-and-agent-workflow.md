# Plan 0013 — Plan and slice engine hardening, configurability, and agent workflow

Status: **closed** — 16 row(s): 16 Complete · 2026-12-02

## Scope

Harden every layer of `simt plan` and `simt slice` against edge cases, parser/writer
defects, lease-enforcement gaps, and git-worktree failure modes, while elevating both
subsystems into a scalable, configurable, agent-native planning and execution engine.

The work stays true to simt-dev's architectural invariants: zero runtime dependencies,
POSIX-only, deterministic ranking with explainable scores, data-over-code templates and
configuration, dry-run by default with `--yes` to mutate, read-only MCP parity, and zero
internal-estate leakage into consumer repositories.

This plan records the full code review audit, the target architecture, and the bounded
slices that implement it.

## Decision basis

| Existing decision | Constraint this plan preserves |
| --- | --- |
| ADR-001 | Local commits only; push requires explicit approval; no `--no-verify`. |
| ADR-012 | Zero runtime dependencies, POSIX-only (`darwin`, `linux`). |
| ADR-013 | New tracker formats and presets are data profiles, never hardcoded branches. |
| ADR-031 | All tests run isolated with no sibling repositories and assert no checkout-name assumptions. |
| ADR-035 | One fact function per read question; CLI, MCP, and Studio cannot disagree. |
| ADR-037 | Every repository write previews by default, journals, and supports `undo`. |
| ADR-081 / ADR-082 | Tracker shape lives in `templates/plan/*.json` overlaid by `simt.json` `plans`. |
| ADR-101 | Leases fail closed on unreadable state and are enforced by the pre-edit hook. |
| ADR-120 | Ledger evidence on the exact staged/committed tree avoids redundant gate re-runs. |
| ADR-126 | MCP remains strictly read-only; no tool or resource mutates the repository. |
| ADR-136 / ADR-140 | Archived plans stay counted for history while closing live work atomically. |
| ADR-194 | A slice is complete only when its named acceptance surfaces actually exist and pass. |
| ADR-205 | All configured paths resolve through canonical containment inside the repository. |
| ADR-209 / ADR-210 | `slice finish` lands staged or already-committed slice work from the main checkout. |
| ADR-227 | Studio control actions are guarded by the digest of the previewed write plan. |
| ADR-230 / ADR-253 | Commit messages carry `What`, `Why`, `Delta`, `Evidence`, `Refs`, and attribution. |
| ADR-270 | Typed repository configuration is validated and managed through `simt conf`. |

Two new decision records are required in `PS01` (taking the next free numbers after
ADR-278): one settling canonical slice identity (`<doc>:<id>`), active-vs-archived
scoping, cycle/graph semantics, and deterministic selection strategies; and one settling
configurable slice lifecycle policies (landing strategies, review-gate handoff, directory
lease enforcement, resume capsules, and typed `plans.*` configuration).

## Code review findings

Every defect below was verified directly in the codebase at HEAD (`5b969e99`).

### Critical defects (correctness, data integrity, security)

1. **Slice leases are never enforced by the pre-edit hook**
   (`src/commands/slice.mjs:289-319`, `src/lease.mjs:45-103`, `src/agenthooks/decide.mjs:399-405`).
   `claimSlice()` writes a path lease for `.simt/local/worktrees/<id>` which `toV2()`
   normalizes to `resource.kind: 'path'` (not `'dir'`), and `decide.mjs` checks exact
   equality (`live.get(rel)`) instead of calling `leaseCovers(lease, rel)`. Editing any
   file inside another session's worktree—or any file under a directory lease—passes
   unchecked.
2. **Unleased callers bypass active slice leases** (`src/commands/slice.mjs:509`).
   `startSlice()` only invokes `claimSlice()` when `session !== null`. An agent or caller
   without `--session` / `SIMT_SESSION` skips conflict detection and races an actively
   leased slice.
3. **Path traversal / unsafe `--id` on prompt slices** (`src/commands/slice.mjs:389, 196-201, 256`).
   `flags.id` is never validated or contained before building `slice/<id>`,
   `.simt/local/worktrees/<id>`, `.simt/local/briefs/<id>.md`, and
   `.simt/local/slices/<id>.json`. Values like `../../escape`, `a/b`, or `-foo` break git
   and escape `.simt/local/`.
4. **`slice start` overwrites already-complete, under-review, or blocked slices**
   (`src/commands/slice.mjs:425-451`).
   `resolveSlice()` calls `planNext(main, id)` which ignores state and dependencies, so
   `slice start A01 --yes` silently reverts a `Complete` or `To review` row back to
   `In progress`, or starts a slice with unmet dependencies without warning.
5. **Prompt-slice ID collision hijacks tracked slices** (`src/commands/slice.mjs:389, 683-689`).
   `slice start --id A1 -- "text"` does not refuse an ID already present in a tracker;
   `slice finish A1` and `slice abandon A1` resolve the tracker row first and mutate the
   tracked slice instead of the prompt slice.
6. **Duplicate slice IDs in one document corrupt indexing and block disambiguation**
   (`src/plan/index.mjs:483-485, 528-534, 833-845`).
   `byKey` silently keeps only the first row, `slices` keeps both (double-counting in
   `planStatus`), and `hitsFor()` returns both under the same `docName`, producing an
   unresolvable `appears in 2 documents: 0001.md, 0001.md` error that `--doc` cannot fix.
7. **Dependency cycles are disguised as waiting** (`src/plan/index.mjs:487-493, 798-806`).
   `linkSlices()` never runs SCC cycle detection even though
   `src/coordination/workgraph.mjs::stronglyConnected` already exists. Cyclic slices
   appear under `blocked:` forever with no cycle diagnostic.
8. **Force-archived documents stay live in `plan next` and collide with active IDs**
   (`src/plan/index.mjs:338, 778-806`, `src/plan/archive.mjs:4-6`).
   `readKind()` reads `archive/` recursively and `planNext()` never excludes archived
   documents. A force-archived plan with a `Queued` row keeps returning as ready work,
   and archived IDs collide with active plans sharing the same prefix.
9. **Studio Control digest guard is bypassed for `slice start` and `slice finish`**
   (`src/studio/control.mjs:76-104`).
   `planOf()` only extracts `diff`, `written`, `restores`, `paths`, `targets`, `files`,
   and `changes`. Because `slice start --json` and `slice finish --json` emit none of
   those fields, `planOf()` hashes an empty plan `{ changed: false, files: [], diff: [] }`,
   defeating ADR-227 preview-confirm protection.

### High-severity edge cases and lifecycle bugs

10. **`slice finish` ignores unstaged edits on staged commits and under-gates already-committed slices**
    (`src/commands/slice.mjs:657-678, 830-865`).
    When `ahead === 0 && staged`, `committedSlice()` returns `null` without checking
    unstaged tracked modifications, so gates inspect unstaged code that is not committed
    and cleanup later fails. Conversely, when `ahead > 0` (ADR-210), `stagedFiles` is
    empty so staged-file gates see zero files instead of the branch diff `main..HEAD`.
11. **`porcelainPath` breaks on renamed, quoted, or space-containing paths**
    (`src/commands/slice.mjs:661, 799`).
    Trimming `git status --porcelain` strips the first line's leading status column and
    naive `line.slice(2).trim()` fails on `"path with spaces.md"` or `R  old -> new`.
    Must use `git status --porcelain=v1 -z`.
12. **Prefix-only `readState()` matches unrelated words** (`src/plan/template.mjs:330-334`).
    `plain.startsWith(alias)` has no boundary check, so `"done"` matches `"donkey"`,
    `"in"` matches `"incomplete"`, and `"open"` matches `"opened"`.
13. **Markdown parser edge cases** (`src/plan/index.mjs:31-33, 149-182, 278-287, 307-331`).
    - `splitRow()` treats `\` as an escape inside code spans (violating GFM) and does not
      handle multi-backtick spans (```` ``a ` | b`` ````).
    - `isSeparator()` requires `---` (rejecting valid GFM `|-|` / `|--|`) and outer pipes.
    - Fence tracking only checks ```` ``` ```` (ignoring `~~~` and fence lengths).
    - `clean()` strips `**` but not inline backticks or markdown links (`[S01](#s01)`),
      breaking ID and dependency matching.
    - `sectionFor()` misses backticked/bold headings (`### \`S08\``) and h4 slice headings
      when default `section.depth` is 3.
    - Cross-doc `scope` in `resolveDeps()` never resets on `;` or new doc prefixes, and
      `docNumber()` picks the first digits anywhere in a filename (`v2-plan-0005.md` -> `2`).
    - `keysOf()` extracts every digit group in a wave label (`Phase 1 — 2026` matches
      `--wave 2026`).
14. **`planDone` writer bugs** (`src/plan/index.mjs:809-977`).
    - `replaceState()` corrupts `**In progress (note)**` into `**Complete** (note)**`.
    - `evidenceValue()` uses substring `existing.includes(sha)` (3-char hex like `abc`
      collides with prose) and rejects 64-char SHA-256 commit hashes while accepting 3-char
      words like `bad`.
    - Passing `--test` without a `sha` is silently dropped with no warning or write.
    - `locate()` fallback scans every table in the file and can match a non-tracker table.
    - Dry-run `remedy` omits `--doc <doc>`, so applying the printed command fails on
      shared IDs.
15. **`planArchive` bugs** (`src/plan/archive.mjs:20, 84-99, 118-206`).
    - Hardcodes `/^#\s+(Plan|Review)\s+\d+/i`, breaking custom `plans.directories` kinds.
    - Does not acquire `withWriteLock()`, risking data loss against concurrent `plan done`.
    - Omits `--force` from dry-run `remedy` when `--force` was passed.
    - Does not preserve CRLF endings in `withStatus()`.
    - Collides when an active doc and an archived doc share a slice ID.
16. **`slice abandon` bugs** (`src/commands/slice-abandon.mjs:78-155`).
    - `top === worktree` lacks `canonicalPath()` (fails on macOS `/var` vs `/private/var`).
    - Resets tracker row to `Queued` even when `worktree remove` failed and kept the tree.
    - Destroys uncommitted/unmerged commits with `--force` / `-D` without surfacing the
      commit count or dirty files in dry-run preview.
    - Leaves `.simt/local/briefs/<id>.md` behind; fails to release crashed-session leases
      when invoked by an operator without `--session`; reverts `Complete` rows on typo.
17. **`slice start` / `slice finish` hygiene & rollback gaps** (`src/commands/slice.mjs`).
    - `startSlice()` rollback on `planDone` failure does not delete the newly written brief,
      and failures in `writeFile(briefPath)` or `writeSliceRecord()` skip rollback.
    - `finishSlice()` never cleans up prompt-slice records (`.simt/local/slices/<id>.json`)
      or briefs, cannot finish into `To review` (`--review` / `--state`), ignores ADR-230
      commit-message sections (`What`, `Why`, `Evidence`, `Refs`), and hardcodes `--no-ff`.
    - `startSlice()` passes only `"<id>: <title>"` to `assembleBrief()`, ignoring the
      slice's entire design section (files, symbols, ADR refs, acceptance checks).
    - `slice start|finish|abandon` do not accept `--doc`, making shared slice IDs unusable.
    - Dry-run `apply` hints omit `--id`, `--session`, and `--type`.

### Parity, observability, and scalability gaps

18. **`slice.transitioned` event is never emitted** (`src/state/events.mjs:38`,
    `src/studio/public/pulse.js:17,31,45`). Defined in `EVENT_KINDS` and rendered in Studio
    Pulse, yet zero callers emit it.
19. **MCP parity gaps & internal leakage** (`src/mcp/tools-facts.mjs:170-231`,
    `src/mcp/resources.mjs`, `src/mcp/prompts.mjs:112-115`).
    - `plan_next` lacks `tier`/`wave`/`lane` inputs and drops `awaitingReview` & `blocked`.
    - Missing read-only MCP tools for `plan_status`, `plan_batch`, `plan_lint`, `slice_status`.
    - `simt-slice` prompt leaks simt-dev's internal ADR-031 instruction ("from a copy at a
      path with no siblings") to every consumer repository.
20. **Studio Board drift & redundant parsing** (`src/studio/board.mjs`,
    `src/studio/public/board.js`).
    - Re-implements naive comma-only `dependenciesOf()` instead of using `resolvedDeps`.
    - Parses all markdown plan files three times per request (`planStatus` + `planNext` +
      `planBoardSlices`), and `planBoardSlices()` calls `sectionFor()` for every slice
      only to immediately `delete row.section`.
    - Lexicographical sort (`S1, S10, S2`), ignores prompt slices, collides on shared IDs.
21. **Dead CLI flags in `src/commands/spec.mjs:143-144, 167-172`**.
    `plan status` accepts unused `diff/state/test`; `plan next` accepts unused
    `diff/state/test`; `slice start` and `slice abandon` accept unused `test/type`;
    `dry-run` is missing from `slice` and `plan archive` spec declarations.
22. **`local-tracker.mjs` short-SHA bug** (`src/coordination/local-tracker.mjs:62`).
    Regex `/\b[0-9a-f]{40,64}\b/` misses abbreviated SHAs written by `plan done`, treating
    valid completed slices as unverified.
23. **Unbounded full-tree scans, missing diagnostics, and 1000-line file-limit pressure**.
    No file/byte bounds or cache in `readDocs()`, no `plans.*` support in `simt conf`,
    and no plan/slice health checks in `simt check`, `simt doctor`, `simt status`, or
    `simt pr-body`. Additionally, both `src/plan/index.mjs` (987 lines) and
    `src/commands/slice.mjs` (990 lines) sit just below the hard 1000-line `simt check`
    error threshold (`limits.fileLines`) and must be decomposed into cohesive modules
    (`parser.mjs`, `writer.mjs`, `graph.mjs`, `lint.mjs`, `author.mjs`, `cache.mjs`,
    `slice-start.mjs`, `slice-finish.mjs`, `slice-ops.mjs`) as part of this work.

## Target architecture

### 1. Canonical slice identity, scoping, and bounded parser

- **Canonical key**: `<doc>:<id>` (e.g., `0013-plan-slice-engine-and-agent-workflow.md:PS01`,
  short-matched by doc number or prefix `0013:PS01`). Bare `<id>` resolves unambiguously
  across **active** documents first; archived documents are consulted only when explicitly
  addressed (`--doc`, `--include-archived`) or for cross-doc dependencies.
- **Active vs archived**: Every document carries `archived: boolean`. `plan next` and
  `plan batch` operate on active documents by default; `plan status` reports active
  documents and summarizes archived documents separately (`--active` / `--archived` /
  `--doc <name>`).
- **Hardened GFM parser**:
  - Spec-accurate multi-backtick code spans, no backslash escaping inside code spans,
    `~~~` and variable-length fences, valid GFM separators (`|-|` / `:--:`).
  - Strip inline backticks and markdown links when reading IDs and dependencies; preserve
    bold and notes in `replaceState()`.
  - Word-boundary `readState()` matching (`^<alias>(?:\s|\(|:|—|–|-|$)`).
  - `;` resets cross-document dependency scope while `,` preserves it; `docNumber()`
    anchors on leading digits (`^0*(\d+)(?:[-_.]|$)`).
  - Wave `keysOf()` extracts the primary wave identifier (before `:`/`—`/`-`) rather than
    arbitrary years in wave descriptions.
  - Duplicate IDs within a single document are recorded as structured `diagnostics` and
    refused by writers rather than silently shadowed.
  - Multi-table documents: `planLabels()` inspects every tracker table in each document.
- **Bounds & caching**: Configurable `limits` (`maxFiles`, `maxFileBytes`,
  `maxTotalBytes`, `ignore`) prevent huge archives from stalling reads; an in-memory cache
  keyed by manifest digest + directory mtime/size fingerprint eliminates redundant 3x parses
  in Studio, status snapshots, and long-lived MCP processes.

### 2. Plan graph engine, deterministic ranking, and parallel batching

Introduce `src/plan/graph.mjs`, `src/plan/lint.mjs`, and `src/plan/author.mjs`:

- **DAG & cycle analysis**: Build the canonical `<doc>:<id>` graph, run Tarjan SCC
  (`stronglyConnected` from `src/coordination/workgraph.mjs`), compute topological waves,
  `criticalDepth` (longest downstream dependency chain), and `unblocks` (transitive count
  of downstream incomplete slices).
- **Deterministic selection strategies** (`--strategy` / `plans.selection.strategy`):
  - `order` (default, backward compatible: document, prefix, numeric ID).
  - `critical-path` (longest downstream chain first, then transitive unlocks, then order).
  - `unblock` (highest transitive unlock count first, then order).
  - `tier-first` (configurable tier priority order, e.g., `S -> M -> L`, then critical path).
  Every `plan next` response includes an explainable `selection: { strategy, reason, unblocks, criticalDepth }` record.
- **Multi-agent parallel batching (`simt plan batch`)**:
  - Selects up to `--capacity <n>` (default configurable, e.g. `4`) ready slices that can
    execute concurrently without collision.
  - Enforces **lane disjointness** (at most one slice per lane, excluding lanes with
    currently active worktrees/leases unless `--allow-busy-lane`), **file/scope overlap
    exclusion** (from optional `files`/`scope` column or section-extracted paths), and
    `--tier`, `--wave`, `--lane`, `--doc` filters.
  - Emits the selected batch, the exact reason each skipped ready slice was deferred
    (`same-lane`, `file-overlap`, `active-worktree`, `leased`, `capacity`), and ready-to-run
    `simt slice start` commands per worker.
- **Static linter (`simt plan lint`)**:
  - Reports blocking errors and advisories: malformed rows, duplicate IDs, cycles, unknown
    or ambiguous dependencies, missing/orphan sections, missing acceptance criteria (when
    configured), `Complete` rows missing evidence, state-vs-worktree drift (`In progress`
    without worktree or `Queued` with active worktree), cross-lane file overlap warnings,
    and optional ADR-194 surface existence checks.
- **Structured plan authoring (`simt plan new`, `simt plan add`)**:
  - `simt plan new "<title>" [--kind plan|review] [--template <name>] [--lanes ...] --yes`
    scaffolds the next numbered document from a built-in or repository-local template.
  - `simt plan add <doc> <id> "<title>" [--depends ...] [--tier ...] [--lane ...] [--reviewer ...] [--wave ...] --yes`
    appends a validated row (matching the document's exact column layout) and section
    skeleton under `withWriteLock` + journal.

### 3. Hardened, configurable, agent-native slice lifecycle

- **Security & state machine**:
  - Strict slice ID slug validator (`^[a-z0-9][a-z0-9._-]{0,63}$`) plus canonical path
    containment inside `.simt/local/{worktrees,briefs,slices}`.
  - Refuse starting `Complete`/`Accepted`/`To review` slices unless `--reopen`; refuse
    unmet dependencies unless `--force`; refuse active lease held by another session even
    when the caller has no `--session`; refuse prompt-slice ID colliding with a tracked ID.
  - Transactional rollback on `startSlice`: any failure after lease/worktree/brief/record
    creation tears down only what this invocation created.
  - Directory leases: `claimSlice()` creates `resource: { kind: 'dir', id: leaseRel }` and
    `src/agenthooks/decide.mjs` evaluates `leaseCovers(lease, rel)` so every file inside a
    leased worktree or directory is genuinely protected by the pre-edit hook.
- **Section-aware slice briefs (`SLICE CONTRACT`)**:
  - `slice start` feeds both the slice title and structured facts extracted from its design
    section (mentioned repo paths, symbols, ADR keys, predecessor SHAs/titles, acceptance
    criteria) into `assembleBrief()`, prepending a compact `SLICE CONTRACT` block (ID, doc,
    lane, tier, reviewer, acceptance checks, predecessor receipts, exact finish/handoff
    commands) inside the configured byte budget.
  - `simt slice brief <id> [--refresh]` reads or refreshes a slice's brief in place.
- **Landing, review handoff, and commit quality (`simt slice finish`)**:
  - Replace naive porcelain parsing with `git status --porcelain=v1 -z`.
  - Refuse unstaged tracked changes on staged commits so gates and commits inspect the
    exact same tree; for already-committed slices (ADR-210), evaluate gates against the
    committed diff `main..HEAD` rather than an empty index.
  - Generate ADR-230 compliant commit messages (`<type>(<scope>): <title>`, `What:`,
    `Why:`, `Evidence:`, `Refs:`, `Co-Authored-By:`) with `--message` override.
  - Configurable landing strategy (`plans.slice.landStrategy` / `--strategy`):
    `merge` (`--no-ff`, default), `squash`, `ff-only`, or `branch` (commit + gates + row
    update without merging into main, ready for PR).
  - Review handoff (`--review` or `--state "to review"`, or automatic when `plans.slice.reviewGate`
    is enabled and the row declares a `Reviewer`): lands or prepares branch, transitions
    row to the `review`-role state, and emits a structured review packet.
  - Clean up prompt-slice record and brief file on successful landing (configurable).
- **Operational & continuation commands for agents**:
  - `simt slice status [<id>]`: unified view of all active tracked & prompt slices,
    worktrees (dirty/ahead/behind main), leases (holder, TTL remaining), brief freshness,
    and drift anomalies.
  - `simt slice block <id> --reason "<why>" [--yes]`: transitions row to a `blocked`-role
    state (or records blocker metadata), releases or pauses lease as configured, and emits
    `slice.transitioned`.
  - `simt slice handoff <id>` / `simt slice resume <id>`: builds and revalidates a bounded,
    secret-free, evidence-bearing resume capsule (reusing `src/coordination/handoff.mjs`),
    checking worktree drift, lease validity, dependency freshness, and stale gate ledger
    entries, and outputting a compact continuation packet for a new agent session.
  - `simt slice sync <id> [--strategy rebase|merge] [--yes]`: updates an in-flight slice
    worktree against `main` (preview first, aborts cleanly on conflict).
  - `simt slice verify <id>`: checks the slice's extracted acceptance checks (test commands,
    file paths, `simt <cmd>` surfaces per ADR-194) against the ledger and command spec.
  - `simt slice gc [--yes]`: previews and safely cleans orphaned worktrees, pruned git
    metadata, completed prompt records, dangling briefs, and expired slice leases.

### 4. Typed configuration, observability, and cross-surface parity

- **Typed `plans` configuration in `simt.json` & `simt conf`**:
  - Support `plans.template` (built-in preset name or repo-contained `.json` file),
    `plans.directories`, `plans.columns` (adding optional `files`/`scope` and `priority`),
    `plans.states` (adding optional `blocked` role), `plans.archivableKinds`,
    `plans.limits` (`maxFiles`, `maxFileBytes`, `maxTotalBytes`, `ignore`),
    `plans.selection` (`strategy`, `tierOrder`, `includeArchived`), and
    `plans.slice` (`landStrategy`, `branchPrefix`, `worktreeDir`, `leaseTtlSeconds`,
    `reviewGate`, `briefBudget`, `commitStyle`, `cleanupBrief`, `requireAcceptance`).
  - Expose `plans.*` through `simt conf show|set|unset|lint` with full validation.
- **Event stream**: Emit `slice.transitioned` via `noteEvent()` in `.simt/local/events.jsonl`
  on every `plan done`, `plan archive`, `slice start`, `slice finish`, `slice abandon`,
  and `slice block` mutation.
- **MCP parity (strictly read-only)**:
  - Extend `plan_next` with `tier`, `wave`, `lane`, `strategy` inputs and `awaitingReview`,
    `blocked`, `cycles`, `selection` outputs.
  - Add read-only tools `plan_status`, `plan_batch`, `plan_lint`, `slice_status` while
    staying within the shared 2 KB tool-description budget.
  - Add RFC 6570 resources `simt://plan/status`, `simt://plan/slices/{id}`,
    `simt://plan/slices/{doc}/{id}`, `simt://slice/{id}/brief`.
  - Scrub simt-dev internal wording from `simt-slice` prompt and reference `slice start` /
    `slice finish` / `brief`.
- **Studio, CLI diagnostics & PR body**:
  - Single-pass `boardPayload()`, canonical `resolvedDeps` + `cycles` + numeric ordering +
    prompt slices in Studio Board; accurate `planOf()` digest payloads in Studio Control +
    allowlist `slice abandon` and `plan archive`.
  - Fix `local-tracker.mjs` short-SHA verification and cross-doc dependency keys.
  - Surface plan lint errors and orphaned worktrees in `simt check`, `simt doctor`,
    `simt status`, and closed slices in `simt pr-body`.

## Waves

| Wave | Slices | Exit criterion |
| --- | --- | --- |
| **0: rulings and parser foundation** | PS01, PS02, PS03 | ADRs ratified; typed `plans.*` config works; hardened parser, writers, and archiver pass all edge-case tests |
| **1: plan graph, lint, and authoring** | PS04, PS05, PS06, PS07 | Cycle detection, critical-path ranking, `plan batch`, `plan lint`, `plan new/add`, and cache pass focused tests |
| **2: slice safety, leases, and lifecycle** | PS08, PS09, PS10 | Pre-edit hook enforces dir/slice leases; `slice start/finish/abandon/status/block/gc` hardened; `slice.transitioned` emitted |
| **3: agent-native slice intelligence** | PS11, PS12, PS13 | Section-aware briefs, `slice handoff/resume/sync/verify`, and cleaned CLI spec/completions/docs pass |
| **4: cross-surface parity and qualification** | PS14, PS15, PS16 | MCP, Studio, `check`/`doctor`/`status`/`pr-body` in parity; isolated no-siblings full suite green |

## Tracker

| ID | State | Slice | Lane | Tier | Reviewer | Depends on | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| PS01 | Complete | Plan/slice ADRs, typed `plans.*` manifest schema, and `simt conf` integration | config | M | — | — | f0b1e488d1c7d220f16fd2e2218d58c97129b6d5 · test: node --test test/template.test.mjs test/conf.test.mjs test/manifest-schema.test.mjs |
| PS02 | Complete | Harden tracker parser, template compiler, canonical `<doc>:<id>` identity, and active/archived scoping | parser | L | — | PS01 | 4cd914229cf8d27a332cd20e03acd2116beec663 · test: node --test test/plan.test.mjs test/plan-parser.test.mjs test/template.test.mjs |
| PS03 | Complete | Fix `planDone` and `planArchive` writers, lock safety, SHA/note/remedy invariants, and template-driven archiving | parser | M | — | PS02 | de6ca15263b947971478e820fe2083613b05ca79 · test: node --test test/plan.test.mjs test/plan-parser.test.mjs test/archive.test.mjs |
| PS04 | Complete | Dependency DAG engine: Tarjan cycle detection, critical-path and unlock-impact ranking, configurable selection strategies | graph | L | — | PS02 | c1abe9804fbcf968abfba238271a83abf76a971b · test: node --test test/plan-graph.test.mjs test/plan.test.mjs |
| PS05 | Complete | Multi-agent parallel batch scheduler (`simt plan batch`) with lane, lease, and file-overlap exclusion | graph | L | — | PS04 | 8070fab2e419d10b65ced0b79c688a74101f108f · test: node --test test/plan-batch.test.mjs test/plan.test.mjs |
| PS06 | Complete | Static tracker linter (`simt plan lint`), `simt plan graph`, `simt plan show`, and basis-keyed plan cache | graph | M | — | PS03, PS04 | e3f0c81d76a3ffd7e63386ba57e126e2ab340128 · test: node --test test/plan-lint.test.mjs test/plan-cache.test.mjs |
| PS07 | Complete | Structured plan authoring (`simt plan new`, `simt plan add`) with templates and write-lock safety | graph | M | — | PS01, PS03 | 88fc59960063e0c5163eb9f78512d3a14ef7c78b · test: node --test test/plan-author.test.mjs |
| PS08 | Complete | Slice security and state-machine guards, `--doc`/`--base`/`--ttl`, dir-lease hook enforcement, and `slice.transitioned` events | slice | L | — | PS02, PS03 | a0dce3cdaff3305fcb07e305e5aa27d2c11d43f1 · test: node --test test/slice.test.mjs test/agenthooks.test.mjs test/events.test.mjs |
| PS09 | Complete | Harden `slice finish`: `-z` porcelain, unstaged guard, committed-diff gates, ADR-230 commits, landing strategies, review handoff | slice | L | — | PS08 | b966498ca1b12b106e7772cc4cdb6e084b1c5418 · test: node --test test/slice.test.mjs test/slice-finish.test.mjs |
| PS10 | Complete | Harden `slice abandon` and add `simt slice status`, `simt slice block`, and `simt slice gc` | slice | M | — | PS08 | 4566a0cd4c74d5df59b21630631620a4829ecc83 · test: node --test test/slice.test.mjs test/slice-ops.test.mjs |
| PS11 | Complete | Section-aware slice briefs (`SLICE CONTRACT`, predecessor evidence, acceptance extraction) and `simt slice brief` | slice | L | — | PS04, PS08 | 5d75cd2d · test: node --test test/slice-brief.test.mjs test/slice.test.mjs test/jsoncontract.test.mjs test/docs.test.mjs |
| PS12 | Complete | Agent continuation commands: `simt slice handoff`, `simt slice resume`, `simt slice sync`, and `simt slice verify` | slice | L | — | PS09, PS10, PS11 | 1d874c3e · test: node --test test/slice-continuation.test.mjs test/slice.test.mjs test/spec.test.mjs test/help.test.mjs test/completions.test.mjs test/jsoncontract.test.mjs test/docs.test.mjs |
| PS13 | Complete | CLI command spec cleanup (dead flags, `--doc`/`--dry-run` parity), completions, and regenerated command docs | config | M | — | PS05, PS06, PS07, PS10, PS12 | 4a627e3e · test: node --test test/spec.test.mjs test/help.test.mjs test/completions.test.mjs test/plan-surfaces.test.mjs |
| PS14 | Complete | Read-only MCP parity (`plan_next` upgrades, `plan_status`, `plan_batch`, `plan_lint`, `slice_status`, RFC 6570 resources, consumer-clean prompt) | surfaces | L | — | PS05, PS06, PS10, PS11 | 53b25d3168a7e8985f693fe2fbe4ff5d873219eb · test: node --test test/mcp.test.mjs test/mcp-spec.test.mjs test/resources.test.mjs test/shipped.test.mjs test/docs.test.mjs |
| PS15 | Complete | Studio Board and Control fidelity (`resolvedDeps`, `cycles`, `doc:id`, prompt slices, `planOf` digest guard) and `local-tracker` short-SHA fix | surfaces | M | — | PS04, PS08, PS10 | 128bd0fd3517a3ac10a524327e4bc6c449224caa · test: node --test test/studio-plans.test.mjs test/studio-control.test.mjs test/workgraph.test.mjs |
| PS16 | Complete | `check`, `doctor`, `status`, and `pr-body` plan/slice integration, rule/guide refresh, and isolated no-siblings qualification | surfaces | M | — | PS12, PS13, PS14, PS15 | b75ad926 · test: npm test (isolated 3306/3307) & studio (40/40) |

### PS01 — Plan/slice ADRs, typed `plans.*` manifest schema, and `simt conf` integration

File the next two free ADRs (after ADR-278):

1. Canonical slice identity (`<doc>:<id>`), active-vs-archived scoping, SCC cycle
   reporting, and deterministic selection strategies.
2. Typed `plans.*` configuration, external data-only template files (canonical
   containment), configurable slice lifecycle policies (`landStrategy`, `reviewGate`,
   `branchPrefix`, `worktreeDir`, `leaseTtlSeconds`, `briefBudget`, `commitStyle`,
   `cleanupBrief`), directory lease enforcement, and resume capsules.

Extend `src/manifest/schema.mjs`, `src/plan/template.mjs`, and `src/commands/conf.mjs` so
every nested `plans.*` key validates strictly (unknown non-`x-` keys fail closed),
`plans.template` resolves built-in presets or repo-contained `.json` files, and
`simt conf show|set|unset|lint` supports `plans.*` keys with dry-run, journaling, and
`undo`. Add optional `files` and `priority` columns and `blocked` state role to
`templates/plan/tracker.json` as backward-compatible defaults.

**Acceptance.** New ADRs pass `node bin/simt.mjs graph lint` and `node bin/simt.mjs rules decisions --yes`
only appends the two new rows; `simt conf show plans`, `simt conf set plans.slice.landStrategy squash --yes`,
`simt conf unset`, and `simt conf lint` have focused tests; malformed nested keys, unknown
strategies, and escaping template paths fail closed without writing. Run
`node --test test/template.test.mjs test/conf.test.mjs test/manifest-schema.test.mjs`.

### PS02 — Harden tracker parser, template compiler, canonical `<doc>:<id>` identity, and active/archived scoping

Fix all parser, tokenizing, and scoping defects in `src/plan/index.mjs` and
`src/plan/template.mjs`:

- Assign every slice a canonical `key: "<doc>:<id>"` and `archived: boolean`; accept
  `<doc>:<id>` syntax alongside bare `<id>` + `--doc`; default `plan next` to active
  documents while keeping `plan status` aware of active vs archived (`--active`,
  `--archived`, `--doc`).
- Fix `splitRow()` for multi-backtick code spans and GFM backslash behavior inside code
  spans; fix `isSeparator()` for short dashes (`|-|`) and outer-pipe optionality; fix
  fence tracking for `~~~` and fence lengths.
- Strip backticks and markdown links when parsing IDs and dependency tokens; anchor
  `docNumber()` to leading digits; fix wave `keysOf()` so years in labels never alias
  wave IDs; reset cross-doc dependency scope on `;`.
- Add word-boundary matching to `readState()` so `"done"` never matches `"donkey"` and
  `"in"` never matches `"incomplete"`.
- Detect duplicate IDs within the same document as structured diagnostics instead of
  silently shadowing `byKey` or producing un-disambiguable errors.
- Support backticked/bold headings and configurable depth in `sectionFor()`; inspect all
  tracker tables in `planLabels()`; remove wasted `sectionFor()` calls in
  `planBoardSlices()`.
- Enforce configurable `plans.limits` (`maxFiles`, `maxFileBytes`, `maxTotalBytes`,
  `ignore`) before reading markdown content.
- Split `src/plan/index.mjs` (currently 987 lines, near the 1000-line `simt check` hard
  limit) by extracting markdown parsing into `src/plan/parser.mjs` and row rewriting into
  `src/plan/writer.mjs` while keeping `src/plan/index.mjs` as the thin public facade.

**Acceptance.** Regression tests prove each defect above: multi-backtick pipes, code-span
backslashes, `~~~` fences, backticked/linked IDs, `readState()` word boundaries,
cross-doc `;` reset, leading-digit `docNumber()`, duplicate-ID diagnostics, force-archived
exclusion from `plan next`, multi-table `planLabels()`, and byte/file bounds. Run
`node --test test/plan.test.mjs test/template.test.mjs`.

### PS03 — Fix `planDone` and `planArchive` writers, lock safety, SHA/note/remedy invariants, and template-driven archiving

Fix every writer defect in `src/plan/index.mjs` and `src/plan/archive.mjs`:

- Fix `replaceState()` to handle `**In progress (note)**` and non-parenthetical trailing
  notes (`— reason`) without producing unbalanced markdown.
- Fix `evidenceValue()` to match SHAs on word boundaries, accept 7–64 hex chars (supporting
  SHA-256 repos while rejecting 3-char English words like `bad`), support `--note` and
  `--test` even without a SHA (e.g., transitioning to `To review` or `Blocked`), and add
  optional `--verify-sha` to confirm the commit exists in git.
- Scope `locate()` to the slice's own tracker table rather than scanning arbitrary tables.
- Preserve `--doc`, `--state`, `--test`, and `--note` in `planDone` dry-run `remedy`.
- Fix `planArchive()`: replace hardcoded `PLAN_OR_REVIEW` with template-driven
  `archivableKinds` (defaulting to `plans` and `reviews` so research notes stay refused
  while custom kinds like `rfcs` archive cleanly); wrap writes in `withWriteLock()`;
  preserve CRLF line endings in `withStatus()`; include `--force` in dry-run `remedy` when
  forced; filter out already-archived hits during lookup and accept `--doc`.

**Acceptance.** Regression tests prove balanced bold/note rewriting, SHA-256 acceptance and
3-char word rejection, `--test`/`--note` without SHA, `--doc` preservation in remedies,
custom-kind archiving, concurrent `planArchive` + `planDone` lock safety, CRLF retention,
and `--force` remedy accuracy. Run `node --test test/plan.test.mjs test/archive.test.mjs`.

### PS04 — Dependency DAG engine: Tarjan cycle detection, critical-path and unlock-impact ranking, configurable selection strategies

Create `src/plan/graph.mjs` over the canonical `<doc>:<id>` slice set:

- Reuse `stronglyConnected()` from `src/coordination/workgraph.mjs` to detect cycles
  (including self-dependencies) and exclude cyclic slices from `ready`, reporting them in
  a dedicated `cycles` array with exact node chains instead of `blocked`.
- Compute deterministic DAG metrics for every incomplete slice: `directUnblocks`,
  `transitiveUnblocks`, `criticalDepth` (longest downstream path), `blockers` (structured
  unresolved upstream keys + reasons), and topological layer.
- Add configurable selection strategies to `planNext()` (`--strategy order|critical-path|unblock|tier-first`,
  defaulting to `plans.selection.strategy` or `order` for full backward compatibility).
- Attach an explainable `selection: { strategy, score, unblocks, criticalDepth, tieBreaker }`
  object to `planNext` JSON and concise rationale line in text output.

**Acceptance.** Focused tests on diamond, fan-out, multi-doc, and cyclic fixtures verify
that cycles surface under `cycles` (never `blocked`), `critical-path` picks the bottleneck
slice over an independent lower-numbered slice, `unblock` maximizes transitive unlocks,
`order` remains byte-identical to existing behavior, and every selection carries exact
deterministic metrics. Run `node --test test/plan-graph.test.mjs test/plan.test.mjs`.

### PS05 — Multi-agent parallel batch scheduler (`simt plan batch`) with lane, lease, and file-overlap exclusion

Add `simt plan batch [--capacity <n>] [--tier <name>] [--wave <name>] [--lane <name>] [--doc <name>] [--strategy <name>] [--allow-busy-lane]`
backed by `planBatch()` in `src/plan/graph.mjs` and wired into `src/commands/plan.mjs`:

- Start from the ranked ready set (filtered by tier/wave/lane/doc and strategy).
- Read active worktrees (`.simt/local/worktrees/`) and active leases (`.simt/local/leases.json`).
- Greedily select up to `capacity` conflict-free slices, rejecting candidates that:
  1. already have an active worktree or active lease (`already-started` / `leased`),
  2. share a non-empty lane with a selected slice or an already-active slice (`same-lane` /
     `busy-lane`), unless `--allow-busy-lane`,
  3. declare or reference overlapping repository file paths (`file-overlap`, extracted from
     optional `files`/`scope` column or explicit backticked paths in the slice section).
- Return `batch[]` (each with `id`, `doc`, `lane`, `tier`, `unblocks`, `startCommand`),
  `deferred[]` (each with `id`, `reason`, `conflictsWith`), `active[]`, and `cycles[]`.

**Acceptance.** Tests prove two slices in the same lane are never batched together, slices
in disjoint lanes with overlapping files are serialized with `file-overlap`, slices in a
lane with an active worktree/lease are deferred, capacity caps output deterministically,
and JSON + text outputs emit runnable `simt slice start` commands. Run
`node --test test/plan-batch.test.mjs test/plan.test.mjs`.

### PS06 — Static tracker linter (`simt plan lint`), `simt plan graph`, `simt plan show`, and basis-keyed plan cache

Create `src/plan/lint.mjs` and `src/plan/cache.mjs`, and add three read-only subcommands
to `src/commands/plan.mjs`:

- `simt plan lint [--doc <name>] [--include-archived] [--strict]`: checks malformed table
  rows, duplicate IDs, dependency cycles, unknown/ambiguous dependencies, missing or
  orphan design sections, missing acceptance criteria (when configured), `Complete` rows
  without evidence, state-vs-worktree drift (`In progress` with no worktree, `Queued` with
  an active worktree), cross-lane file overlaps, and optional ADR-194 command/surface
  checks. Exits non-zero on blocking findings (and on warnings under `--strict`).
- `simt plan graph [--doc <name>] [--format text|mermaid|json]`: renders the dependency
  DAG, critical path, waves, and cycles cleanly for both humans and LLM agents.
- `simt plan show <id> [--doc <name>]`: prints full slice metadata, section body,
  upstream/downstream dependencies, and live worktree/lease status without conflating
  lookup with "pick next".
- `src/plan/cache.mjs`: basis-keyed in-memory cache (manifest digest + tracked directory
  entries' `(path, mtimeMs, size)`) shared across `loadPlanState()`, Studio, status
  snapshots, and MCP so repeated reads within the same state do not re-parse files.

**Acceptance.** Focused tests verify every lint rule (blocking vs warning), exit codes,
Mermaid/JSON graph output, `plan show` output, and cache hit/invalidation when any tracker
file or `simt.json` changes. Run `node --test test/plan-lint.test.mjs test/plan-cache.test.mjs`.

### PS07 — Structured plan authoring (`simt plan new`, `simt plan add`) with templates and write-lock safety

Create `src/plan/author.mjs` and wire `simt plan new` and `simt plan add` in
`src/commands/plan.mjs`:

- `simt plan new "<title>" [--kind <kind>] [--template <name>] [--lanes <a,b>] [--yes] [--diff]`:
  allocates the next free 4-digit number across active + archived files in the target
  directory, renders a clean skeleton (title, `Status: **queued**`, Scope, Decision basis,
  Waves, Tracker table matching the repo's template headers, first slice stub), previews
  by default, writes exclusively (`wx`) with retry on collision, journals for `undo`, and
  prints the created path.
- `simt plan add <doc> <id> "<title>" [--depends <ids>] [--tier <t>] [--lane <l>] [--reviewer <r>] [--wave <w>] [--yes] [--diff]`:
  validates the ID against `format.idRe`, refuses duplicate IDs and unknown dependencies
  (unless `--force`), matches the document's exact column order, inserts the row + section
  skeleton (and updates wave table when `--wave` is given) under `withWriteLock` + journal.

**Acceptance.** Focused tests prove `plan new` allocates sequential numbers across active
and archived dirs, respects custom templates, previews before `--yes`, and round-trips
through `undo`; `plan add` preserves column order, rejects duplicate/bad IDs and unknown
deps, inserts parseable rows+sections that pass `plan lint`, and handles concurrent calls
safely. Run `node --test test/plan-author.test.mjs`.

### PS08 — Slice security and state-machine guards, `--doc`/`--base`/`--ttl`, dir-lease hook enforcement, and `slice.transitioned` events

Harden `src/commands/slice.mjs`, `src/lease.mjs`, `src/agenthooks/decide.mjs`, and event
emission:

- Validate slice IDs and `--id` against a strict slug regex (`^[a-z0-9][a-z0-9._-]{0,63}$`)
  and canonical containment inside `.simt/local/{worktrees,briefs,slices}`.
- Add `--doc <name>`, `--base <ref>`, `--ttl <seconds>`, `--reopen`, `--force`, and
  `--dry-run` to `slice start` (and `--doc` to `slice finish` and `slice abandon`); carry
  canonical `doc` in `.simt/local/slices/<id>.json` so tracked slices can also be mapped
  unambiguously when IDs overlap.
- State-machine guards on `startSlice()`: refuse `Complete`/`Accepted`/`To review` unless
  `--reopen`; refuse unmet dependencies unless `--force`; check active slice leases
  **even when the caller has no `--session`**; refuse prompt-slice IDs colliding with any
  tracked slice ID.
- Fix transactional rollback in `startSlice()` so failures in `writeFile(briefPath)`,
  `writeSliceRecord()`, or `planDone()` clean up every artifact created by this attempt
  (including the brief file and lease).
- Fix `claimSlice()` to create `resource: { kind: 'dir', id: leaseRel }` and fix
  `src/agenthooks/decide.mjs` to use `leaseCovers(lease, rel)` so pre-edit hooks genuinely
  block edits inside another session's worktree or leased directory.
- Fix dry-run `apply` hints to preserve `--id`, `--doc`, `--base`, `--ttl`, and `--session`.
- Emit `slice.transitioned` events via `noteEvent()` on every state mutation (`plan done`,
  `plan archive`, `slice start`, `slice finish`, `slice abandon`, `slice block`).
- Decompose `src/commands/slice.mjs` (currently 990 lines, near the 1000-line `simt check`
  hard limit) into `src/commands/slice-shared.mjs`, `src/commands/slice-start.mjs`, and
  `src/commands/slice-finish.mjs` so each lifecycle stage stays well under the warn bar.

**Acceptance.** Security and regression tests prove path-traversal `--id` refusal,
unleased-caller conflict refusal, `Complete`/blocked start refusal, prompt-vs-tracked ID
collision refusal, full rollback including brief deletion, pre-edit hook denial on a file
nested inside another session's worktree, and `slice.transitioned` lines in
`.simt/local/events.jsonl`. Run
`node --test test/slice.test.mjs test/agenthook.test.mjs test/events.test.mjs`.

### PS09 — Harden `slice finish`: `-z` porcelain, unstaged guard, committed-diff gates, ADR-230 commits, landing strategies, review handoff

Upgrade `finishSlice()` and `landSlice()` in `src/commands/slice.mjs`:

- Parse git status via `git status --porcelain=v1 -z` so spaces, quotes, renames, and
  first-line leading spaces never corrupt path matching.
- Refuse unstaged tracked changes on staged commits (naming the dirty paths) so pre-commit
  gates and the commit inspect identical trees.
- For already-committed slices (ADR-210), pass the slice branch's changed files
  (`git diff --name-only <main>..HEAD`) into gate evaluation so file-scoped pre-commit
  gates verify the committed diff rather than seeing zero staged files.
- Build ADR-230 / `slice-commit.mdc` structured commit messages (`<type>(<scope>): <title>`,
  `What:`, `Why:`, `Evidence:` when `--test` or ledger proof exists, `Refs:` with doc/ADR
  IDs from the section, `Co-Authored-By:`), with `--message` override.
- Support configurable landing strategies (`--strategy merge|squash|ff-only|branch`,
  defaulting to `plans.slice.landStrategy` -> `merge`):
  - `merge`: existing `--no-ff` merge carrying the tracker row.
  - `squash`: `git merge --squash` + tracker row in one clean commit on main.
  - `ff-only`: linear fast-forward when possible (refuses if diverged).
  - `branch`: runs gates, commits on slice branch, updates tracker row (or leaves branch
    ready for PR) without merging into main.
- Support `--review` / `--state <state>` (and automatic review handoff when
  `plans.slice.reviewGate` is true and the row names a `Reviewer`), emitting a structured
  review summary (diffstat, gate evidence, acceptance checks, reviewer).
- Clean up completed prompt-slice record files and brief files on successful landing
  (configurable via `plans.slice.cleanupBrief`), and preserve `--type`/`--doc`/`--strategy`
  in dry-run `apply` hints.

**Acceptance.** Focused tests prove `-z` status with space-named tracker paths, unstaged
edit refusal, committed-diff gate execution, ADR-230 message format, all four landing
strategies (`merge`, `squash`, `ff-only`, `branch`), review handoff into `To review`,
and prompt-record + brief cleanup. Run `node --test test/slice.test.mjs test/slice-finish.test.mjs`.

### PS10 — Harden `slice abandon` and add `simt slice status`, `simt slice block`, and `simt slice gc`

Harden `src/commands/slice-abandon.mjs` and add operational lifecycle commands in
`src/commands/slice-ops.mjs`:

- Fix `abandonSlice()`: canonicalize paths with `canonicalPath()` for the inside-worktree
  guard; refuse abandoning a `Complete`/`Accepted` slice unless `--force`; inspect and
  report unmerged commit count and dirty file count in dry-run preview (requiring `--force`
  when unmerged commits would be destroyed); do NOT reset the tracker row if worktree
  removal fails and leaves the tree intact; delete `.simt/local/briefs/<id>.md`; allow
  releasing a stale/crashed session's lease when `--force` or operator mode is used.
- Add `simt slice status [<id>] [--json]`: enumerates all active tracked slices, prompt
  slices, worktrees (branch, ahead/behind main, dirty count, untracked count), active
  leases (session, remaining TTL), brief existence/age, and anomalies (orphaned worktree,
  expired lease, state mismatch).
- Add `simt slice block <id> --reason "<text>" [--doc <name>] [--yes]`: transitions a
  slice to the template's `blocked`-role state (or appends a blocker note), optionally
  releases its lease, and emits `slice.transitioned`.
- Add `simt slice gc [--yes] [--dry-run]`: previews and removes orphaned worktrees with
  no unmerged commits, stale git worktree admin entries (`git worktree prune`), completed
  prompt-slice records, dangling briefs, and expired slice leases.

**Acceptance.** Focused tests prove macOS-symlink inside-worktree refusal, unmerged-work
abandon guard, row-untouched-on-failed-removal invariant, brief + lease cleanup,
`slice status` anomaly detection, `slice block` transitions, and `slice gc` safe pruning
(never deleting a dirty or unmerged worktree). Run
`node --test test/slice.test.mjs test/slice-ops.test.mjs`.

### PS11 — Section-aware slice briefs (`SLICE CONTRACT`, predecessor evidence, acceptance extraction) and `simt slice brief`

Upgrade brief generation in `src/commands/slice.mjs` (via a shared `src/plan/brief.mjs`
helper) and add `simt slice brief <id> [--refresh] [--budget <n>] [--doc <name>]`:

- Parse the slice's design section to extract:
  1. explicit repo-relative file paths and symbol references,
  2. cited ADR keys (`ADR-NNN` / `source:ADR-NNN`),
  3. acceptance criteria lines/bullets and backticked verification commands,
  4. completed predecessor slices' titles, SHAs, and evidence from the tracker.
- Pass extracted paths and enriched task query to `assembleBrief({ root, task, paths, budget })`
  so the retrieval engine prioritizes the exact files, tests, and decisions the slice
  actually modifies.
- Prepend a compact `SLICE CONTRACT` block (canonical key, lane, tier, reviewer,
  predecessor receipts, acceptance checklist, worktree path, and exact `finish`/`handoff`
  commands) strictly honoring `plans.slice.briefBudget` (default 4096 bytes).
- Add `simt slice brief <id> [--refresh]` to read the current brief or rebuild it when
  `main` or the tracker section moved, gracefully handling a cold index with a clear note
  instead of crashing `slice start` when `--no-index` / fallback is configured.

**Acceptance.** Focused tests prove that files and ADRs mentioned inside a slice's section
(absent from its title) appear in the assembled brief, predecessor SHAs appear in
`SLICE CONTRACT`, byte budget is never exceeded, and `slice brief --refresh` updates the
brief deterministically. Run `node --test test/slice-brief.test.mjs test/slice.test.mjs`.

### PS12 — Agent continuation commands: `simt slice handoff`, `simt slice resume`, `simt slice sync`, and `simt slice verify`

Build four agent-continuation commands in `src/commands/slice-ops.mjs` on top of existing
`src/coordination/handoff.mjs` and `src/ledger/index.mjs`:

- `simt slice handoff <id> [--doc <name>] [--session <id>] [--yes]`: builds a bounded,
  secret-free `simt.capsule/1` resume capsule carrying slice intent digest, worktree HEAD
  and diffstat, recorded passing ledger receipts on the current tree, remaining acceptance
  criteria, lease reference, and next action. Prints JSON/text; with `--yes`, writes
  `.simt/local/slices/<id>.handoff.json`.
- `simt slice resume <id> [--doc <name>] [--session <id>] [--yes]`: revalidates the
  capsule (or live worktree state) against current permissions, worktree HEAD, commits
  behind `main`, upstream dependency currency, lease ownership (refreshing TTL or claiming
  an expired lease on `--yes`), and stale ledger runs—returning a compact resume packet
  for a fresh agent context window.
- `simt slice sync <id> [--strategy rebase|merge] [--yes]`: checks how many commits the
  slice branch is behind `main`, previews the sync, and on `--yes` safely rebases or
  merges `main` into the worktree—automatically aborting and reporting conflicting paths
  on conflict.
- `simt slice verify <id> [--doc <name>]`: extracts machine-checkable acceptance items
  from the slice section (test files, CLI commands per ADR-194, `simt <cmd>` dispatch
  checks) and compares them against the command spec, working-tree diff, and ledger
  evidence—reporting proved vs unverified acceptance items before `slice finish`.

**Acceptance.** Focused tests prove secret refusal in handoff capsules, stale-evidence and
base-drift detection on resume, clean + conflicted `slice sync` (leaving worktree clean on
conflict), and `slice verify` detecting missing test evidence or non-dispatchable commands.
Run `node --test test/slice-continuation.test.mjs`.

### PS13 — CLI command spec cleanup (dead flags, `--doc`/`--dry-run` parity), completions, and regenerated command docs

Audit and update `src/commands/spec.mjs`, `src/commands/index.mjs`, `src/argv.mjs`, and
generated docs:

- Remove dead flags from `plan status` (`diff/state/test`), `plan next` (`diff/state/test`),
  `slice start` (`test/type`), and `slice abandon` (`test/type`).
- Register all new subcommands (`plan batch`, `plan lint`, `plan graph`, `plan show`,
  `plan new`, `plan add`, `slice status`, `slice block`, `slice gc`, `slice brief`,
  `slice handoff`, `slice resume`, `slice sync`, `slice verify`) and accurate flag lists
  (`--doc`, `--dry-run`, `--strategy`, `--capacity`, `--review`, `--reopen`, `--base`,
  `--reason`, `--note`, `--verify-sha`, `--active`, `--archived`, `--include-archived`,
  `--allow-busy-lane`, `--format`, `--refresh`, `--message`, `--depends`, `--reviewer`,
  `--lanes`, `--template`, `--strict`).
- Regenerate `docs/commands/plan.md` and `docs/commands/slice.md` via
  `node bin/simt.mjs docs commands --yes`.

**Acceptance.** `test/spec.test.mjs`, `test/help.test.mjs`, `test/completions.test.mjs`,
and `test/plan-surfaces.test.mjs` pass; every flag declared on `plan *` and `slice *` is
read by its handler and documented; no dead flags remain. Run
`node --test test/spec.test.mjs test/help.test.mjs test/completions.test.mjs`.

### PS14 — Read-only MCP parity (`plan_next` upgrades, `plan_status`, `plan_batch`, `plan_lint`, `slice_status`, RFC 6570 resources, consumer-clean prompt)

Bring `src/mcp/` to full read-only parity (ADR-126) with the CLI:

- Upgrade `plan_next` in `src/mcp/tools-facts.mjs` and `src/mcp/schemas.mjs` to accept
  `tier`, `wave`, `lane`, `strategy` and return `awaitingReview`, `blocked`, `cycles`,
  and `selection`.
- Add read-only MCP tools `plan_status`, `plan_batch`, `plan_lint`, and `slice_status`
  calling the exact same fact functions as the CLI, keeping total tool descriptions within
  the shared 2 KB budget (`test/mcp.test.mjs`).
- Extend `src/mcp/resources.mjs` with RFC 6570 templates:
  - `simt://plan/status` (active/archived summary markdown)
  - `simt://plan/slices/{id}` and `simt://plan/slices/{doc}/{id}` (exact slice section)
  - `simt://slice/{id}/brief` (assembled or cached slice brief)
  while preserving `simt://plan/next` and traversal-safe URI validation.
- Fix `src/mcp/prompts.mjs` (`simt-slice`): remove the simt-dev internal ADR-031 leak
  ("from a copy at a path with no siblings") and update steps to guide consumer agents
  through `plan_next`, `brief`, `slice start`, focused tests, and `slice finish`.

**Acceptance.** Focused MCP, schema, resource, and prompt tests verify CLI/MCP deep
parity, read-only enforcement, 2 KB description budget compliance, RFC 6570 URI resolution
and traversal refusal, and zero estate/internal leakage in `simt-slice`. Run
`node --test test/mcp.test.mjs test/mcp-spec.test.mjs test/resources.test.mjs test/shipped.test.mjs`.

### PS15 — Studio Board and Control fidelity (`resolvedDeps`, `cycles`, `doc:id`, prompt slices, `planOf` digest guard) and `local-tracker` short-SHA fix

Upgrade `src/studio/board.mjs`, `src/studio/public/board.js`, `src/studio/control.mjs`,
and `src/coordination/local-tracker.mjs`:

- Load plan state once inside `boardPayload()` (eliminating the 3x redundant parse),
  expose canonical `key` (`<doc>:<id>`), `resolvedDeps`, `cycles`, `active` vs `archived`,
  and active prompt slices from `.simt/local/slices/*.json`.
- Replace `board.js`'s naive comma-only `dependenciesOf()` with canonical `resolvedDeps`
  edges, highlight cycles explicitly, sort cards numerically (`compareSlice`), and key
  cards/briefs by canonical `<doc>:<id>` so shared IDs never collide.
- Fix `planOf()` in `src/studio/control.mjs` to extract slice preview plans (`branch`,
  `worktree`, `state`, `subject`, `refusal`, `row`) so ADR-227 preview-confirm digests
  detect any tracker or worktree change between preview and apply; add `slice abandon` and
  `plan archive` to `CONTROL_ALLOWLIST`.
- Fix `src/coordination/local-tracker.mjs` to accept 7–64 char SHAs (verified via
  `git merge-base --is-ancestor`) and preserve canonical cross-doc dependency keys.

**Acceptance.** Focused Studio and workgraph tests prove single-pass board loading,
multi-separator/wave/cross-doc edge rendering, cycle badges, prompt-slice cards, digest
mismatch refusal when a slice changes between Studio preview and apply, and short-SHA
verification in `local-tracker`. Run
`node --test test/studio-plans.test.mjs test/studio-control.test.mjs test/workgraph.test.mjs`.

### PS16 — `check`, `doctor`, `status`, and `pr-body` plan/slice integration, rule/guide refresh, and isolated no-siblings qualification

Close the observability loop and run full verification:

- `simt check`: surface blocking `plan lint` findings (malformed rows, duplicate IDs,
  cycles, invalid `plans` manifest config) with explainable finding codes in
  `src/explain.mjs`.
- `simt doctor`: diagnose orphaned slice worktrees, expired slice leases, state-vs-worktree
  drift, and broken `plans` config; `--fix` safely prunes clean orphaned worktrees and
  expired leases (never deleting dirty/unmerged work).
- `simt status` (`src/status-snapshot.mjs`): report active-plan progress separately from
  archived totals, plus active worktree/slice count.
- `simt pr-body` (`src/prbody.mjs`): list plan slices transitioned or closed in the branch
  diff with their doc, ID, state, and SHA.
- Refresh `rules/mdc/slice-commit.mdc`, `.agents/skills/simt-commands/SKILL.md`, and user
  reference docs; re-run `node bin/simt.mjs sync --yes` and verify the rendered projection
  as a consumer repository agent (no internal paths, no nonexistent commands).
- Add Plan 0013 to `test/plan-surfaces.test.mjs` (ADR-194) and run the full test suite
  from an isolated copy at a path with no sibling repositories (ADR-031), plus ESLint,
  `graph lint`, `simt check`, and `npm pack --dry-run`.

**Acceptance.** Focused tests cover `check`, `doctor`, `status`, `pr-body`, and
`plan-surfaces`; ESLint, `graph lint`, and `simt check` pass; rendered consumer projection
passes leak checks; full isolated suite passes with zero new failures. Run
`npm run lint && node bin/simt.mjs check && node bin/simt.mjs graph lint && npm run test`.
