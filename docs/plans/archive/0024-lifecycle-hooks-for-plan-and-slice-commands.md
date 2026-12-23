# Plan 0024 — Lifecycle hooks for plan and slice commands

Status: **closed** — 7 row(s): 7 Complete · 2026-12-23

## 1. Scope

- Give `slice start`, `slice finish`, `slice abandon`, `plan new`,
  `plan add`, `plan done` and `plan archive` optional hooks that run before and after the action. Each one is declared in
  `simt.json` by naming a command the repository already declares.
- A **pre** hook's exit status is a boolean the command acts on: 0 means
  continue, and anything else stops the action before it changes anything.
  A **post** hook runs after the action has happened and never undoes it.
- Hooks receive the action's important arguments as argv placeholders, as
  environment variables, and as one JSON context file.
- **Reuse the system that exists; do not add a parallel one.** Lifecycle
  events are new events of the gate dispatcher that already runs `pre-commit`
  and `pre-push`:
  - the event lists are new keys beside `gates.preCommit` and `gates.prePush`;
  - the commands a hook names are the `gates.commands` table and the central
    gates (`lint`, `test`, ...);
  - execution, cwd, timeouts, the report and the evidence ledger are
    `runGates`, `runGate`/`runBounded`, `gates.cwd`, `gates.timeout` and
    `renderGateReport`;
  - placeholders extend the `{files}` argv template, so they get the same
    shell-free rules;
  - event names follow the action ids the slice and plan commands already
    emit as transition events (`slice.start`, `slice.finish`,
    `slice.abandon`, `plan.done`, `plan.archive`).
- Make the seven commands follow one order, so a pre hook sees what will be
  done and a post hook sees what was done: **prepare** (resolve and validate,
  pure) → **pre hooks** → **apply** (write exactly what was prepared, or
  refuse) → **transition event** → **post hooks**.

**Events.** One table in `src/hooks/lifecycle.mjs` drives validation, the
dispatcher, preview lines, `hooks status` and the docs. Adding an event is a
new row plus one call site.

| Event | `gates` key | Action | Base directory (cwd) | Fires | Can refuse |
| --- | --- | --- | --- | --- | --- |
| `pre-slice-start` | `preSliceStart` | `slice.start` | main checkout | after eligibility, base-ref and lease-conflict checks; before the lease, worktree, brief, record and row write | yes |
| `post-slice-start` | `postSliceStart` | `slice.start` | **the new worktree** | after the row transition and the transition event | no |
| `pre-slice-finish` | `preSliceFinish` | `slice.finish` | the worktree (main checkout when there is none) | after the slice, strategy, type and state resolve; before the staged set and committed range are read, so a pre hook may stage files; before the pre-commit gates | yes |
| `post-slice-finish` | `postSliceFinish` | `slice.finish` | main checkout | after landing, lease release and the transition event | no |
| `pre-slice-abandon` | `preSliceAbandon` | `slice.abandon` | the worktree (main checkout when there is none) | after the slice resolves and the unmerged-work check passes; before the worktree, branch, record or lease is removed | yes |
| `post-slice-abandon` | `postSliceAbandon` | `slice.abandon` | main checkout | after the removal, the row transition and the transition event | no |
| `pre-plan-new` | `prePlanNew` | `plan.new` | repository root | after the title, kind, template and numbered path resolve; before the write | yes |
| `post-plan-new` | `postPlanNew` | `plan.new` | repository root | after the file is written and the new `plan.new` transition event is emitted | no |
| `pre-plan-add` | `prePlanAdd` | `plan.add` | repository root | after the document, id, title and cells resolve; before the row and section are written | yes |
| `post-plan-add` | `postPlanAdd` | `plan.add` | repository root | after the row is written and the new `plan.add` transition event is emitted | no |
| `pre-plan-done` | `prePlanDone` | `plan.done` | repository root | after the row, target state and sha resolve; before the row is rewritten | yes |
| `post-plan-done` | `postPlanDone` | `plan.done` | repository root | after the row and document status are written and the `plan.done` transition event is emitted | no |
| `pre-plan-archive` | `prePlanArchive` | `plan.archive` | repository root | after the document resolves and the unfinished-row check passes; before the move and relinks | yes |
| `post-plan-archive` | `postPlanArchive` | `plan.archive` | repository root | after the move, the status line and the relinks | no |

