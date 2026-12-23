---
simt-id: core
simt-title: Shared rules
simt-applies: always
simt-priority: hard
---

# Shared rules

Where a rule cites a decision, run `simt rules why simt:ADR-NNN` to read it,
including whether it is still in force.

These rules are stack-agnostic. Whatever is specific to your stack, your product or your
commands belongs in this repository, not here.

## Truth

- Never claim a test you did not run, a check you did not execute, or a deploy you did not
  perform.
- Read the real runner manifest before running anything. A command absent from it is not a
  command. (Which file that is depends on the stack: `package.json` scripts, Gradle tasks,
  `pyproject.toml` entry points.)
- Report what you left alone: unrelated dirty files, skipped checks, unreviewed scope.

## Git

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

## Refactoring

- Outside the current change's blast radius, do not refactor. (ADR-002)
- Inside it, a second real use extracts, and the extraction is finished: no orphaned imports,
  exports, styles, messages or files remain.
- A third copy of the same logic is a defect. So is an abstraction invented for one caller.

## Validation

- Focused tests are the default gate. A full suite runs only against a named trigger: phase
  exit, release gate, cross-system behaviour, a repo-declared numeric gate, explicit
  instruction, or pre-push on a declared protected branch. (ADR-003)
- Name the exact commands and test files. Partial pass is a blocker; `6/8 pass` is the
  canonical example of a blocked state. Never justify a skip without a pre-existing written
  reason. (ADR-006)
- Evidence discipline is mandatory everywhere. A **numeric** bar is declared per repo in the
  repository's manifest (`{manifest}`), never assumed centrally. (ADR-006)
- The pre-commit hook owns format and lint for staged files; do not re-run what it just ran.
  Manual runs are correct when the hook is absent, when diagnosing a failure, or for a check
  the hook does not cover. (ADR-004)
- Declare a gate only if this repository can run it — a script that exists, a tool that is
  installed, a command you name. A gate that cannot run blocks every commit until someone
  reaches for `--no-verify`. (ADR-017)
- Invoke tools through the repository's own runner — `npm run`, `uv run -m`, `./gradlew` —
  never a package runner like `npx` or a bare console entrypoint. (ADR-010)

## Surfaces

- Where a `simt` MCP server is installed, its tools answer the same questions as the CLI
  commands named here — one logic with two doors, not two systems. Use whichever surface
  your harness exposes; a result from either is the same evidence. (ADR-126)

## Code and review

- No type-system escapes, no unawaited async work, no debug printing in application code.
- A file past the review trigger (`limits.fileLines.warn`) needs a stated reason to stay
  whole; a file past the hard ceiling (`limits.fileLines.error`) must be split. Both are set
  in `{manifest}`. Generated files are exempt when the hook names the generator. (ADR-300)
  <!-- simt-check: max-file-lines -->
- Never weaken CSP, CORS, auth, audit, cache or validation controls to silence a test, warning
  or alert.
- Review verdicts are exactly three: `BLOCK`, `APPROVE WITH RESIDUAL RISK` (must list what was
  not reviewed), `APPROVE`. (ADR-008)
- Accessibility, correctness, privacy and security are hard gates, not subjective tradeoffs.
- Never direct two agents to edit the same files concurrently. Select the minimum viable team.
- Every agent works to a stated budget and stops at a concrete blocker rather than drifting.
  Approval by budget never converts a known failure into an approval.

## Scope of these rules

Product policy, stack-specific rule bodies, repo commands and paths stay in the repo. A rule
here states only what holds everywhere; the moment one repository needs an exception, it is that
repository's rule, not a widening of this one.