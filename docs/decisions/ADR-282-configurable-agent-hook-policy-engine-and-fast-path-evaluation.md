---
simt-affects: ["src/agenthooks/policy.mjs", "src/agenthooks/decide.mjs", "src/agenthooks/prompt.mjs", "src/manifest/schema.mjs"]
simt-supersedes: []
---
# ADR-282 — Configurable agent-hook policy engine and fast-path evaluation

Status: accepted · 2026-11-30

## Context

Every agent tool invocation paid full CLI startup, module-graph loading, and repeated git config
subprocesses, while Cursor allowed-call hooks erroneously logged synthetic denial lessons. Meanwhile,
repositories had no typed way to declare protected paths, AST-matched blocked commands, advisory
`warn` policies, session-deduplicated prompts, or bounded post-edit micro-diagnostics.

## Ruling

1. **`agent-hook` executes through a slim fast-path entrypoint and optional warm socket.**
   `bin/simt.mjs` dispatches `agent-hook` directly to `src/agenthooks/entry.mjs` without loading
   the full CLI command table, and skips redundant `git rev-parse` calls when a verified project
   root is already provided.

2. **Repository `agentHooks` rules are typed, AST-evaluated, and support `deny` or `warn`.**
   `agentHooks.protectedPaths`, `agentHooks.blockedCommands` (matched against parsed command AST
   facts rather than raw regexes), and `agentHooks.policies` are validated in `simt.json`. Core
   safety policies (`push`, `rewrite`, `hooks-disable`, `generated`, `lease`) remain fail-closed
   by default and require explicit opt-out.

3. **Prompt delivery is session-deduplicated and post-edit checks are strictly bounded.**
   `agentHooks.prompt` (`skipTrivial`, `sessionDedup`, `includeGateStatus`, `backgroundIndex`)
   avoids re-injecting unchanged context on trivial turns and refreshes stale indexes in the
   background. `agentHooks.postEdit` (`secrets`, `fileLines`, `generatedRegions`,
   `watcherDiagnostics`) runs bounded in-process checks only on write/edit events.

## Consequences

- `agentHooks` configuration in `simt.json` is strictly typed by `src/manifest/schema.mjs`.
- Allowed tool calls never record fake `hook-denial` lessons, and `SIMT_ALLOW` overrides emit
  auditable `policy.overridden` events.

## Rejected

- **Raw regex command blocking.** Rejected: raw string patterns are trivially bypassed by shell
  wrappers, flags, and quoting, and produce false positives on comments and echoed text.
- **Unbounded post-tool checks.** Rejected: spawning full test or lint suites on every file edit
  stalls the agent loop and duplicates `simt watch`.