**Declaration.** Event lists hold gate names, exactly as `gates.preCommit`
does. A name resolves the way the dispatcher already resolves one: first a
`gates.commands` entry, then a central gate. Placeholders are allowed only in
commands that are tokenized (no shell operators), which is the existing
`{files}` rule:

```json
"gates": {
  "preCommit": ["lint"],
  "preSliceStart": ["ticket-open"],
  "postSliceStart": ["install"],
  "preSliceFinish": ["lint"],
  "postPlanArchive": ["board-sync"],
  "commands": {
    "ticket-open": "node scripts/ticket.mjs check {slice.id}",
    "install": { "cmd": "npm ci", "timeout": 600 },
    "board-sync": "node scripts/board.mjs archive {plan.path} {plan.to}"
  }
}
```

**Context.** Every field reaches the command three ways: as the placeholder
`{a.b}`; as the environment variable `SIMT_HOOK_A_B` (dots become
underscores, upper case, `SIMT_HOOK_` prefix so no existing `SIMT_*` name
collides); and as one JSON file named by `SIMT_HOOK_CONTEXT`. That file uses
schema `simt.hook-context/1`, holds every field plus the action's result on
post events, and is deleted when the hook exits. A field that is null for
this run (a prompt slice has no `doc`) expands to an empty token and leaves
its variable unset. A placeholder the event does not define is a manifest
finding at validation time, never a silent empty string.

| Field | Events | Meaning |
| --- | --- | --- |
| `event`, `phase`, `action` | all | `pre-slice-start`, `pre`, `slice.start` |
| `root`, `repo` | all | main checkout (absolute), `simt.json` `id` |
| `session` | slice | lease session, or empty |
| `slice.id`, `slice.key`, `slice.title`, `slice.kind` | slice | row identity; `kind` is `tracked` or `prompt` |
| `slice.doc`, `slice.lane`, `slice.tier`, `slice.wave` | slice | tracker document (root-relative) and row cells |
| `slice.branch`, `slice.worktree`, `slice.base` | slice | the branch, the worktree (absolute; on `pre-slice-start` it is the path that will be created) and the `--base` ref |
| `slice.from`, `slice.to` | slice | the row state transition |
| `slice.strategy`, `slice.type` | `*-slice-finish` | landing strategy and commit type |
| `slice.sha`, `slice.merge` | `post-slice-finish` | landed commit and merge commit |
| `slice.force` | `*-slice-abandon` | `--force` was given (unmerged work is discarded) |
| `slice.sha`, `slice.test`, `slice.note` | `*-plan-done` | the evidence the row records |
| `slice.depends`, `slice.reviewer` | `*-plan-add` | the new row's cells (with `slice.id`, `slice.title`, `slice.lane`, `slice.tier`, `slice.wave`) |
| `plan.title`, `plan.kind`, `plan.shape`, `plan.template` | `*-plan-new` | the `plan new` inputs as resolved |
| `plan.path` | `plan.*` | the document path (root-relative); on archive, the source path |
| `slice.id`, `slice.doc`, `slice.from`, `slice.to` | `*-plan-done`, `*-plan-add` | the row the command writes |
| `plan.to`, `plan.rows`, `plan.unfinished`, `plan.forced` | `*-plan-archive` | destination, row counts, `--force` |

**Semantics.**

