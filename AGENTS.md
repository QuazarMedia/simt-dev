# AGENTS.md — simt-dev

## What this repository is

simt-dev is the **source** for everything the tool projects into other repositories: the
rule bodies, the Cursor rule files, the skill registry, the gate definitions and the hook
dispatcher. It is also a consumer of itself — it adopts its own repository with `simt init`.
See "Why this repository adopts itself".

If you are working in any other SIMT repository, this file does not apply to you — read that
repository's own `AGENTS.md`, where the rules generated from this one have landed.

## The rule this repository exists to enforce

**Every byte that leaves this repository must be readable and actionable by someone who has
only the receiving repository.**

That single sentence has been violated more often than any other, and every violation shipped.
The projected rules once told readers to edit a source tree they did not have, pointed at
`docs/decisions/`, cited a command (`simt sync`) that does not exist, and named repositories
from this estate. All of it was correct for its author and useless to its reader.

Before you write or change anything that leaves this repository, check it against this list:

| Check | The failure it prevents |
| --- | --- |
| Is the instruction addressed to the **reader** of the receiving repo? | "Edit the source in simt-dev" — advice for the author, projected into a file whose own header says do not edit |
| Does every **path** resolve in the receiving repo? | `docs/decisions/` resolves here and nowhere else; the receiving repo has no such directory |
| Does every **command** exist, under the name this package ships? | `simt sync` was cited before it existed, and 102 remedy strings named a command or a binary that does not exist |
| Does every **repository name** mean something outside this estate? | `simt-garmin` in the Android profile meant nothing to a reader in a different company |
| Can the reader **act** on it — command, not location? | A remedy naming a path is a second problem stacked on the first |
| Is it a **fact**, or decoration that misdescribes the artefact? | A manifest comment claimed each value cites its decision record; none did |

Two corollaries that are easy to get wrong:

- **Check the rendered output, not the source file.** A rule file reads fine and projects into
  nonsense. Render it, then read it as the receiving repository's agent would.
- **"Generic" is not "vague".** `docs/plans/` in a substitution default is *correct*: it names
  where a repo keeps its own plans and it resolves against the reader. The defect is a path
  that resolves against *this* repository, not any path that looks like one. Judge by who
  owns the path.

## Rules for changing this repository

- **A change to shipped rule text is a change to every repo at once.** `rules/core.md` is
  projected into all of them. Treat an edit there as a breaking change: state which existing
  behaviour it invalidates, and bump the ADRs that settle it rather than editing a ruling in
  place.
- **A decision gets a record.** Any change to what the tool *believes* — what a gate runs, what
  a rule requires, how a conflict is classified — is a ruling, and rulings live in
  `docs/decisions/` as a numbered record with a `Status:` line. Supersede by writing a new
  record and editing the old one's status, never by rewriting history in place.
- **Two homes, two ways to file.** This repository is the author of the library, so it has
  two decision sources (simt:ADR-305). A ruling a consumer can rely on (a tool contract) is a
  *package* decision: write it by hand in `docs/decisions/` under the next shipped number,
  because `simt decide` files into the repository's own source (`docs/dev-decisions`, `dev`) and
  numbers it there, which would collide with a shipped number. A ruling about this repository's
  own code, release or suite is a *repository* decision: file it with `simt decide`. Authority
  runs one way: a repository decision may supersede a package decision, never the reverse
  (simt:ADR-310).
- **Content is data; the engine is code.** A new ecosystem must arrive as a new profile file
  and, where detection cannot see it, a new `has-*` fact. If you are editing
  `src/projection/project.mjs` or `src/resolve/fingerprint.mjs` to make a *product* work, the
  design is wrong (ADR-013).
- **Determinism is a feature, not a limitation.** Resolution ranks by path, keyword, name,
  capability and stack, with no model and no network, specifically so a pull request can
  meaningfully diff the result. Do not add a heuristic that cannot be explained by a score.
- **Zero runtime dependencies, POSIX only.** `package.json` declares `"os": ["darwin","linux"]`
  and an empty dependency set. Adding either back needs a decision record (ADR-012).

