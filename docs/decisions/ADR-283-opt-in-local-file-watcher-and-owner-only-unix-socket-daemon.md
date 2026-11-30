---
simt-affects: ["src/watch/fs-watch.mjs", "src/watch/runner.mjs", "src/watch/socket.mjs", "src/manifest/schema.mjs"]
simt-supersedes: []
---
# ADR-283 — Opt-in local file watcher and owner-only Unix-socket daemon

Status: accepted · 2026-11-30

## Context

`simt-dev` had no native file watcher: Studio polled `events.jsonl` every 100 ms even when idle,
`status --line` went stale after hand edits, and agent hooks re-parsed manifests, leases, and git
config on every tool call. Developers and agents needed instant feedback and pre-warmed ledger
receipts without background daemons becoming mandatory or introducing network attack surfaces.

## Ruling

1. **`simt watch` is strictly opt-in, zero-dependency, and POSIX-only.**
   File watching uses native `fs.watch` (recursive FSEvents on macOS, dynamic directory-tree
   inotify on Linux) with ignore filtering and bounded polling fallback, coalescing rapid write
   bursts (`watch.debounceMs`) and cancelling superseded in-flight gate process groups immediately.

2. **The local acceleration socket is an owner-only Unix-domain socket with cold fallback.**
   When active, `simt watch` listens on `.simt/local/watch.sock` (`chmod 0600`), never TCP, with
   strict payload and timeout bounds and automatic idle shutdown (`watch.idleTimeoutMin`). If the
   socket is absent, stale, or slow, callers fall back transparently to cold direct evaluation.

3. **Background pre-warming writes verified ledger receipts and bounded diagnostics.**
   When `watch.prewarmLedger` is enabled and no edits occur during a passing run, the runner
   records verified `worktreeTree`/`indexTree` entries into `.simt/local/ledger.jsonl` and writes
   compact per-file diagnostics to `.simt/local/diagnostics.json` without storing secret bytes.

## Consequences

- `watch.*` keys (`debounceMs`, `gates`, `focusedTests`, `prewarmLedger`, `idleTimeoutMin`) are
  validated by `src/manifest/schema.mjs`.
- Studio event tailing upgrades from continuous 100 ms polling to `fs.watch` with a slow fallback.

## Rejected

- **Localhost TCP socket server.** Rejected: TCP binds a network port reachable by other local
  processes/users without filesystem `0600` owner isolation.
- **Mandatory background daemon.** Rejected: git hooks and agent hooks must always remain 100%
  functional in cold single-shot environments.