- *The boolean.* A hook's exit status is its answer, and there is no third
  state. On a pre event the hooks run in declared order (concurrency 1,
  fail-fast): the first failure stops the action, the hooks after it are
  reported as not run, and the command exits `EXIT.FAIL` with the gate report
  as its reason. A timeout, a spawn failure or a name that does not resolve is
  a failure, so a pre hook that cannot run also stops the action. The internal
  API returns `{ proceed: boolean, run }`, and the commands branch on
  `proceed`. The tool's other doors can use the same call.
- *Post hooks.* They all run, in declared order. A failure does not undo the
  action. The command reports the action as done, exits `EXIT.FAIL`, and
  gives the rerun command as the remedy:
  `simt hooks run post-slice-start --slice <id>`. A repository that wants an
  advisory hook writes a command that exits 0.
- *Preview.* Without `--yes`, or with `--dry-run`, no hook runs. The preview
  lists each declared event and its command names, and `--json` carries them
  under `hooks.declared`. That preview is the consent: hooks run only on an
  apply the operator asked for, and never from the read-only MCP surface.
- *No bypass.* There is no `--no-hooks` flag, for the same reason there is no
  `--no-verify` (ADR-001). To stop a hook, remove it from `simt.json`; that
  edit is reviewable.
- *Recursion.* `SIMT_HOOK_STACK` carries the events in flight. A command
  started from inside a hook that would raise an event already on the stack is
  refused with that stack as its reason. Different events may nest:
  `post-plan-new` may run `slice start`.
- *Environment.* The env is the gate env (`SIMT_ALLOW` stripped) plus the
  context variables.
- *Evidence.* A hook that names a gate (`test`) is a gate run. It is recorded
  in the ledger the same way, by the command that ran it (ADR-311), and each
  lifecycle run is noted as a `hook.ran` event beside the transition event.
- *cwd.* By default a hook runs in the event's base directory. `gates.cwd`
  and `gates.commands.<name>.cwd` still apply, resolved relative to that base
  directory and contained by the existing containment check.
- *Output.* `--json` results carry `hooks: { pre, post }`, each holding a
  `runGates` result. In text mode, each event prints through
  `renderGateReport`.

**Stability fixes inside the blast radius.**

- `plan new` writes exactly the path it prepared, and the pre hook saw that
  path. If another writer took the number in between, the apply is refused;
  it never renumbers silently.
- `plan new` and `plan add` emit `plan.new` and `plan.add` transition
  events. Today they are the only hooked actions without one, and the event
  and hook vocabularies must stay one.
- Hooks fire only from the command a person or agent ran. `slice start`,
  `slice finish` and `slice abandon` write their rows through `planDone`
  internally; that write raises their own slice events, never
  `pre-plan-done`/`post-plan-done`. So the hook calls live in the command
  layer, and the shared operations (`planDone`, `planAdd`, ...) stay
  hook-free.
- `EVENT_KEYS` becomes a view of the lifecycle table, so there is one event
  list rather than two.
- `runGate` takes the extra env. `runBounded` is reused unchanged.

**Not in this plan.** `slice block`, `slice sync`, `slice handoff/resume` and
`plan batch` get no hooks yet. Each one is a table row plus one call site when
someone asks for it. A read-only MCP tool that lists lifecycle hooks
is also left out, because `hooks status` answers the same question
(ADR-126). Neither the hooks' side effects nor `simt undo` is journaled.

## 2. Decision basis

- ADR-010, ADR-017: gate commands run through the repository's own runner,
  and a declared gate must be runnable. A lifecycle event reuses that resolver,
  so the same rules hold.
- ADR-001: no `--no-verify`. That is why lifecycle hooks have no bypass flag.
- ADR-205: containment is canonical. `gates.commands` are declarations an
  operator reviews, and preview-before-apply is the consent for running them.
- ADR-209/210: what `slice finish` lands. The post hook runs after landing.
- ADR-280: the slice lifecycle is declared. This plan adds the hooks that run
  around it.
- ADR-311/313: a gate run is recorded by the command that ran it.
- ADR-332/335: what `plan archive` moves and relinks. The post hook sees the
  final paths.