## Rules for working here at all

- **Run the tool the way a consumer runs it.** A test suite that only exercises the tool from
  its own source tree cannot detect that the tool only works from its own source tree. That
  failure has happened three times: workspace resolution that only worked in the checkout,
  content lookup that only worked with a workspace, and — after both were ruled on — the suite
  itself reading skill bodies out of sibling repositories, which kept the gate red on every
  push to `main` while passing on the author's machine (ADR-031). `test/fixture.mjs` is what
  makes that structural: it stages the workspace and the git identity, and nothing in `test/`
  reaches outside the checkout. **Run the suite from a copy at a path with no siblings before
  you believe it.** That is how ADR-031 found two more tests asserting the checkout's directory
  name — which passed on every machine, for a reason that had nothing to do with the code.
- **Never claim a check you did not run.** In particular, `npm test` passing is not the same as
  the projected text being correct; for rule content, read the rendered region.
- **Do the tool's work with the tool.** When a task is one `simt-dev` performs — updating a
  tracker row, checking a region, running the gates, building a harness package — run
  `node bin/simt.mjs <command>` against the working tree instead of editing the artefact by
  hand. The command is the implementation of that task: a hand edit bypasses the writer and
  leaves the file in a shape the next run calls drift, and working on a writer without
  running it is how a fix ships unexercised.
- **Pick the next slice the tracker's way.** `node bin/simt.mjs plan next` answers the next
  ready slice; `--tier <class>` and `--wave <name>` keep it inside one class or one wave, and
  a filter that matches nothing says so rather than falling back to the whole tracker. A slice
  is tagged by writing its class in the tracker's `Tier` column — `L (S)` is an L slice with
  an S reviewer, because the tag is the cell's first word. `--lane <name>` keeps it inside
  one subsystem: lanes are meant to own disjoint file sets, so two agents may take two lanes
  at once, and never two slices of one lane.
- **Verify with the commands that exist.** `node bin/simt.mjs gate --changed` names the tests a
  change reaches, `evidence` the runs recorded against this tree, `status` the snapshot, and
  `review` the staged diff against the estate rules. None of them replaces running the test.
- **Commit locally and report the SHA. Push only on explicit approval** (ADR-001). Never
  push on a user's behalf unless asked for it, and never reach for `--no-verify`.
- **Delete what you create once the task ends** (dev:ADR-313). This covers scratch clones,
  indexes built for a check, panel caches and output, benchmark results and copied databases.
  Keep only what an open task still reads. Run the panel at its default `--cache-keep 2`. Before
  a job that writes gigabytes, check `df -h` and keep twice its size free: about 50 GB for a cold
  panel rebuild. Delete only your own artefacts: report anyone else's with its path and size. A
  `--cache-keep 20` once filled the disk with 171 GB of stale panel builds, and a rebuild died
  mid-index.
- **Do not refactor outside the blast radius** (ADR-002). A second real use inside the change
  extracts, and the extraction is finished; a third copy of the same logic is a defect, and so
  is an abstraction invented for a single caller.
- **Never write a comment that could be deleted.** A comment earns its place by recording why
  something non-obvious is true — the failure it prevents, usually. Restating the code is not
  a reason. Most of the design decisions in `src/` exist as comments because the mistake they
  prevent has already been made at least once.

## Layout

