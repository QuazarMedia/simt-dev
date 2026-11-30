---
simt-affects: ["src/hooks/gates.mjs", "src/hooks/dispatcher.mjs", "src/hooks/resolve.mjs", "src/manifest/schema.mjs"]
simt-supersedes: []
---
# ADR-281 — Phased parallel gate execution, staged-file filtering, and pre-commit ledger skips

Status: accepted · 2026-11-30

## Context

The hook dispatcher executed every declared gate sequentially, re-ran pre-commit gates on
`slice finish` even when they had already passed on the exact staged `indexTree`, materialized a
temporary `pre-push` worktree before checking skip or already-passed conditions, and could not
pass staged filenames safely to custom formatters or skip gates when no matching paths changed.

## Ruling

1. **Gates execute in three deterministic phases.**
   Phase 0 runs in-process built-ins (`secret-scan`). Phase 1 runs mutating `staged` gates
   sequentially and re-stages only files whose staged index blob matches the pre-format blob
   using `-z`-safe git queries. Phase 2 runs independent read-only gates concurrently up to
   `gates.concurrency` (default bounded by available parallelism), buffering output per gate and
   printing results in declared order.

2. **Per-gate `paths` and `extensions` filters skip unmatched edits cleanly.**
   Structured `gates.commands.<name>` declarations (`{ cmd, staged?, extensions?, paths?, timeout?, cwd? }`)
   and `gates.filters.<name>` skip a gate with an explicit receipt when zero touched files match.
   `{files}` / `{staged}` placeholders expand into direct `execFile` argv tokens chunked under
   POSIX `ARG_MAX` limits, never shell-interpolated strings.

3. **`pre-commit` honors exact `indexTree` ledger receipts and `failFast` cancellation.**
   When `gates.preCommitCache` is enabled (default `true`) and Phase 1 did not mutate staged blobs,
   non-mutating gates already proven green on the exact `(gate, indexTree, toolchainIdentity, gateConfigDigest)`
   skip with a cited receipt. `gates.failFast` cancels sibling in-flight processes cleanly on first
   failure.

4. **Pre-push skip checks precede worktree checkout.**
   Deletion pushes, non-code skips (ADR-147), and already-passed ledger proofs (ADR-120) are
   evaluated against the target revision before materializing a temporary worktree, and clean-HEAD
   pushes execute in-place without worktree duplication.

## Consequences

- `gates.commands.<name>` accepts either a legacy command string or a typed structured object.
- `gates.concurrency`, `gates.failFast`, `gates.preCommitCache`, `gates.prePushBaseBranch`,
  `gates.focusedMode`, `gates.worktreeSymlinks`, `gates.filters`, and `gates.profiles` are
  validated by `src/manifest/schema.mjs`.
- `slice finish` and `git commit` share one ledger-backed skip contract, eliminating double runs.

## Rejected

- **Shell string interpolation for `{files}`.** Rejected: filenames containing spaces, quotes, or
  shell metacharacters would create command-injection and quoting bugs.
- **Unbounded parallel execution across mutating gates.** Rejected: concurrent index writes and
  formatter edits race on shared files and corrupt partial-stage protections.