- New package decision ADR-336 (LH01) states the contract above: event names
  and keys, the context fields, the boolean, post-hook failure, preview as
  consent, no bypass, and recursion. Consumers write `simt.json` against it,
  so it is filed by hand in `docs/decisions/` as a shipped tool contract
  (ADR-305), not with `simt decide`.

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: contract** | LH01 |
| **1: engine** | LH02 |
| **2: declaration and wiring** | LH03, LH04, LH05 |
| **3: surfaces** | LH06 |
| **4: guidance** | LH07 |

## 4. Tracker

| ID | Slice | Lane | Tier | Files | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LH01 | package decision: lifecycle events are gate events | decisions | S | `docs/decisions/ADR-336-lifecycle-events-are-gate-events-and-a-pre-hook-exit-status-is-the-answer.md` | — | Complete | 6025eb9b3d2f3eeb8ee0071c93501b1bbf044674 · test: node --test test/decisions-index.test.mjs test/shipped-decisions.test.mjs |
| LH02 | lifecycle event table, context and dispatcher route | hooks | L | `src/hooks/lifecycle.mjs`, `src/hooks/profiles.mjs`, `src/hooks/dispatcher.mjs`, `src/hooks/phases.mjs`, `src/hooks/task.mjs`, `src/hooks/runner.mjs`, `src/hooks/argv-template.mjs`, `src/hooks/resolve.mjs`, `test/hooks-lifecycle.test.mjs` | LH01 | Complete | 6685d41bdf7ca9e890edd98e09168d4ff944786a · test: node --test test/hooks-lifecycle.test.mjs test/hooks-dispatcher.test.mjs test/hooks.test.mjs test/hooks2.test.mjs test/hooks3.test.mjs test/gate-cwd.test.mjs test/gate-kind.test.mjs test/gate.test.mjs test/gates-e2e.test.mjs test/hooks-push.test.mjs test/hooks-focused-dispatch.test.mjs test/gate-ledger.test.mjs (182/182) |
| LH03 | manifest keys, placeholder validation and conf | manifest | M | `src/manifest/schema.mjs`, `src/manifest/runtime.mjs`, `test/manifest-schema.test.mjs` | LH02 | Complete | e1bcff2266424a7ad513e1085b01cc46f8f6938b · test: node --test test/manifest-lifecycle.test.mjs test/manifest-schema.test.mjs test/hooks-lifecycle.test.mjs test/conf.test.mjs test/manifest-config.test.mjs test/spec.test.mjs test/docs.test.mjs test/mcp-spec.test.mjs (109/109) |
| LH04 | plan new, add, done and archive run their hooks | plan | L | `src/commands/plan.mjs`, `src/plan/author.mjs`, `src/plan/archive.mjs`, `src/plan/writer.mjs`, `test/plan-lifecycle.test.mjs` | LH02 | Complete | a55a5375a5949533005bd2de0f9ff24a55d01cc1 · test: node --test test/plan-lifecycle.test.mjs test/plan-author.test.mjs test/plan.test.mjs test/write-plan.test.mjs test/plan-list.test.mjs test/plan-lint.test.mjs test/plan-batch.test.mjs test/hooks-lifecycle.test.mjs test/archive.test.mjs test/relink.test.mjs (125/125) |
| LH05 | slice start, finish and abandon run their hooks | slice | L | `src/commands/slice-start.mjs`, `src/commands/slice-finish.mjs`, `src/commands/slice-abandon.mjs`, `src/commands/slice-shared.mjs`, `test/slice-lifecycle.test.mjs` | LH02 | Complete | 427d08bdd13c34ae431fe54d252cad9f53f33b56 · test: node --test test/slice-lifecycle.test.mjs test/slice.test.mjs test/slice-finish.test.mjs test/slice-ops.test.mjs test/slice-continuation.test.mjs test/slice-brief.test.mjs test/hooks-lifecycle.test.mjs test/plan-lifecycle.test.mjs test/plan.test.mjs test/plan-author.test.mjs test/archive.test.mjs (144/144) |
| LH06 | hooks run and hooks status speak lifecycle events | cli | M | `src/commands/hooks.mjs`, `src/commands/hooks-status.mjs`, `src/commands/spec.mjs`, `test/hooks-lifecycle-cli.test.mjs` | LH04, LH05 | Complete | ed467f01edaa283ef17f7aada89159fd29559fa7 · test: node --test test/hooks-lifecycle-cli.test.mjs test/hooks-install.test.mjs test/hooks-context.test.mjs test/hooks-lifecycle.test.mjs test/slice-lifecycle.test.mjs test/plan-lifecycle.test.mjs + hooks-status/spec/completions/docs/help/argv/graph tests (329/329) |
| LH07 | guidance: slice-commit rule line, generated docs, changelog | docs | S | `rules/mdc/slice-commit.mdc`, `CHANGELOG.md`, `docs/commands/`, `docs/reference/`, `skills/simt-commands/SKILL.md` | LH03, LH06 | Complete | 891814074b051fc15cc27ba6f6cd3619bef64b58 · test: node scripts/docs-commands.mjs --check; node --test test/rules.test.mjs test/work-release.test.mjs + projection/region/docs tests (40/40) |