| Path | What lives there |
| --- | --- |
| `rules/core.md` | Stack-agnostic rules, projected into every repo |
| `rules/stacks/*.md` | One profile per ecosystem, projected on detection |
| `rules/work/*.md` | Optional work profiles (knowledge, procedures, remote operations), projected only on an explicit `work` declaration (ADR-146) |
| `rules/mdc/*.mdc` | Canonical Cursor rule files, projected with per-repo substitutions |
| `agents/simt-agent.md` | Canonical `Simt-Agent` instructions, projected per harness by `simt agents install` |
| `skills/simt-commands/SKILL.md` | Generated agent capability, CLI, MCP tool, prompt, and resource reference (`node scripts/docs-commands.mjs --yes`) |
| `graph/skills.graph.json` | The skill registry: capabilities, variants, byte sizes |
| `src/docs/` | Capability taxonomy (`capabilities.mjs`): the domain every command belongs to, read by `help --json` |
| `scripts/` | Writers that only maintain this checkout and do not ship: `docs-commands.mjs` renders `docs/commands/`, `docs/reference/` and `skills/simt-commands/SKILL.md` (renderers in `scripts/docs/`); `ci.mjs` refreshes the two `.github` files |
| `src/projection/` | Generated-region markers, rule selection, manifest, conflict scanning |
| `src/ci/` | The two `.github` files simt-dev ships: the gate and the Dependabot config |
| `src/tsconfig.mjs` | The TypeScript base file, its floor, and the checks it cannot replace |
| `src/toolchain.mjs` | The node, package-manager and `.nvmrc` pins, and the agreement between them |
| `src/hooks/` | Gate definitions, the POSIX shim generator, the dispatcher |
| `src/mcp/` | A read-only JSON-RPC surface over the same logic the commands use |
| `test/fixture.mjs` | The staged workspace and the identity-carrying `git`. Nothing in `test/` reads outside this checkout (ADR-031) |
| `docs/decisions/` | Numbered rulings that ship with the package: tool contracts a consumer can rely on. Read these before changing what the tool believes |
| `docs/dev-decisions/` | Rulings about this repository's own code, release and suite; not shipped. Declared as the `dev` source in `simt.json` and read as `dev:ADR-NNN` (simt:ADR-305) |
| `docs/plans/` | The four plans this was built from, with a state column per step; finished ones live in `docs/plans/archive/` |
| `docs/reviews/` | The numbered reviews and the tracker each one leaves behind; a finished one moves to `docs/reviews/archive/` with `simt plan archive` |
| `src/commands/` | One module per command, the spec that names them, and the dispatch table |

## Why this repository adopts itself

This repository runs `simt init` on itself: `simt.json` declares its gates, and the
generated region below carries the rules it projects. The region's `simt:sha=` stamp is a
digest of the rule *content* — `rules/` and the baselines — not of this repository's HEAD,
so a commit here does not go stale. `simt check` reports the region current until the rule
text itself changes, and `simt sync --yes` re-renders it when that happens.

The acceptance test for a change to rule text is therefore not `simt check` in this
repository. It is: render the region for a real repository, read it as that repository's
agent, and confirm every instruction in it is one that agent can act on.

<!-- simt:begin -->
<!-- simt:generated -->
<!-- simt:sha=4d5dd7b88127eb65fc216b470340156462138808 -->
<!-- simt:sources=rules/core.md,rules/stacks/python.md,rules/work/decisions.md,rules/mdc/intake-questions.mdc,rules/mdc/slice-commit.mdc,rules/mdc/test-gate.mdc -->
<!-- Generated content. Do not edit by hand - your changes are overwritten.
     Run `simt sync --yes` to regenerate, or `simt check` to see what is stale. -->

## Core

Where a rule cites a decision, run `simt rules why simt:ADR-NNN` to read it,
including whether it is still in force.

These rules are stack-agnostic. Whatever is specific to your stack, your product or your
commands belongs in this repository, not here.

### Truth

- Never claim a test you did not run, a check you did not execute, or a deploy you did not
  perform.
- Read the real runner manifest before running anything. A command absent from it is not a
  command. (Which file that is depends on the stack: `package.json` scripts, Gradle tasks,
  `pyproject.toml` entry points.)
- Report what you left alone: unrelated dirty files, skipped checks, unreviewed scope.

### Git

The commit and push procedure - order, message format, worktrees - is the `slice-commit`
rule; follow it for every commit and push.

- Commit locally, report the SHA. **Push only on explicit approval.** (ADR-001)
- Before asking for push approval, state whether the push triggers a deployment, a migration
  or any remote mutation.
- Once approved, you may push directly without the pre-push gate re-running the full suite
  when you already ran that suite green on the current state and changed nothing since: cite
  the already-passing run as the pass, and the gate recognizes the evidence and skips the
  re-run rather than paying for it again. (ADR-120)
- Never use `--no-verify`. Rebase, reset and history rewrites need explicit approval.
  Amend needs it too, with one exception that runs without asking: a commit that missed
  a change that belongs with it, or the test fix for a failure that commit caused, is
  amended into that same commit.
- Never commit failing, partial, secret-bearing or unrelated work.

### Refactoring

- Outside the current change's blast radius, do not refactor. (ADR-002)
- Inside it, a second real use extracts, and the extraction is finished: no orphaned imports,
  exports, styles, messages or files remain.
- A third copy of the same logic is a defect. So is an abstraction invented for one caller.

### Validation

- Focused tests are the default gate. A full suite runs only against a named trigger: phase
  exit, release gate, cross-system behaviour, a repo-declared numeric gate, explicit
  instruction, or pre-push on a declared protected branch. (ADR-003)
- Name the exact commands and test files. Partial pass is a blocker; `6/8 pass` is the
  canonical example of a blocked state. Never justify a skip without a pre-existing written
  reason. (ADR-006)
- Evidence discipline is mandatory everywhere. A **numeric** bar is declared per repo in the
  repository's manifest (`simt.json`), never assumed centrally. (ADR-006)
- The pre-commit hook owns format and lint for staged files; do not re-run what it just ran.
  Manual runs are correct when the hook is absent, when diagnosing a failure, or for a check
  the hook does not cover. (ADR-004)
- Declare a gate only if this repository can run it — a script that exists, a tool that is
  installed, a command you name. A gate that cannot run blocks every commit until someone
  reaches for `--no-verify`. (ADR-017)
- Invoke tools through the repository's own runner — `npm run`, `uv run -m`, `./gradlew` —
  never a package runner like `npx` or a bare console entrypoint. (ADR-010)

### Surfaces

- Where a `simt` MCP server is installed, its tools answer the same questions as the CLI
  commands named here — one logic with two doors, not two systems. Use whichever surface
  your harness exposes; a result from either is the same evidence. (ADR-126)

### Code and review

- No type-system escapes, no unawaited async work, no debug printing in application code.
- Enforced: by `simt check`: a file longer than `limits.fileLines.warn` lines warns and one longer than `limits.fileLines.error` fails (both are set in `simt.json`)
- Never weaken CSP, CORS, auth, audit, cache or validation controls to silence a test, warning
  or alert.
- Review verdicts are exactly three: `BLOCK`, `APPROVE WITH RESIDUAL RISK` (must list what was
  not reviewed), `APPROVE`. (ADR-008)
- Accessibility, correctness, privacy and security are hard gates, not subjective tradeoffs.
- Never direct two agents to edit the same files concurrently. Select the minimum viable team.
- Every agent works to a stated budget and stops at a concrete blocker rather than drifting.
  Approval by budget never converts a known failure into an approval.

### Scope of these rules

Product policy, stack-specific rule bodies, repo commands and paths stay in the repo. A rule
here states only what holds everywhere; the moment one repository needs an exception, it is that
repository's rule, not a widening of this one.

## Stack: python

Applies to: Python — `pyproject.toml`, `requirements.txt` or `setup.py`. The
environment rules — how to invoke tools, and which lockfile owns them — are in the
`uv` profile (`simt rules show uv`), which selects on a committed `uv.lock`.

### Invocation

- Run through the repository's own runner: `uv run` where a `uv.lock` is committed,
  `poetry run` where a `poetry.lock` is, and the repository's documented wrapper
  otherwise. See `simt rules show uv` for the form that must not be used.
- Never invoke a tool from whatever environment the shell happens to have. It will
  usually be a different copy of the package than the one under test, and the failure
  it produces looks like a bug in the code.

### Typing

- No `typing.Any`. Accept `unknown`-equivalent types (`object`) at genuinely untrusted
  boundaries and narrow explicitly.