### LH01 — package decision: lifecycle events are gate events

Write ADR-336 by hand in `docs/decisions/` with `Status: accepted`. It covers
the rulings in §1: the event table and its `gates` keys; that names resolve
through `gates.commands` and the central gates; the placeholder, environment
and context-file contract with its `simt.hook-context/1` schema; that the exit
status is the boolean; that pre hooks are fail-closed and fail-fast; that a
post hook never rolls back and its failure is the command's failure; that the
preview is the consent and hooks never run from MCP; that there is no bypass;
the recursion guard; and the prepare → pre → apply → event → post order. Set
`simt-affects` to the files of LH02–LH06.

**Accept.** `simt rules why ADR-336` prints the record and its status. The
generated decisions index has the row. `simt check` reports no new decision
finding.

**Files.** `docs/decisions/ADR-336-lifecycle-events-are-gate-events-and-a-pre-hook-exit-status-is-the-answer.md`

**Verify.** `node bin/simt.mjs rules why ADR-336`, `node --test test/decisions-index.test.mjs test/shipped-decisions.test.mjs`

### LH02 — lifecycle event table, context and dispatcher route

Add `src/hooks/lifecycle.mjs` with these exports:

- `LIFECYCLE_EVENTS`: the table in §1, with event, key, action, phase, base
  directory and the context fields each event defines;
- `buildHookContext(event, fields)`: returns the placeholder map, the env and
  the context-file body;
- `runLifecycle(event, { root, manifest, base, context })`: returns
  `{ proceed, run }`, writes and deletes the context file, and keeps the
  `SIMT_HOOK_STACK` recursion guard;
- `lifecycleLines(...)`: the preview and report lines.

Derive `EVENT_KEYS` from git events plus the lifecycle rows. In
`runGates`/`runGatesAt`, lifecycle events run with concurrency 1, fail-fast on
pre events, and run to completion on post events. They have no staged-file,
cache or push logic. A name with no command fails instead of being skipped.
cwd resolves against the event's base directory. `runGate` merges the hook env
on top of the gate env. Extend `argv-template.mjs` from `{files}` to named
placeholders: tokens are substituted after tokenizing, and a command that uses
a context placeholder is refused when it contains shell operators. That is the
second use of the tokenizer, so the extraction is finished here.

**Accept.** Unit tests cover:

- a pre event with a passing and a failing command returns
  `proceed: true` / `false`, and the second command does not run;