- `Mapping` for a read-only parameter, `dict` for a value that is mutated. Returning a
  concrete `dict` from a function annotated `Mapping` forces a copy on every caller.
- Every public function annotated. An unannotated signature is a review finding.

### Tests

- `fail_under` is set per repo in the repository's manifest (`simt.json`) (ADR-006).
  Where a repo requires 100 %, treat it as a behavioural gate: an uncovered path is
  either a missing test or dead code, and both are defects.
- No `pytest.skip` without a pre-existing written justification.
- Test the narrowest layer that proves the behaviour; reach for an integration test
  only when the behaviour is genuinely cross-system.

### Diff hygiene

- `git diff --check` before handoff: no whitespace errors, no conflict markers, no
  stray debug prints.
- Generated artifacts (coverage output, build directories, caches) are not committed.

### Async

- `Awaitable` in annotations, never a bare coroutine where an `Awaitable` is the contract.
- No blocking I/O on the event loop.
- No unbounded task creation: a fan-out needs a concurrency limit.

## Stack: work/decisions

Where a decision cites a record, run `simt rules why <source:ADR-NNN>` to read it
along with its effective status and replacement chain (ADR-269, ADR-270).

### Reading and citing authority

- Run `simt brief "<task>"` or `simt why <path>` before changing governed areas.
- Treat accepted repository decisions as repository policy and `simt` package decisions
  as the ecosystem baseline.
- Follow explicit supersession chains (`simt-supersedes`); never rely on same-number
  shadowing, file order, or recency.
- Cite `<source>:ADR-NNN` when provenance matters: `simt` for a package decision,
  and the id `simt conf show decisions` lists for one of this repository's own.
- Surface authority conflicts instead of choosing a winner by recency or retrieval rank.

### Authoring and configuring

- Use `simt decide "<title>" --yes` to scaffold a new decision record and `simt conf`
  to configure decision sources, parser profiles, templates, or generated indexes.
- Keep runbooks operational; a runbook is not a substitute for an ADR.

Commands for this repository:

- test: `node scripts/run-tests.mjs gate`
- lint: `npm run lint`
- focused test (Python): `pytest {file}::{test}`
- focused test (Node): `node --test {file}`

New task? Run `simt brief "<task>"` before exploring; before editing a file, `simt why <file>`.

## Process: intake-questions

When starting, resuming, or scoping a feature slice or plan task, do not jump into code
without resolving open material decisions.

### Agent Defaults (Do Not Ask)

Apply documented defaults without questions for:

- Operational/procedural choices (tracker updates, commit vs push, validation depth,
  artifact shape).
- Slice sequencing and repository ownership when already defined in the active plan
  tracker table (`docs/plans/*`).
- Standard engineering conventions.

### When To Ask (1-5 Questions Max)

Ask only when a functionality, business, privacy, security, or technical decision is not
settled in authority docs, and the answer materially changes behavior, scope, contracts,
migrations, or risk.

Five is a ceiling, not a quota. Ask fewer when fewer decisions are genuinely open; never pad
the list to reach it, and never split one decision into several questions to fit under it.

- Ask the user, offering choices with the recommended one first.
- If that is not available, present numbered choices with `(recommended)` on the first option.
- Do not ask operational or procedural choices; apply the best documented option.

### Small work (no plan file)

When the whole of the work is small — fewer than three slices — do not create a plan file.
Plan it and implement it directly, in a single slice: state the slice and its acceptance
checks, resolve any material decisions, and build it. The `docs/plans/*` tracker table and
its `NNNN-slug.md` deliverable are for work that spans multiple slices; a single slice has
nothing to track. The slice-commit procedure still applies to the one commit it produces.

### Required First Turn

1. State the smallest independently valuable slice, the owning repo, the active plan
   tracker task ID (from `docs/plans/*`), and the acceptance checks.
2. Either ask the unresolved material decision questions, or state that the authority docs
   leave no material open decision and proceed to implementation.
3. Proceed without waiting when no material decision remains.

## Process: slice-commit

A slice is the smallest change that is independently valuable on its own. Committing
one is a mechanical procedure with a fixed order, because every step after it depends
on the one before: you cannot review a diff you have not staged, and you cannot claim
evidence for a test you have not run.

### Commit message

A message is read by the next agent before they are told what to do. The title says
what changed in one line; the body carries what that line cannot — what the change
is, why it was asked for, and what was run to prove it. A reader never reconstructs
that from the patch.

The title is Conventional Commits: imperative, no trailing period, a short scope slug
that names the subsystem — not a ticket id.

    feat(dispatcher): skip the test gate on a push that already passed

The body is sections in a fixed order, separated by one blank line. `What` and
`Why` are always present; the other two appear only when they have something to say.

    What: <the title said out: what the change is, in one to two sentences>

    Why: <the task, defect, or decision that asked for this, in one to three sentences>

    Delta: <before> -> <after>

    Evidence: <what ran on this tree, and what it said>

`What` is the title in a sentence or two — the change explained, not a file list
recited. It is capped on purpose: one to two sentences, never a paragraph, and no
more detail than the title asks for. `Why` is the one claim the diff cannot make.
`Delta` states a change the patch does not show by itself — skipped work, scheduling,
wire format — as one line with an ASCII arrow, never a paragraph. `Evidence` names
the commands that ran and their result; it is the fixed shape that makes "never
claim a test you did not run" checkable, and it appears only when something ran.

The state before the change is not a section of its own: `Delta` carries the
before -> arrow, and the diff is the before written down. A section that recites
what the tree already shows spends words on what the patch will show anyway.

The message ends with a trailer block, the last paragraph after one blank line:
decision and task ids on a `Refs:` line when a record settles the change, then the
attribution in the form git renders as a co-author. Trailers are the part of a message
with a grammar, so the ids sit where `git log --grep` finds them:

    Refs: ADR-120
    Co-Authored-By: SIMT Dev <dev@simt.app>

The attribution stays even when every section is dropped. Labels and trailers are
ASCII; wrap at 72 columns.

### Order

1. **Run the focused test the change needs**, through the repository's own runner,
   naming the exact command and the exact file — see `test-gate`. A full suite is
   for a named trigger, not for progress.
2. **Stage only what the slice touched.** `git status` first, and leave unrelated work
   alone. Report what you left alone; silence about it reads as "I reverted it".
3. **Read the staged diff.** Not the working tree — the diff. It is what will be
   committed, and it is the last chance to notice a file that does not belong.
4. **Write the message in the format above.** The title names what changed; the body
   carries what the diff cannot, and omits what it already shows.
5. **Commit.** `git commit`, non-interactive. Report the SHA.
6. **Stop.**

### Pushing is a separate decision

**Never push because the work is finished.** Push is a separate act with its own
approval, and pushing the branch a remote treats as production can deploy it.

Before asking for approval, state what the push will do: which branch, how many
commits, and whether it triggers a deployment, a migration, or any other remote
mutation. Then wait. Approval to commit is not approval to push.

Never use `--no-verify`. A hook that fails is telling you something about the change;
skipping it turns a gate into a suggestion and the next person has no way to know it
was skipped.

Once the push is approved, you may push directly without the pre-push gate re-running
the full suite when you already ran that suite green on the current state and changed
nothing since: the gate records every run against the tree it ran on, recognises that
evidence, and skips the re-run, reporting the skip and the record that earned it.
Cite the already-passing run as the pass — do not claim a re-run that did not happen.
(ADR-120)

### Worktrees

A worktree is the unit of isolation for concurrent work. The rules that keep it honest:

- **One agent, one worktree, one slice.** Never direct two agents at the same files
  concurrently; give each its own worktree and a slice whose files do not overlap.
- **Start from the record, not from memory.** `simt slice start <id>` creates the
  worktree for the tracker row and returns its path; work in that path, not the main
  checkout. Read or refresh the slice contract with `simt slice brief <id>`.