- a timeout and an unknown name both refuse;
- a post event runs every command even when one fails;
- `{slice.id}` and `SIMT_HOOK_SLICE_ID` reach the command;
- a title holding `; rm -rf` arrives as one argv token and no shell sees it;
- the context file exists while the hook runs and is gone after;
- a nested repeat of the same event is refused;
- `pre-commit` and `pre-push` behaviour is unchanged, shown by the existing
  hooks suites passing.

**Files.** `src/hooks/lifecycle.mjs`, `src/hooks/profiles.mjs`, `src/hooks/dispatcher.mjs`, `src/hooks/phases.mjs`, `src/hooks/task.mjs`, `src/hooks/runner.mjs`, `src/hooks/argv-template.mjs`, `src/hooks/resolve.mjs`, `test/hooks-lifecycle.test.mjs`

**Verify.** `node --test test/hooks-lifecycle.test.mjs test/hooks-dispatcher.test.mjs test/hooks.test.mjs test/hooks2.test.mjs test/hooks3.test.mjs test/gate-cwd.test.mjs test/gate-kind.test.mjs`

### LH03 — manifest keys, placeholder validation and conf

Register the fourteen `gates.<key>` entries in the schema table as name lists. A
manifest finding is reported when:

- a name resolves neither to `gates.commands` nor to a central gate;
- a command uses a placeholder its event does not define;
- a command with placeholders contains shell operators.

`simt conf show|set|unset|lint` speaks for the new keys with the existing
journaling, because they are rows of the same table.

**Accept.** A manifest with `gates.postSliceStart: ["install"]` and a
matching command validates. A misspelled name, a `{plan.path}` placeholder on
a slice event, and `{slice.id}` inside a `&&` command are each a named
finding. `simt conf set gates.preSliceStart '["lint"]' --yes` writes and can be
undone.

**Files.** `src/manifest/schema.mjs`, `src/manifest/runtime.mjs`, `test/manifest-schema.test.mjs`

**Verify.** `node --test test/manifest-schema.test.mjs`, `node bin/simt.mjs check`

### LH04 — plan new, add, done and archive run their hooks

Each operation already computes its preview with `dryRun: true`. Wire the
four commands in this order: prepare (the dry run) → `pre-plan-*` with the
prepared context → apply → transition event → `post-plan-*` with the applied
result. The apply writes what was prepared or refuses: `plan new` refuses when
the prepared path was taken in between, and `plan add` and `plan done` refuse
when the row changed in between. Add the `plan.new` and `plan.add` transition
events. The hook calls live in `src/commands/plan.mjs` only, so the internal
`planDone` writes from the slice commands raise no plan hook. The preview
lists the declared hooks without running them. `--json` carries `hooks`.

**Accept.** Tests run the CLI in a staged fixture repository (`test/fixture.mjs`):

- a refusing `pre-plan-new` leaves no file and exits 1 with the hook's report;
- `post-plan-new` sees `{plan.path}` of the written file;
- a refusing `pre-plan-archive` leaves the document and every link untouched;
- `post-plan-archive` sees `{plan.to}`;
- a refusing `pre-plan-add` leaves the tracker untouched, and `post-plan-add`
  sees `{slice.id}` and `{plan.path}`;
- a refusing `pre-plan-done` leaves the row state, and `post-plan-done` sees
  `{slice.to}` and `{slice.sha}`;
- `slice start` on a fixture with `prePlanDone` declared does not run it;
- a dry run runs nothing and lists the hooks;
- the existing plan suites pass.

**Files.** `src/commands/plan.mjs`, `src/plan/author.mjs`, `src/plan/archive.mjs`, `src/plan/writer.mjs`, `test/plan-lifecycle.test.mjs`

**Verify.** `node --test test/plan-lifecycle.test.mjs test/plan-author.test.mjs test/plan.test.mjs test/write-plan.test.mjs`

### LH05 — slice start, finish and abandon run their hooks

Add one context builder in `slice-shared.mjs` that both commands use, for
tracked and prompt slices. Wire the commands as follows:

- `slice start`: `pre-slice-start` runs before the lease is claimed and the
  worktree is created; a refusal leaves no lease, worktree, brief, record or
  row change. `post-slice-start` runs in the worktree after the transition
  event; its failure keeps the started slice and names the rerun command.
- `slice finish`: `pre-slice-finish` runs in the worktree before the staged
  set, the committed range and the pre-commit gates are read, so a file the
  hook stages is committed. `post-slice-finish` runs in the main checkout
  after landing, under both the `merge` and `branch` strategies.
- `slice abandon`: `pre-slice-abandon` runs in the worktree before anything
  is removed, so a hook can save work; a refusal leaves the worktree, branch,
  record and lease in place. `post-slice-abandon` runs in the main checkout.

**Accept.** Tests run the CLI from a staged fixture repository at a path with
no siblings:

- a `post-slice-start` command writes a marker inside the worktree, which
  proves its cwd and `{slice.worktree}`;
- a refusing `pre-slice-start` leaves `git worktree list` and the tracker row
  unchanged;
- a refusing `pre-slice-finish` leaves no commit and the row still `Started`;
- `post-slice-finish` receives `{slice.sha}` equal to the landed commit;
- prompt-mode slices get an empty `{slice.doc}`;
- a refusing `pre-slice-abandon` leaves the worktree and branch, and
  `post-slice-abandon` runs after they are gone;
- the existing slice suites pass.

**Files.** `src/commands/slice-start.mjs`, `src/commands/slice-finish.mjs`, `src/commands/slice-abandon.mjs`, `src/commands/slice-shared.mjs`, `test/slice-lifecycle.test.mjs`

**Verify.** `node --test test/slice-lifecycle.test.mjs test/slice.test.mjs test/slice-finish.test.mjs test/slice-ops.test.mjs test/slice-continuation.test.mjs`

### LH06 — hooks run and hooks status speak lifecycle events

`simt hooks run <lifecycle-event> --slice <id>` (or `--plan <doc>`) rebuilds
the context from the slice record, the tracker or the document, then runs the
event: this is the rerun after a post hook fails. Running a pre event by hand
reports the answer and changes nothing. `simt hooks status` lists every
declared lifecycle event with its commands and whether each one resolves.
`--json` carries the same data. Spec and completions name the events and the
new flags.

**Accept.** `hooks run post-slice-start --slice <id>` in a fixture reruns the
marker command in the worktree. `hooks run` on an event with nothing declared
says so and exits 0. `hooks status --json` lists the lifecycle events. Shell
completion offers the event names.

**Files.** `src/commands/hooks.mjs`, `src/commands/hooks-status.mjs`, `src/commands/spec.mjs`, `test/hooks-lifecycle-cli.test.mjs`

**Verify.** `node --test test/hooks-lifecycle-cli.test.mjs test/hooks-install.test.mjs test/hooks-context.test.mjs`

### LH07 — guidance: slice-commit rule line, generated docs, changelog

Add one line to the projected slice-commit rule: when a lifecycle hook stops
`slice finish` or `slice start`, read its report and fix the cause, and never
work around it. This is additive, invalidates no existing behaviour, and is
stated as such in the commit. Regenerate the command reference and the
`simt-commands` skill, and add the CHANGELOG entry. Render the projected
region for a fixture repository and read it as that repository's agent.
Every path and command in it must resolve there, with no reference to this
repository's files.

**Accept.** `node scripts/docs-commands.mjs --yes` regenerates without drift.
`simt check` reports the region current after `simt sync --yes`. The rendered
region names only `simt hooks run`, `simt hooks status` and `simt.json`, all
of which exist in a consumer repository.

**Files.** `rules/mdc/slice-commit.mdc`, `CHANGELOG.md`, `docs/commands/`, `docs/reference/`, `skills/simt-commands/SKILL.md`

**Verify.** `node scripts/docs-commands.mjs --yes`, `node --test test/rules.test.mjs test/work-release.test.mjs`, `npm run lint`