- **Keep in-flight slices verified and current.** Use `simt slice status` to inspect
  active worktrees and leases, `simt slice sync <id> --yes` to rebase or merge the base
  branch into the worktree, `simt slice verify <id>` to check extracted acceptance tests
  and commands before landing, and `simt slice handoff <id> --yes` /
  `simt slice resume <id> --yes` to carry bounded continuation state across sessions.
- **Mark blockers and clean stale state explicitly.** Use `simt slice block <id>
  --reason "<why>" --yes` when a slice is blocked, and `simt slice gc --yes` to prune
  clean orphaned worktrees and expired leases.
- **Finish from the main checkout.** `simt slice finish <id>` runs the declared gates
  and commits the staged work on the slice branch — or, when nothing is staged, lands
  the commit already on its branch — records the SHA in the main checkout's tracker,
  merges the branch into the main checkout (or prepares a PR branch with `--strategy
  branch`, or hands off to review with `--review`), and removes the worktree and its
  branch (ADR-209, ADR-210). It refuses when run inside the worktree, because a worktree
  cannot delete the directory that shell is standing in. A slice is not done when its
  worktree is green — it is done when that one command has merged it.
- **A kept worktree is a failure to report.** `finish` removes a worktree only when it
  can do so without discarding untracked work. A kept worktree and branch are named in
  its output; remove them once their contents are accounted for, and report what was
  left behind.
- **A refusing lifecycle hook is an answer.** When a hook the repository declares
  stops `slice start`, `slice finish` or another plan or slice command, read its report
  and fix the cause; never remove the hook or work around it to get past it. When a hook
  that runs after the action fails, the action is already done: fix the cause and rerun
  the hook with the command the failure names (`simt hooks run <event> --slice <id>`).
  `simt hooks status` lists what each event runs.
- **Never rewrite history across worktrees.** A rebase, reset or amend in one worktree
  changes the base every other worktree branched from; coordinate it, or do not do it.

### What never belongs in a commit

- Failing, partial, or unrun work. A commit is a claim; a partial one is a false one.
- Secrets, tokens, or generated artefacts that drift.
- Work nobody asked for. Unrelated changes in a slice commit are invisible in review
  and impossible to revert on their own.

## Process: test-gate

Applies to every feature slice, bugfix, and plan tracker task. Docs/config-only chores are
exempt from test deltas but require named doc/format checks to pass.

### Implementer Requirements

1. **Name exact commands and test files**: your test runner, through the repository's own script or task, selecting
   `path/to/the.changed.test.ts` on its own.
2. **100% Pass Required**: the named commands must exit 0 with every test passing. A
   partial pass (e.g. 6/8 passing) is a hard blocker, and so is quoting the passing subset.
3. **Behavioral Test Deltas**:
   - New feature/contract/route path -> new or extended test asserting the behavior.
   - Bugfix -> regression test reproducing the failure mode.
   - If no test file changed, justify why the existing tests fully prove the invariant.
4. **Cross-Repo Order**: commit the API producer (contract/migration) before any
   consumer generates against it. Never apply remote migrations or deploy from uncommitted
   code.

### Reviewer Mandatory Block

Return `BLOCK` when:

- Any test fails, is skipped (without pre-existing justification), or is unrun.
- An executable diff has no test delta and no explicit justification.
- The coordinator cites partial suite results or defers a failing test.
- **Consumer side:** a consumer requires a new API field with no backward-compatibility or
  deploy-order evidence.
- **Producer side:** the API producer ships without a test asserting the new invariant
  or field.

The last two are complementary, not alternatives. A reviewer that checks only one of them
misses half of the failure they exist to catch.

## Disclosure

- release-process — Use when releasing simt-dev: cutting a version, writing the changelog, bumping the version, tagging, the publish and publish-channels workflows, npm publishing with trusted publishing, the PyPI and Homebrew channels, or deprecating a version.
- simt-commands — Complete command, MCP tool, prompt, and resource reference for simt-dev: read-only vs mutating permissions, workflow mapping, and live self-discovery for any agent.

<!-- simt:end -->
