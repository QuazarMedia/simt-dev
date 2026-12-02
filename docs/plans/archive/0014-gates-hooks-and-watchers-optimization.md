# Plan 0014 — Gates, git hooks, agent hooks, and file watchers optimization

Status: **closed** — 18 row(s): 18 Complete · 2026-12-02

## Scope

Audit, harden, and radically optimize every gate and hook surface in `simt-dev` — git hooks
(`pre-commit`, `commit-msg`, `pre-push`), the gate dispatcher, the evidence ledger, secret
scanning, focused test execution, LLM agent hooks (`pre-tool-use`, `post-tool-use`,
`prompt-submit`), and a brand-new native file-watcher / optional local-socket pre-warming
layer — so both human developers and autonomous LLM agents experience near-instant feedback,
zero redundant work, airtight policy enforcement, and rich configurable productivity features.

All work preserves `simt-dev`'s non-negotiable invariants: zero runtime dependencies,
POSIX-only (`darwin`, `linux`), deterministic explainable rules and skips, fail-closed
security boundaries, dry-run by default with `--yes` to write, strictly read-only MCP
parity, and zero internal-estate leakage into consumer repositories.

This plan records the complete code review audit, the target architecture, and the bounded
slices (`GH01`–`GH18`) that deliver it.

## Decision basis

| Existing decision | Constraint this plan preserves |
| --- | --- |
| ADR-001 | Local commits only; push requires explicit approval; never reach for `--no-verify`. |
| ADR-003 | Focused tests by default; full suite only on declared triggers. |
| ADR-004 | Pre-commit owns format and lint on staged files; do not re-run work already proven. |
| ADR-006 | Evidence discipline is mandatory; partial pass is a hard blocker. |
| ADR-010 | Always invoke tools through the repository's own runner, never bare `npx`/global bins. |
| ADR-012 | Zero runtime dependencies, POSIX-only (`darwin`, `linux`). |
| ADR-013 | Ecosystem tools, gate presets, and policy shapes are data profiles, not engine branches. |
| ADR-017 | Only declare gates the repository can actually run; fail closed when unrunnable. |
| ADR-031 | All tests run isolated with no sibling repositories or checkout-name assumptions. |
| ADR-087 / ADR-197 | Evidence ledger binds runs to exact `subjectTree` and `indexTree` hashes. |
| ADR-094 / ADR-198 | `simt gate` selects tests by reverse import closure, with `--strict` / `--precise`. |
| ADR-100 | Built-in zero-dependency `secret-scan` runs in-process without printing secret bytes. |
| ADR-101 | Leases fail closed and are enforced by pre-edit agent hooks. |
| ADR-120 | Already-green evidence on the exact tree earns a cited skip rather than a re-run. |
| ADR-126 | MCP remains strictly read-only; no tool mutates the repository. |
| ADR-147 | Non-code pushes skip test gates cleanly when within declared paths/extensions. |
| ADR-258 | Small pushes run focused import-closure tests and failed-tests-first reruns. |
| ADR-270 | Typed repository configuration is validated and managed through `simt conf`. |

Three new decision records are created in `GH01` via `simt decide` (taking the next free
ADR numbers at execution time):

1. **Phased parallel gate execution, staged-file filtering, and pre-commit ledger skips** —
   settling deterministic execution phases (`builtin` -> mutating `staged` + `restage` ->
   parallel read-only `script`/`command`), per-gate `paths`/`extensions` skip contracts,
   safe `{files}` argv substitution, and pre-commit `indexTree` skip receipts.
2. **Configurable agent-hook policy engine and fast-path evaluation** — settling typed
   `agentHooks` manifest rules (`deny` vs `warn`, `protectedPaths`, `blockedCommands`,
   shell-write guards), per-session `prompt-submit` deduplication, and bounded
   `post-tool-use` micro-diagnostics.
3. **Opt-in local file watcher and owner-only Unix-socket daemon** — settling `simt watch`,
   background pre-warming into the evidence ledger, `.simt/local/watch.sock` (`0600`, no
   TCP, idle auto-shutdown, transparent cold fallback), and event-driven Studio tailing.

## Code review findings

Every defect and bottleneck below was verified directly in the codebase at HEAD (`5b969e99`).

### Critical defects (correctness, data integrity, security)

1. **P0: Cursor `pre-tool-use` records a fake `hook-denial` lesson on EVERY ALLOWED tool call**
   (`src/commands/agenthook.mjs:135-155`, `src/agenthooks/render.mjs:324-329`).
   Because Cursor installs hooks with `failClosed: true`, `decisionJson()` returns
   `{"permission":"allow"}` (non-null) for allowed calls. `agenthook.mjs` checks only
   `if (json === null) return EXIT.OK;` and NEVER checks `decision.decision === 'deny'`
   before dynamically importing `../memory/lessons.mjs` and calling `recordHookDenial()`.
   Every single `ls`, `read`, `grep`, or `edit` in Cursor pollutes `.simt/local/lessons.jsonl`
   with synthetic `"blocked by policy"` denial entries AND pays the module-load + disk-write
   tax on every tool call.
2. **`deliverLessonRecall()` resolves repository root backwards and skips `repoRoot()`**
   (`src/memory/lessons.mjs:715`).
   Uses `row?.root?.(payload) ?? payload?.root ?? options.root ?? process.cwd()` instead of
   prioritizing `options.root` (`--root` from `$CLAUDE_PROJECT_DIR` / shim) and normalizing
   via `repoRoot()`. Packaged hooks and subdirectory calls miss `docs/lessons/` completely.
3. **Pre-edit lease check misses directory and slice worktree leases**
   (`src/agenthooks/decide.mjs:399-405`).
   Uses exact key lookup `live.get(rel)` instead of `leaseCovers(lease, rel)`, so `kind: 'dir'`
   leases and active slice worktree leases are never enforced by pre-edit hooks.
4. **Shell parser bypasses and false-positive crashes in `src/agenthooks/shell.mjs` and
   `src/agenthooks/policy.mjs`**
   - `parseGit()` (`shell.mjs:365-393`) skips attached `-c<val>` (`git -cCore.hooksPath=/dev/null`)
     and fails to consume space-separated values for global flags (`git --work-tree /tmp push`,
     `--namespace`, `--super-prefix`, `--exec-path`, `--config-env`), mistaking `/tmp` for the
     subcommand and bypassing `push`, `rewrite`, and `hooks-disable`.
   - `hooks-disable` (`policy.mjs:100-124`) ignores `GIT_CONFIG_PARAMETERS`,
     `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`, and non-`rm` hook destruction (`mv .simt/hooks ...`,
     `chmod -x .simt/hooks/pre-commit`, `truncate`, `unlink`, shell redirection `> .simt/hooks/pre-commit`).
   - `match()` (`shell.mjs:82-92`) counts `(` and `)` inside quotes, breaking on valid
     commands like `(echo ")" && git push)`.
   - `readWord()` (`shell.mjs:110-180`) does not recognize `#` shell comments, so a comment
     with an apostrophe (`git status # don't push`) throws unbalanced-quote and triggers
     false-positive regex fallback denials.
   - `unwrap()` (`shell.mjs:196-263`) stops on `env -- git push` and misses common wrappers
     (`timeout`, `nohup`, `stdbuf`, `caffeinate`, `setsid`).
   - Shell write commands (`echo x >> AGENTS.md`, `sed -i`, `tee`, `mv`, `cp`) produce
     `writes: []`, bypassing `generated` and `lease` write policies completely.
5. **Corrupted remedy string in `resolveGate()`** (`src/hooks/resolve.mjs:204`).
   Literal syntax garbage `` `this is a bug in simt-dev; )}', ')}` `` is emitted directly
   to users if an unknown gate kind is encountered.
6. **Single-quote shell injection risk in `renderChainedShim()` and OpenCode `BIN` splitting**
   (`src/hooks/shim.mjs:193`, `src/agenthooks/opencode.mjs:25, 44`).
   `TARGET='${target}'` does not guard against single quotes in `target`, and `opencode.mjs`
   does `BIN.split(' ')` which breaks whenever the shim path or repo path contains a space.
   `agenthooks/shim.mjs` also hardcodes `npm i -D` instead of the detected package manager.
7. **Non-atomic ledger rotation race and brittle fail-closed on any historical corrupt line**
   (`src/ledger/index.mjs:258-275`, `src/hooks/push-skip.mjs:243`).
   `rotateLedger()` overwrites `ledger.jsonl` directly with `writeFile()` (no temp file +
   atomic `rename`), risking truncation under concurrent worktree gate runs. Worse, any single
   damaged line anywhere in `ledger.jsonl` makes `resolveAlreadyPassedSkip()` permanently
   return `null` (`if (errors.length > 0) return null`).
8. **40-hex SHA-1 assumptions break SHA-256 git repositories**
   (`src/hooks/push-skip.mjs:53, 240`, `src/ledger/index.mjs:121`).
   `HEX = /^[0-9a-f]{40}$/` rejects valid 64-character SHA-256 object/tree IDs.
9. **`stagedBlobs()` breaks on paths with spaces or non-ASCII characters**
   (`src/hooks/dispatcher.mjs:947`).
   Uses `git ls-files -s` without `-z`, so C-quoted filenames never match unquoted paths in
   `restage()`. Also `restage()` hardcodes `r.name === 'format'` (`dispatcher.mjs:752`) and
   `targets` assumes every staged tool has exactly 2 leading argv tokens (`resolution.argv.slice(2)`,
   `dispatcher.mjs:668`).
10. **Missing `gate.started` events and `dispatcher.mjs` at 982 lines**
    (`src/hooks/dispatcher.mjs:1-982`, `src/state/events.mjs:32`).
    `EVENT_KINDS` declares `'gate.started'` and Studio Pulse pairs start/finish brackets, yet
    the dispatcher never emits `'gate.started'`. Meanwhile `dispatcher.mjs` is 18 lines shy
    of the 1000-line hard limit (`limits.fileLines`).

### High-impact productivity & efficiency bottlenecks

11. **Agent-hook cold-start tax (~95–150 ms + 4 subprocesses on EVERY tool call)**
    (`bin/simt.mjs`, `src/agenthooks/shim.mjs`, `src/agenthooks/decide.mjs:182, 320`,
    `src/agenthooks/opencode.mjs:28`).
    Measured at ~95 ms for a single trivial Cursor allow (`ls -la`) before shim shell startup:
    each tool call spawns `/bin/sh` -> `git rev-parse` -> cold Node -> full CLI graph
    (`cli.mjs`, `spec.mjs`, `commands/index.mjs`) -> harness JSON disk reads -> `spawnSync`
    for `git config` aliases & `coreIgnoreCase` -> repeated `.gitmodules` reads inside
    `Promise.all`. Over a 200-tool-call agent session, this burns 20–35 seconds of pure dead
    latency. OpenCode even runs inside a persistent JS runtime yet calls blocking `spawnSync`!
12. **Zero file watchers anywhere in `simt-dev`** (`src/studio/events.mjs:17, 170`, `src/status.mjs`).
    There is no `fs.watch` in the entire codebase. Studio polls `events.jsonl` every 100 ms
    continuously (`stat()` 10x/sec while idle), `status --line` goes stale on any hand edit,
    and there is no background pre-warming of the live index, check cache, or fast gates while
    a developer or agent edits files.
13. **Double gate execution on `slice finish` and zero ledger skip on `pre-commit`**
    (`src/hooks/dispatcher.mjs:545-745`, `src/commands/slice.mjs:893`).
    `hooks run pre-commit` never consults `passEntryForGate()`. When `slice finish` runs
    pre-commit gates and then invokes `git commit`, the `pre-commit` hook re-runs every
    single gate a second time on the exact same staged tree. Manual `simt hooks run pre-commit`
    or watcher pre-warming likewise gets thrown away at commit time.
14. **Pre-push materializes a full temporary worktree BEFORE checking skips**
    (`src/hooks/dispatcher.mjs:375-465`, `src/hooks/head-worktree.mjs:45-55`).
    Even when a push is docs-only (`ADR-147`), deletion-only, or already proven green in the
    ledger (`ADR-120`), `runPushTarget()` checks out the entire repository via `git worktree add`
    and deletes it afterward. When a worktree IS needed, `head-worktree.mjs` symlinks ONLY
    root `node_modules` — breaking monorepo `packages/*/node_modules` and non-Node caches
    (`.venv`, `.gradle`, `target/`), forcing cold rebuilds on every push.
15. **Strictly sequential gate execution with no `failFast` or concurrency controls**
    (`src/hooks/dispatcher.mjs:545`, `src/testing/focused-run.mjs:67`).
    Independent read-only gates (`secret-scan`, `lint`, `typecheck`, `test@go`, `test@node`,
    `i18n-completeness`) run one by one instead of concurrently, and an early failure still
    waits for every remaining slow gate unless configured otherwise.
16. **Whole-repo `lint` and Prettier-only `format` on pre-commit**
    (`src/hooks/gates.mjs:49-68`, `src/hooks/resolve.mjs`).
    Despite ADR-004 ("format and lint are staged-only"), `lint` runs whole-repo `npm run lint`
    even when only a Markdown file changed; `format` hardcodes `prettier` and a JS/web
    extension list; and `gates.commands` cannot accept staged files via `{files}` or skip when
    no matching paths changed.
17. **Heavy per-gate ledger bookkeeping (`recordRun()`) and $O(N^2)$ stdout buffer copies**
    (`src/ledger/index.mjs:127-201`, `src/hooks/dispatcher.mjs:70`).
    Every gate in a single hook run recomputes a full `treeId()` (temp dir + index copy +
    `git check-ignore` + `git add -A` + `git write-tree`), reads the ENTIRE ledger twice
    (`readLedger()` + `rotateLedger()`, ignoring `readLedgerTail()`), and `tailCollector()`
    calls `Buffer.concat()` on every output chunk.
18. **Focused push disabled for `gates.commands.test`, new branches, and source-file retries**
    (`src/hooks/focused-push.mjs:61, 95, 185`, `src/testing/focused-run.mjs:130`).
    Non-Node repos using `gates.commands.test` can never use focused push; every first push
    of a feature branch (`remoteSha === ZERO_SHA`) falls back to the full suite instead of
    diffing against `merge-base`; `rerunFailures()` gives up if any source file changed
    instead of running failed tests first (fail-fast); `focusedGate()` records
    `kind: 'test-focused'` which `hasTestEvidence()` ignores on subsequent pushes; and
    `unproven` substring matching produces false positives on common basenames (`index.test.mjs`).
19. **Full-diff buffering in `secret-scan`** (`src/secrets.mjs:297-315`).
    Diffs every staged file (including huge lockfiles and binaries) into memory before
    filtering lockfiles and `gates.secretScan.ignore` paths in JS, instead of excluding them
    in `git diff --cached` pathspecs and bounding line/blob size.
20. **Unfiltered `prompt-submit` token burn and narrow `post-tool-use`**
    (`src/agenthooks/prompt.mjs:60-100`, `src/commands/agenthook.mjs:158-175`).
    `prompt-submit` re-injects full packets on trivial follow-ups (`"yes"`, `"go ahead"`) and
    repeats already-delivered context within the same session, silently does nothing when the
    index is cold (never triggers async refresh), while `post-tool-use` only recalls promoted
    lessons and misses instant post-edit micro-feedback (line-limit warnings, secret hits,
    generated-region touches, fresh watcher diagnostics).

## Target architecture

### 1. Three-speed gate execution model

Every gate event runs at the fastest honest speed that preserves fail-closed proof:

1. **Instant (0–10 ms) — Pre-warmed / Cached Skip**:
   - On `pre-commit`, check `passEntryForGate()` for the exact staged `indexTree` + gate
     definition digest + toolchain identity (invalidating cleanly if any staged file mutated).
   - On `pre-push`, inspect `simt.json` at `<revision>` via `git show`, evaluate non-code
     skips (`ADR-147`), deletion pushes, and ledger proof (`ADR-120`) **before** ever
     calling `git worktree add`. When the working tree is clean and `revision === HEAD`,
     allow zero-copy execution without worktree checkout.
2. **Fast (< 1–3 s) — Staged, Path-Filtered, & Phased-Parallel**:
   - **Phase 0 (In-process built-ins)**: `secret-scan` (pathspec-filtered at git boundary).
   - **Phase 1 (Mutating staged formatters/fixers)**: Runs sequentially, supports multi-ecosystem
     built-ins (`prettier`, `biome`, `oxfmt`, `ruff`, `gofmt`, `rustfmt`) and custom
     `{files}` / `{staged}` argv templates (passed via direct `execFile` / safe chunked argv,
     never shell string interpolation!), followed by `-z`-safe `restage()`.
   - **Phase 2 (Read-only checks — Parallel)**: Runs independent `lint`, `typecheck`, `test`,
     polyglot `@ecosystem` gates concurrently up to `gates.concurrency` (default `min(4, cpus)`),
     skipping any gate whose declared `paths`/`extensions` filter matches zero touched files,
     with deterministic output ordering and configurable `gates.failFast` (`true` | `false`).
   - **Single-pass tree hashing**: Compute `worktreeTree` + `indexTree` once per non-mutating
     phase and pass into `recordRun()`, using `readLedgerTail()` + atomic rotation.
3. **Smart Focused & Fail-Fast Testing**:
   - `focusedPush()` supports `gates.commands.test` (when `test.runner` is configured or
     auto-detected), uses `merge-base <defaultBase> HEAD` for new branches when configured,
     supports `gates.focusedMode: "precise"` (hunk-level symbol closure from `simt gate --precise`),
     runs previously failed tests **first** even when source files changed (fail-fast loop),
     and runs independent workspace test groups concurrently.

### 2. Typed, extensible configuration (`simt.json`)

```jsonc
{
  "gates": {
    "concurrency": 4,
    "failFast": true,
    "preCommitCache": true,
    "prePushBaseBranch": "origin/main",
    "focusedMode": "file", // "file" | "precise"
    "worktreeSymlinks": ["node_modules", ".venv", ".gradle"],
    "filters": {
      "lint": { "extensions": [".js", ".mjs", ".ts", ".tsx"] },
      "typecheck": { "paths": ["src/**", "tsconfig*.json"] }
    },
    "profiles": {
      "fast": { "preCommit": ["secret-scan", "format"], "failFast": true },
      "strict": { "preCommit": ["secret-scan", "format", "lint", "typecheck"], "failFast": false }
    },
    "commands": {
      "format": { "cmd": "ruff format {files}", "staged": true, "extensions": [".py"] }
    }
  },
  "agentHooks": {
    "socket": true,
    "timeoutMs": 5000,
    "protectedPaths": [".env*", "db/migrations/locked/**"],
    "blockedCommands": [
      { "id": "no-npx", "match": { "bin": "npx" }, "action": "warn", "reason": "Use the repo runner (ADR-010)." }
    ],
    "prompt": {
      "skipTrivial": true,
      "sessionDedup": true,
      "includeGateStatus": true,
      "backgroundIndex": true
    },
    "postEdit": {
      "secrets": true,
      "fileLines": true,
      "generatedRegions": true,
      "watcherDiagnostics": true
    }
  },
  "watch": {
    "debounceMs": 350,
    "gates": ["lint", "typecheck"],
    "focusedTests": true,
    "prewarmLedger": true,
    "idleTimeoutMin": 30
  }
}
```

Every existing flat string manifest (`gates.commands["test"] = "pytest"`) stays 100%
backward-compatible; structured gate objects, `filters`, `profiles`, `agentHooks`, and
`watch` are purely additive and validated by `src/manifest/schema.mjs`.

### 3. Ultra-low-latency Agent Hooks & Configurable Policy Engine

- **Fast-path CLI dispatch**: `bin/simt.mjs` short-circuits `argv[2] === 'agent-hook'`
  directly into a slim `src/agenthooks/entry.mjs`, skipping the full 40-command CLI registry
  and cutting cold startup latency by > 50%.
- **Optional local Unix-domain socket daemon (`.simt/local/watch.sock`)**: When `simt watch`
  is active (or started on-demand via `simt watch --daemon`), the agent-hook shim or slim
  client posts the JSON payload over the `0600` local socket and receives the policy decision
  in **< 5 ms** (with warm manifest, git aliases, leases, and `.gitmodules` in memory). If
  the socket is absent, busy, or unresponsive within 100 ms, execution transparently falls
  back to direct cold CLI invocation — zero reliability risk.
- **Native OpenCode plugin**: Calls the local socket or lightweight async worker instead of
  blocking `spawnSync` and handles spaces in paths cleanly, plus wires `post-tool-use`.
- **Configurable Policy Engine**: Preserves the 5 core policies (`push`, `rewrite`,
  `hooks-disable`, `generated`, `lease`), closes all shell-parser and redirection bypasses,
  and adds data-driven `protectedPaths`, `blockedCommands`, `deny` vs `warn` (advisory
  context injection!) modes, and auditable `SIMT_ALLOW` receipts in `events.jsonl`.
- **Smart `prompt-submit` & `post-tool-use`**:
  - `prompt-submit` skips trivial conversational turns (`"yes"`, `"thanks"`, `"commit"`),
    tracks delivered items per `session_id` in `.simt/local/prompt-sessions.json` to send
    only *delta* context on follow-up turns, injects a 1-line live watcher/gate health line
    when failing, and spawns a detached background `simt index` refresh when stale.
  - `post-tool-use` combines promoted-lesson recall (with fixed root precedence!) and
    opt-in, strictly bounded (< 30 ms, < 512 bytes) post-edit micro-checks: newly introduced
    secret patterns, file-line-limit crossings (400 / 800 / 1000), generated-region edits,
    and cached watcher diagnostics for the edited path.

### 4. Native File Watcher & Background Pre-Warming (`simt watch`)

- **Zero-dep POSIX watcher (`src/watch/fs-watch.mjs`)**: Uses `fs.watch({ recursive: true })`
  on macOS (FSEvents) and a clean directory-tree `fs.watch` manager on Linux (inotify) with
  `.gitignore` / `.simtignore` / `.git/` / `.simt/local/` exclusion and automatic polling
  fallback on unsupported filesystems.
- **Smart Coalescing & Cancellation (`src/watch/runner.mjs`)**: Debounces bursts of rapid
  agent/editor writes (`watch.debounceMs`), immediately kills any superseded in-flight gate
  process group (`process.kill(-pid, 'SIGTERM')`) on the next edit, refreshes the live index
  and `.simt/local/check.json`, runs configured fast gates and import-closure focused tests,
  writes structured per-file diagnostics to `.simt/local/diagnostics.json`, and records
  valid passing runs to `.simt/local/ledger.jsonl` so subsequent `git commit` / `git push`
  finish instantaneously via `ADR-120`!
- **Event-driven Studio & Observability**: Upgrades `src/studio/events.mjs` from continuous
  100 ms `stat()` polling to `fs.watch` with debounced fallback (0% idle CPU, < 5 ms UI
  latency), emits `gate.started` / `watch.tick` / `diagnostic.updated` events, and exposes
  `simt hooks bench` / `simt hooks timing` + read-only MCP tools (`watch_status`,
  `gate_timing`, `gate_diagnostics`).

## Waves

| Wave | Slices | Exit criterion |
| --- | --- | --- |
| **1: rulings, critical fixes, and policy hardening** | GH01, GH02, GH03 | ADRs ratified; typed schema validated; Cursor allow-denial bug, lesson root bug, leaseCovers, and shell-parser bypasses fixed |
| **2: fast ledger, pre-commit cache, lazy pre-push, and fast secrets** | GH04, GH05, GH06, GH07 | Atomic tail-read ledger with SHA-256 & `gate.started`; zero double runs on `slice finish`; zero-worktree skipped pushes; pathspec-filtered `secret-scan` |
| **3: parallel phased dispatcher, multi-ecosystem staged gates, and smart focus** | GH08, GH09, GH10 | `dispatcher.mjs` split <400 lines; phased parallel execution & `failFast`; safe `{files}` staged gates & path filters; custom-runner/merge-base/fail-fast focused push |
| **4: ultra-low-latency agent hooks and smart policy/context engine** | GH11, GH12, GH13 | Slim `agent-hook` entrypoint & native async OpenCode; configurable `agentHooks` rules (`deny`/`warn`/protected paths); deduped `prompt-submit` & bounded `post-tool-use` diagnostics |
| **5: native file watcher, local socket daemon, observability, and qualification** | GH14, GH15, GH16, GH17, GH18 | Zero-dep POSIX `fs.watch` + event-driven Studio; `simt watch` pre-warming & <5ms Unix-socket daemon; `hooks bench`/MCP parity; isolated no-siblings full suite green |

## Tracker

| ID | State | Slice | Lane | Tier | Reviewer | Depends on | SHA / Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GH01 | Complete | ADRs and typed manifest schema for parallel gates, agentHooks, and watch | config | M | S | — | 3eaf40d75a8100fdd564bb344ab4210ee87b3e75 · test: node --test test/manifest-schema.test.mjs test/hooks.test.mjs |
| GH02 | Complete | P0 fixes: Cursor allow-denial bug, lesson root order, leaseCovers, shim/resolve typos | agenthooks | M | S | — | 5813edc0b34180488bc3524c842238940d4aa5c4 · test: node --test test/agenthooks.test.mjs test/agenthooks-delivery.test.mjs test/hooks.test.mjs |
| GH03 | Complete | Hardened shell parser and policy bypass closure with cached git aliases | agenthooks | L | S | GH02 | 56507ff65de7c83dc654b700d6db9240e865208d · test: node --test --test-concurrency=4 test/agenthooks.test.mjs test/agenthooks-audit.test.mjs |
| GH04 | Complete | Fast atomic ledger: tail reads, phase-shared tree hash, SHA-256, `gate.started`, timing | ledger | L | S | GH01 | b2cb1ce2024576f61b97f9f2e738726f5a1b2852 · test: node --test --test-concurrency=4 test/ledger.test.mjs test/ledger-v2.test.mjs test/ledger-evidence.test.mjs |
| GH05 | Complete | Pre-commit ledger skip cache and unified `slice finish` deduplication | ledger | M | S | GH04 | d3d1c801d857d85c106fcc8ba221e0db71b99ac4 · test: node --test --test-concurrency=4 test/hooks.test.mjs test/slice.test.mjs test/slice-finish.test.mjs |
| GH06 | Complete | Lazy pre-push worktree materialization, clean-HEAD fast path, and ecosystem symlinks | dispatcher | L | S | GH04 | 9c9adbcd2135c8bbe406de461fcc755694e7ea8d · test: node --test --test-concurrency=4 test/hooks-push.test.mjs test/hooks-push-targets.test.mjs |
| GH07 | Complete | Streaming pathspec-filtered `secret-scan` with binary and line-size bounds | ledger | M | S | GH01 | 8cc2d0c944d2fd0227e99d8479976e5b6fd177a2 · test: node --test test/secrets.test.mjs |
| GH08 | Complete | Modularize `dispatcher.mjs` with phased parallel execution, `failFast`, and profiles | dispatcher | L | S | GH05, GH06 | fcfd49fb54f15bf096b22e718699783348cf464c · test: node --test --test-concurrency=4 test/hooks.test.mjs test/hooks2.test.mjs test/hooks3.test.mjs test/hooks-dispatcher.test.mjs |
| GH09 | Complete | Multi-ecosystem staged format/lint, safe `{files}` argv templates, and path filters | dispatcher | L | S | GH08 | 59f709e4cce875b144dd5c93db2ac72cad3bdd6c · test: node --test --test-concurrency=4 test/hooks.test.mjs test/hooks2.test.mjs test/hooks-dispatcher.test.mjs test/python-gate.test.mjs test/ecosystem-records.test.mjs |
| GH10 | Complete | Smart focused push: custom test commands, merge-base, fail-fast reruns, `--precise`, parallel groups | dispatcher | L | S | GH08 | 6aaed9aa · test: node --test --test-concurrency=4 test/hooks-focused-push.test.mjs test/hooks-focused-dispatch.test.mjs test/hooks-rerun-failures.test.mjs test/gate-precision.test.mjs |
| GH11 | Complete | Agent-hook hot-path acceleration: slim entrypoint, shim fast path, native OpenCode | agenthooks | L | S | GH03 | 1d608dbb · test: node --test --test-concurrency=4 test/agenthooks.test.mjs test/agenthooks-delivery.test.mjs |
| GH12 | Complete | Configurable `agentHooks` policy engine: custom rules, protected paths, warn mode, shell-write guard | agenthooks | L | S | GH01, GH11 | 13b91b82 · test: node --test test/agenthooks-custom.test.mjs test/command-agenthooks-explain.test.mjs test/agenthooks.test.mjs |
| GH13 | Complete | Smart `prompt-submit` dedup/skip/bg-refresh and bounded `post-tool-use` micro-diagnostics | agenthooks | L | S | GH02, GH12 | 4fd432df · test: node --test test/agenthooks-delivery.test.mjs test/work-agenthooks.test.mjs test/lessons.test.mjs test/agenthooks.test.mjs |
| GH14 | Complete | Zero-dep POSIX `fs.watch` coalescing engine and Studio `events.mjs` watch upgrade | watcher | M | S | GH01 | 114333b6 · test: node --test test/watch-fs.test.mjs test/studio-events.test.mjs test/studio-evidence.test.mjs |
| GH15 | Complete | `simt watch` background pre-warming: live index, check cache, cancellable focused gates, warm ledger | watcher | L | S | GH05, GH10, GH14 | ff667126ba33fd470017d46fc4088aef6bea0eea · test: node --test test/watch-runner.test.mjs test/spec.test.mjs test/help.test.mjs test/surface.test.mjs test/events.test.mjs test/deadcode.test.mjs test/shipped.test.mjs test/hooks.test.mjs |
| GH16 | Complete | Optional local Unix-domain socket daemon (`.simt/local/watch.sock`) for <5ms agent hooks | watcher | L | S | GH11, GH12, GH15 | a00f8c56c66cdbdeb7450f45ff241356f055189b · test: node --test test/watch-socket.test.mjs test/watch-runner.test.mjs test/agenthooks.test.mjs test/agenthooks-custom.test.mjs test/agenthooks-delivery.test.mjs test/lease.test.mjs test/deadcode.test.mjs |
| GH17 | Complete | Gate timing profiler (`hooks bench`), watch status, and read-only MCP/Studio surfaces | surfaces | M | S | GH04, GH15, GH16 | 0887dd678e21d83890a4ef2d0f4fa65c6d6dcdbb · test: node --test --test-concurrency=4 test/hooks-bench.test.mjs test/mcp.test.mjs test/mcp-spec.test.mjs test/mcp-schema.test.mjs test/studio-api.test.mjs test/studio-server.test.mjs test/status.test.mjs test/spec.test.mjs test/help.test.mjs test/surface.test.mjs test/deadcode.test.mjs test/shipped.test.mjs |
| GH18 | Complete | End-to-end verification, isolated no-sibling suite, latency benchmarks, and rule sync | surfaces | M | S | GH07, GH09, GH13, GH17 | b5c16fcd · test: node --test test/gates-e2e.test.mjs test/agent-references.test.mjs test/docs.test.mjs test/decisions-index.test.mjs test/hooks-install.test.mjs test/mapping.test.mjs test/rules.test.mjs test/scale-latency-regression.test.mjs test/unused-imports.test.mjs test/skill-coverage.test.mjs test/ledger-v2.test.mjs |

## Slices

### GH01 — ADRs and typed manifest schema for parallel gates, agentHooks, and watch

- **Files**: `docs/decisions/` (3 new ADRs created via `node bin/simt.mjs decide`),
  `src/manifest/schema.mjs`, `src/hooks/gates.mjs`, `src/gates/index.mjs`,
  `test/manifest-schema.test.mjs`, `test/hooks.test.mjs`.
- **Changes**:
  - Author the three governing ADRs via `simt decide` covering (1) phased parallel gates,
    path filters, `{files}` staged templates, and pre-commit ledger caching; (2) configurable
    `agentHooks` policy rules and smart prompt/post-tool delivery; (3) opt-in `simt watch`
    and owner-only Unix-domain socket daemon.
  - Extend `src/manifest/schema.mjs` with strict typed validation for additive keys:
    `gates.concurrency`, `gates.failFast`, `gates.preCommitCache`, `gates.prePushBaseBranch`,
    `gates.focusedMode`, `gates.worktreeSymlinks`, `gates.filters`, `gates.profiles`,
    structured `gates.commands.<name>` objects (`{ cmd, staged?, extensions?, paths?, timeout?, cwd? }`),
    `agentHooks.*`, and `watch.*`.
  - Keep 100% backward compatibility with existing string `gates.commands` manifests.
  - Add unit tests asserting valid declarations pass and malformed values fail with clear
    remedies.
- **Acceptance**:
  - `node --test test/manifest-schema.test.mjs test/hooks.test.mjs` passes 100%.
  - `node bin/simt.mjs check` exits 0.

### GH02 — P0 fixes: Cursor allow-denial bug, lesson root order, leaseCovers, shim/resolve typos

- **Files**: `src/commands/agenthook.mjs`, `src/memory/lessons.mjs`, `src/agenthooks/decide.mjs`,
  `src/hooks/resolve.mjs`, `src/hooks/shim.mjs`, `src/agenthooks/shim.mjs`,
  `src/agenthooks/opencode.mjs`, `test/agenthooks.test.mjs`, `test/hooks.test.mjs`.
- **Changes**:
  - Gate `recordHookDenial()` in `src/commands/agenthook.mjs` strictly on
    `decision.decision === 'deny'`, stopping fake denial records and `lessons.mjs` imports on
    every allowed Cursor tool call.
  - Fix root resolution precedence in `deliverLessonRecall()` (`src/memory/lessons.mjs:715`)
    so `options.root` outranks `payload` and resolves via `repoRoot()`.
  - Update `leaseViolations()` in `src/agenthooks/decide.mjs` to match via `leaseCovers()`
    rather than exact `live.get(rel)`, enforcing directory and slice-worktree leases.
  - Fix the corrupted remedy string at `src/hooks/resolve.mjs:204`.
  - Reject single quotes in `renderChainedShim()` (`src/hooks/shim.mjs:193`), use the
    detected package manager in `renderAgentHookShim()` (`src/agenthooks/shim.mjs`), and fix
    space-containing binary paths in `src/agenthooks/opencode.mjs`.
- **Acceptance**:
  - Regression test proves an allowed Cursor `pre-tool-use` writes zero entries to
    `.simt/local/lessons.jsonl`.
  - Regression tests cover `deliverLessonRecall` with `--root`, directory leases, chained
    shim quoting, and spaced OpenCode binary paths.
  - `node --test test/agenthooks.test.mjs test/agenthooks-delivery.test.mjs test/hooks.test.mjs`
    passes 100%.

### GH03 — Hardened shell parser and policy bypass closure with cached git aliases

- **Files**: `src/agenthooks/shell.mjs`, `src/agenthooks/policy.mjs`,
  `src/agenthooks/decide.mjs`, `test/agenthooks.test.mjs`, `test/agenthooks-audit.test.mjs`.
- **Changes**:
  - Fix `parseGit()` for attached `-c<k=v>` / `-C<dir>` and space-separated global flags
    (`--work-tree`, `--namespace`, `--super-prefix`, `--exec-path`, `--config-env`).
  - Fix `match()` to ignore parentheses/braces inside single/double quotes and teach
    `readWord()` to treat unquoted `#` at word start as a shell comment to EOL.
  - Extend `unwrap()` for `env --`, `timeout`, `nohup`, `stdbuf`, `caffeinate`, and `setsid`.
  - Close `hooks-disable` bypasses: `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT` /
    `GIT_CONFIG_KEY_*`, and destructive file operations on `.simt/hooks` (`mv`, `chmod`,
    `truncate`, `unlink`, shell redirection `>`/`>>`).
  - Extract shell write/redirection targets (`>`, `>>`, `tee`, `mv`, `cp`, `sed -i`) as
    command write facts so `generated` and `lease` policies inspect them too.
  - Cache `gitAliases()`, `coreIgnoreCase()`, and `.gitmodules` reads per root with mtime
    validation (and read `.git/config` directly where possible instead of `spawnSync`).
- **Acceptance**:
  - Regression tests cover every bypass spelling above AND confirm comments like
    `git status # don't push` and `(echo ")" && git status)` are allowed cleanly.
  - `node --test test/agenthooks.test.mjs test/agenthooks-audit.test.mjs` passes 100%.

### GH04 — Fast atomic ledger: tail reads, phase-shared tree hash, SHA-256, `gate.started`, timing

- **Files**: `src/ledger/index.mjs`, `src/hooks/push-skip.mjs`, `src/commands/evidence.mjs`,
  `src/hooks/dispatcher.mjs`, `test/ledger.test.mjs`, `test/ledger-v2.test.mjs`,
  `test/evidence.test.mjs`.
- **Changes**:
  - Switch `recordRun()` and `evidence check` from full-file `readLedger()` to bounded
    `readLedgerTail()` (with configurable tail window) and check file size before invoking
    `rotateLedger()`.
  - Make `rotateLedger()` atomic using temp file + `rename` so concurrent worktree runs
    cannot truncate `ledger.jsonl`.
  - Accept precomputed `{ worktreeTree, indexTree }` in `recordRun()` so a multi-gate
    non-mutating phase hashes the tree ONCE instead of once per gate.
  - Support both 40-char SHA-1 and 64-char SHA-256 git object/tree IDs (`/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/`)
    across `indexTreeId()`, `parsePushedRefs()`, and `resolveAlreadyPassedSkip()`.
  - In `resolveAlreadyPassedSkip()`, tolerate isolated corrupt older lines while still
    refusing corrupt tail records that affect the queried tree, reporting diagnostics clearly.
  - Emit `'gate.started'` events before each gate executes (matching `'gate.finished'`) and
    persist gate-config digest (`gateConfigDigest`) and `phase` on v2 ledger entries for
    timing analytics.
- **Acceptance**:
  - Unit tests verify atomic rotation under concurrent writes, SHA-256 tree ID acceptance,
    `gate.started`/`gate.finished` event pairs, and shared-tree hashing count.
  - `node --test test/ledger.test.mjs test/ledger-v2.test.mjs test/evidence.test.mjs` passes 100%.

### GH05 — Pre-commit ledger skip cache and unified `slice finish` deduplication

- **Files**: `src/ledger/index.mjs`, `src/hooks/precommit-skip.mjs` (new),
  `src/hooks/dispatcher.mjs`, `src/commands/slice.mjs`, `test/hooks.test.mjs`,
  `test/slice.test.mjs`.
- **Changes**:
  - Generalize `passEntryForGate()` to match `(gate, indexTree, toolchainIdentity, gateConfigDigest)`
    for non-mutating gates (`lint`, `typecheck`, `test`, `secret-scan`, custom commands) with
    a valid non-cancelled, non-timeout exit-0 entry not superseded by a later failure.
  - Enable `preCommitCache` (default `true`, opt-out via `gates.preCommitCache: false` or
    `SIMT_NO_CACHE=1`) inside `runGates('pre-commit')`: when a gate already passed on the
    exact staged `indexTree` and no earlier phase mutated the index, report `SKIPPED` with
    the cited prior run receipt.
  - Replace `slice.mjs`'s private `splitGates()` copy with the shared helper so `slice finish`
    + `git commit` never executes pre-commit gates twice.
  - Always invalidate the cached `indexTree` when Phase 1 (`format` + `restage`) modifies
    staged blobs so Phase 2 runs against the newly restaged tree.
- **Acceptance**:
  - Test proves running `hooks run pre-commit` twice on an unchanged staged tree runs gates
    once and skips on the second call with receipt; editing a staged file or setting
    `SIMT_NO_CACHE=1` re-runs the gate.
  - Test proves `slice finish` with hooks installed runs each pre-commit gate exactly once.
  - `node --test test/hooks.test.mjs test/slice.test.mjs` passes 100%.

### GH06 — Lazy pre-push worktree materialization, clean-HEAD fast path, and ecosystem symlinks

- **Files**: `src/hooks/dispatcher.mjs`, `src/hooks/head-worktree.mjs`,
  `src/hooks/push-skip.mjs`, `test/hooks-push.test.mjs`, `test/hooks-push-targets.test.mjs`.
- **Changes**:
  - Read `simt.json` at `<revision>` directly via `git show <revision>:simt.json` (falling
    back to checkout only if needed) and evaluate `resolveNonCodeSkip()`, deletion pushes,
    and `resolveAlreadyPassedSkip()` **before** calling `preparePushTree()`. Skip worktree
    creation entirely when every declared gate is skipped.
  - Add a **clean-HEAD fast path**: when `target.revision === HEAD` AND `git status --porcelain`
    is empty (no dirty or untracked files), execute directly in `root` without creating a
    scratch worktree (eliminating checkout/teardown latency on clean commits and CI).
  - Scope `resolveNonCodeSkip()` and `focusedPush()` to the specific target ref being
    evaluated in multi-ref pushes.
  - Upgrade `head-worktree.mjs` to symlink configured/detected ecosystem caches beyond root
    `node_modules`: nested workspace `node_modules` (depth-bounded), `.venv`/`venv`,
    `.gradle`, and any repo-declared `gates.worktreeSymlinks` (validated for repo containment).
- **Acceptance**:
  - Tests prove non-code push, deletion push, already-passed push, and clean-HEAD push create
    zero scratch worktrees; dirty-working-tree push still isolates in a scratch worktree and
    symlinks `.venv` / nested workspace `node_modules`.
  - `node --test test/hooks-push.test.mjs test/hooks-push-targets.test.mjs` passes 100%.

### GH07 — Streaming pathspec-filtered `secret-scan` with binary and line-size bounds

- **Files**: `src/secrets.mjs`, `test/secrets.test.mjs`.
- **Changes**:
  - Push default lockfile exclusions and `gates.secretScan.ignore` globs directly into
    `git diff --cached` pathspecs (`:(exclude)...`) so huge lockfiles are never diffed into
    memory at all.
  - Replace full-stdout buffering with line-by-line streaming (`readline` / chunked buffer)
    over `git diff --cached` with a configurable per-line scan cap (preventing regex/entropy
    stalls on minified single-line bundles while scanning prefixes/chunks safely) and
    explicit binary-file handling that skips known binary asset extensions (images, fonts,
    archives) without weakening text secret detection.
  - Export an in-process `scanContent(path, text, options)` helper so `post-tool-use` (GH13)
    can scan newly written edits in < 2 ms using the exact same rules.
- **Acceptance**:
  - Tests verify lockfiles are excluded at git diff level, large staged bundles stay bounded
    in time/memory, split-line secrets (A25) remain caught, and `scanContent()` matches
    `scanStaged()` findings.
  - `node --test test/secrets.test.mjs` passes 100%.

### GH08 — Modularize `dispatcher.mjs` with phased parallel execution, `failFast`, and profiles

- **Files**: `src/hooks/dispatcher.mjs`, `src/hooks/runner.mjs` (new),
  `src/hooks/restage.mjs` (new), `src/hooks/profiles.mjs` (new), `test/hooks.test.mjs`,
  `test/hooks2.test.mjs`, `test/hooks3.test.mjs`.
- **Changes**:
  - Split `src/hooks/dispatcher.mjs` (currently 982 lines!) into cohesive modules well under
    the 400-line target (`dispatcher.mjs`, `runner.mjs`, `restage.mjs`, `profiles.mjs`).
  - Fix `tailCollector()` $O(N^2)$ `Buffer.concat` loop by replacing it with a fixed ring
    buffer / chunk list coalesced once on close.
  - Implement **3-phase execution**:
    - Phase 0: built-in in-process gates (`secret-scan`).
    - Phase 1: mutating `staged` gates sequentially + `-z`-safe `restage()`.
    - Phase 2: independent read-only gates executed concurrently via a bounded worker pool
      (`gates.concurrency`, default `min(4, os.availableParallelism())`), buffering per-gate
      output and printing in deterministic declared order.
  - Implement `gates.failFast` (default `true` for pre-commit, configurable per manifest or
    `--fail-fast` / `--no-fail-fast`): on first failure in Phase 0/1 skip later phases; in
    Phase 2 cancel in-flight sibling process groups cleanly (`SIGTERM` -> grace -> `SIGKILL`).
  - Implement named `gates.profiles` selectable via `--profile <name>` or `SIMT_GATE_PROFILE`.
- **Acceptance**:
  - `src/hooks/dispatcher.mjs` and each extracted module are < 400 lines.
  - Tests verify parallel Phase 2 runs faster than sequential sum, deterministic output order,
    `failFast` cancellation, and profile selection.
  - `node --test test/hooks.test.mjs test/hooks2.test.mjs test/hooks3.test.mjs` passes 100%.

### GH09 — Multi-ecosystem staged format/lint, safe `{files}` argv templates, and path filters

- **Files**: `src/hooks/gates.mjs`, `src/hooks/resolve.mjs`, `src/hooks/restage.mjs`,
  `src/gates/index.mjs`, `test/hooks.test.mjs`, `test/hooks2.test.mjs`,
  `test/python-gate.test.mjs`.
- **Changes**:
  - Support structured `gates.commands.<name>` objects with `staged: true` and `{files}`
    placeholder. Resolve `{files}` into safe direct argv tokens (chunked under POSIX
    `ARG_MAX` limits, never shell-interpolated!) so arbitrary formatters/linters (`eslint`,
    `biome`, `ruff`, `black`, `gofmt`, `rustfmt`, `ktlint`, `shfmt`) run staged-only.
  - Broaden built-in staged tool detection beyond Prettier (`biome`, `oxfmt`, `ruff`,
    `gofmt`, `rustfmt`, `prettier`) driven by ecosystem records (ADR-013), returning explicit
    `targets` from `resolveGate()` instead of fragile `argv.slice(2)`.
  - Fix `restage()` to use `git ls-files -s -z` and run after ANY mutating staged gate
    (not hardcoded `r.name === 'format'`), and make `format` on `pre-push` run in check-only
    mode (`--check`) rather than skipping because `staged` is empty.
  - Implement `gates.filters.<name>` (`paths` and `extensions` globs): when touched files
    (staged on pre-commit, pushed diff on pre-push) have zero matches, skip the gate cleanly
    with an explicit reason (`no matching files touched`).
- **Acceptance**:
  - Tests verify `{files}` with spaces/quotes/metacharacters executes safely without shell
    injection, non-ASCII paths restage cleanly, path filters skip docs-only edits on `lint`,
    and multi-ecosystem formatters resolve via ecosystem data.
  - `node --test test/hooks.test.mjs test/hooks2.test.mjs test/python-gate.test.mjs` passes 100%.

### GH10 — Smart focused push: custom test commands, merge-base, fail-fast reruns, `--precise`, parallel groups

- **Files**: `src/hooks/focused-push.mjs`, `src/testing/focused-run.mjs`,
  `src/commands/gate.mjs`, `src/ledger/index.mjs`, `test/hooks-focused-push.test.mjs`,
  `test/hooks-focused-dispatch.test.mjs`, `test/hooks-rerun-failures.test.mjs`,
  `test/gate-precision.test.mjs`.
- **Changes**:
  - Allow focused push when `gates.commands.test` is set if `test.runner` is declared or a
    known runner (`pytest`, `go test`, `cargo test`, `vitest`, `jest`, `node --test`) is
    detected, rather than unconditionally disabling focused push.
  - Support `gates.prePushBaseBranch` (e.g., `origin/main` or auto-detected `refs/remotes/origin/HEAD`)
    for new-branch pushes (`remoteSha === ZERO_SHA`) via `git merge-base`, falling back to
    full suite if base cannot be resolved.
  - Enhance `rerunFailures()` to run previously failed tests **first** even when source files
    changed — failing fast in seconds if the bug is not fixed, and continuing to the full
    impacted selection once prior failures turn green.
  - Support `gates.focusedMode: "precise"` to use `preciseCoverage()` (hunk-level symbol
    closure) during focused push.
  - Run independent package groups in `executeFocused()` concurrently up to `gates.concurrency`,
    improve proven-file matching (preferring structured JSON/JUnit/TAP test reports when
    available over brittle basename substring checks), and recognize qualifying focused-test
    evidence cleanly on identical-tree re-pushes without relaxing full-suite requirements.
- **Acceptance**:
  - Tests verify custom runner focused push, merge-base new-branch diffing, failed-tests-first
    with source edits, parallel package groups, and structured report proof matching.
  - `node --test test/hooks-focused-push.test.mjs test/hooks-focused-dispatch.test.mjs test/hooks-rerun-failures.test.mjs test/gate-precision.test.mjs`
    passes 100%.

### GH11 — Agent-hook hot-path acceleration: slim entrypoint, shim fast path, native OpenCode

- **Files**: `bin/simt.mjs`, `src/agenthooks/entry.mjs` (new), `src/agenthooks/shim.mjs`,
  `src/agenthooks/render.mjs`, `src/agenthooks/opencode.mjs`, `test/agenthooks.test.mjs`.
- **Changes**:
  - Short-circuit `argv[2] === 'agent-hook'` in `bin/simt.mjs` straight to a slim
    `src/agenthooks/entry.mjs` that avoids importing `src/cli.mjs`, `src/commands/spec.mjs`,
    and the rest of the CLI command registry.
  - Eliminate redundant `git rev-parse --show-toplevel` in `.simt/hooks/agent-hook` when
    `$CLAUDE_PROJECT_DIR` / `$CURSOR_PROJECT_DIR` / `--root` is already supplied and contains
    `.simt/hooks`, cutting one subprocess spawn from every tool call.
  - Cache parsed built-in harness adapter metadata statically in memory without re-walking
    all loader files on every call unless `.simt/harnesses/` exists.
  - Upgrade the generated OpenCode plugin (`src/agenthooks/opencode.mjs`) to use async
    execution (never blocking `spawnSync`), support the local socket when active (GH16), and
    wire `post-tool-use` delivery cleanly.
- **Acceptance**:
  - Benchmark test verifies cold `agent-hook pre-tool-use` startup drops significantly from
    the ~95 ms baseline and loads zero unrelated CLI command modules.
  - `node --test test/agenthooks.test.mjs test/agenthooks-delivery.test.mjs` passes 100%.

### GH12 — Configurable `agentHooks` policy engine: custom rules, protected paths, warn mode, shell-write guard

- **Files**: `src/agenthooks/policy.mjs`, `src/agenthooks/decide.mjs`,
  `src/agenthooks/custom.mjs` (new), `src/agenthooks/render.mjs`,
  `src/commands/agenthooks-explain.mjs`, `test/agenthooks.test.mjs`,
  `test/command-agenthooks-explain.test.mjs`.
- **Changes**:
  - Support data-driven repository rules from `simt.json` `agentHooks`:
    - `protectedPaths`: globs blocked (or warned) on writes and shell redirections
      (e.g., `.env*`, frozen migrations, production manifests).
    - `blockedCommands`: structured matchers (`{ id, match: { bin, sub?, flag?, argPattern? }, action: "deny" | "warn", reason, adr? }`)
      evaluated against the parsed `commandFacts()` AST (never fragile raw regexes!).
    - Per-policy overrides (`agentHooks.policies.<id>: "deny" | "warn" | "off"` with core
      safety policies requiring explicit opt-out and logged in `hooks status --agent`).
  - Support `action: "warn"` advisory mode on harnesses that support pre-tool additional
    context (or stderr note), letting teams nudge agents (e.g., `"use uv run instead of pip"`)
    without hard-blocking exploration.
  - Log `SIMT_ALLOW` override grants cleanly into `.simt/local/events.jsonl` (`policy.overridden`)
    for auditability, and surface custom rules in `simt agent-hooks explain`.
- **Acceptance**:
  - Tests verify `protectedPaths`, `blockedCommands` AST matching, `warn` vs `deny` output
    per harness, shell-redirection protection, and `agent-hooks explain` reporting.
  - `node --test test/agenthooks.test.mjs test/command-agenthooks-explain.test.mjs` passes 100%.

### GH13 — Smart `prompt-submit` dedup/skip/bg-refresh and bounded `post-tool-use` micro-diagnostics

- **Files**: `src/agenthooks/prompt.mjs`, `src/agenthooks/post.mjs` (new),
  `src/commands/agenthook.mjs`, `test/agenthooks-delivery.test.mjs`, `test/work-agenthooks.test.mjs`.
- **Changes**:
  - Upgrade `prompt-submit` (`src/agenthooks/prompt.mjs`):
    - **Trivial prompt skip** (`agentHooks.prompt.skipTrivial`, default `true`): skip packet
      assembly on short conversational confirmations (`"yes"`, `"ok"`, `"commit"`, `"lgtm"`,
      <= 20 chars with no paths/identifiers), saving latency and context tokens.
    - **Per-session deduplication** (`agentHooks.prompt.sessionDedup`, default `true`): track
      already-delivered decision/rule/file IDs per `session_id` in a bounded, auto-pruned
      `.simt/local/prompt-sessions.json` so follow-up prompts deliver only *new* delta items.
    - **Live gate status header** (`includeGateStatus`): prepend a 1-line summary when the
      check cache or watcher diagnostics currently report failing gates.
    - **Async background index refresh** (`backgroundIndex`): when `loadLiveGraph({ build: false })`
      finds a cold/stale index, spawn a single rate-limited detached background `simt index`
      (guarded by `.simt/local/index-refresh.lock`) so the *next* prompt is warm without
      blocking the current turn.
  - Upgrade `post-tool-use` (`src/agenthooks/post.mjs`):
    - Preserve promoted-lesson recall on failed commands, and add opt-in, strictly time- and
      byte-bounded (< 30 ms, < 512 bytes) post-edit micro-diagnostics after Write/Edit calls:
      (a) `scanContent()` secret hit on newly written bytes, (b) `limits.fileLines` threshold
      crossing (400 / 800 / 1000 lines), (c) generated-region boundary drift, and (d) cached
      watcher diagnostics for the edited path (read-only O(1) JSON read from `.simt/local/diagnostics.json`).
- **Acceptance**:
  - Tests verify trivial-prompt skip, session dedup delta output, rate-limited background
    refresh spawn, and post-edit secret/line-limit/watcher diagnostic injection within budget.
  - `node --test test/agenthooks-delivery.test.mjs test/work-agenthooks.test.mjs` passes 100%.

### GH14 — Zero-dep POSIX `fs.watch` coalescing engine and Studio `events.mjs` watch upgrade

- **Files**: `src/watch/fs-watch.mjs` (new), `src/watch/ignore.mjs` (new),
  `src/studio/events.mjs`, `test/watch-fs.test.mjs` (new), `test/studio-evidence.test.mjs`.
- **Changes**:
  - Build a zero-dependency POSIX file watcher (`src/watch/fs-watch.mjs`) supporting:
    - macOS native `fs.watch({ recursive: true })` and Linux dynamic directory-tree `fs.watch`
      (watching newly created subdirectories and cleaning up deleted ones), with automatic
      graceful fallback to bounded stat polling if `EMFILE`/`ENOSPC` occurs.
    - Deterministic ignore filtering (`.git/`, `.simt/local/`, `node_modules/`, `.venv/`,
      `.gitignore`, `.simtignore`) so build artifacts and ledger writes never cause watch loops.
    - Debounce + event coalescing (`debounceMs`, default 350 ms) that emits normalized
      `{ changed: string[], deleted: string[], seq: number }` batches.
  - Upgrade `src/studio/events.mjs` from continuous 100 ms `stat()` polling to `fs.watch` on
    `.simt/local/` (with a slow 2000 ms safety fallback timer for inode rotation / missing
    file creation), cutting idle Studio CPU wakeups by > 95% while reducing event delivery
    latency from ~50 ms average to < 5 ms.
- **Acceptance**:
  - Tests verify coalescing bursts of 20 rapid writes into 1 batch, ignore filtering,
    nested-directory creation, fallback mode, and Studio SSE live delivery + rotation resync.
  - `node --test test/watch-fs.test.mjs test/studio-evidence.test.mjs` passes 100%.

### GH15 — `simt watch` background pre-warming: live index, check cache, cancellable focused gates, warm ledger

- **Files**: `src/watch/runner.mjs` (new), `src/watch/diagnostics.mjs` (new),
  `src/commands/watch.mjs` (new), `src/commands/index.mjs`, `src/commands/spec.mjs`,
  `src/status.mjs`, `src/state/events.mjs`, `test/watch-runner.test.mjs` (new).
- **Changes**:
  - Implement `simt watch` (foreground interactive/JSON stream, plus `--daemon`, `status`,
    `stop` subcommands with PID file `.simt/local/watch.pid` and idle auto-shutdown).
  - On each coalesced edit batch:
    1. Immediately cancel any superseded in-flight gate process group (`SIGTERM` -> `SIGKILL`)
       so stale test runs never waste CPU or race with fresh edits.
    2. Incrementally refresh the live index / CSR snapshot when stale and update
       `.simt/local/check.json` (eliminating the `status --line` hand-edit blind spot).
    3. Run configured non-mutating `watch.gates` (path-filtered) and, when `watch.focusedTests`
       is enabled, run import-closure focused tests (`executeFocused()`) on changed files.
    4. Write compact per-file diagnostics (errors, line numbers, failing test IDs, timestamps)
       atomically to `.simt/local/diagnostics.json` (bounded size, never storing secret bytes).
    5. When `watch.prewarmLedger` is enabled and no edits occurred during the run, record the
       passing run to `.simt/local/ledger.jsonl` with its verified `worktreeTree`/`indexTree`
       so subsequent `git commit` and `git push` earn instant `ADR-120` skips!
  - Emit `watch.started`, `watch.tick`, `diagnostic.updated`, and `watch.stopped` events to
    `.simt/local/events.jsonl`.
- **Acceptance**:
  - Tests verify edit -> cancel prior run -> debounced focused run -> `.simt/local/diagnostics.json`
    written -> ledger pre-warmed -> subsequent `hooks run pre-commit` skips with receipt.
  - `node --test test/watch-runner.test.mjs` passes 100%.

### GH16 — Optional local Unix-domain socket daemon (`.simt/local/watch.sock`) for <5ms agent hooks

- **Files**: `src/watch/socket.mjs` (new), `src/agenthooks/client.mjs` (new),
  `src/agenthooks/entry.mjs`, `src/agenthooks/opencode.mjs`, `src/watch/runner.mjs`,
  `test/watch-socket.test.mjs` (new).
- **Changes**:
  - Add an owner-only (`chmod 0600`) Unix-domain socket server at `.simt/local/watch.sock`
    inside `simt watch` (never TCP, zero network, stale-socket cleanup on startup, strict
    payload size cap of 1 MiB, per-request timeout).
  - Keep manifest, compiled custom policies, git aliases, `.gitmodules`, leases (mtime-watched),
    and live diagnostics warm in memory inside the daemon.
  - Have `src/agenthooks/entry.mjs` (and `opencode.mjs`) attempt a fast socket round-trip
    (connect + read timeout 100 ms) when `.simt/local/watch.sock` exists and
    `agentHooks.socket !== false`; on any ENOENT/ECONNREFUSED/timeout/protocol error,
    transparently fall back to direct cold evaluation with zero user-visible failure.
  - Support `simt watch --daemon` auto-idle-shutdown (`watch.idleTimeoutMin`, default 30 min)
    so background daemons never leak indefinitely.
- **Acceptance**:
  - Tests verify socket permissions are `0600`, warm `pre-tool-use` round-trip answers in
    < 15 ms in CI (< 5 ms typical) with identical JSON/exit codes to cold path, stale sockets
    are cleaned, and killed/hung sockets fall back cleanly to cold execution.
  - `node --test test/watch-socket.test.mjs` passes 100%.

### GH17 — Gate timing profiler (`hooks bench`), watch status, and read-only MCP/Studio surfaces

- **Files**: `src/commands/hooks.mjs`, `src/commands/hooks-bench.mjs` (new),
  `src/commands/hooks-status.mjs`, `src/mcp/tools.mjs`, `src/mcp/index.mjs`,
  `src/studio/server.mjs`, `test/hooks-bench.test.mjs` (new), `test/mcp.test.mjs`.
- **Changes**:
  - Add `simt hooks timing` / `simt hooks bench` (read-only analysis of `.simt/local/ledger.jsonl`
    and optional `--run` dry benchmark): computes per-gate p50/p95/max wall-clock time,
    skip-hit rate, parallel speedup estimate, and actionable optimization suggestions
    (e.g., `"lint ran on 12 docs-only commits — add gates.filters.lint"`).
  - Surface watcher state, custom `agentHooks` policies, socket status, and cache-hit summary
    in `simt hooks status` and `simt status --line`.
  - Add strictly read-only MCP tools (`watch_status`, `gate_timing`, `gate_diagnostics`)
    backed by the exact same fact functions as CLI and Studio (ADR-035, ADR-126).
  - Surface live gate timings and active watcher diagnostics in Studio API endpoints.
- **Acceptance**:
  - Tests verify `hooks timing --json`, `hooks status --json`, and read-only MCP tools return
    identical facts with zero repository writes.
  - `node --test test/hooks-bench.test.mjs test/mcp.test.mjs` passes 100%.

### GH18 — End-to-end verification, isolated no-sibling suite, latency benchmarks, and rule sync

- **Files**: `test/gates-e2e.test.mjs` (new), `rules/core.md` (only if user-facing rule
  guidance needs an update; verify rendered consumer output per `AGENTS.md`),
  `AGENTS.md` (regenerated via `node bin/simt.mjs sync --yes` if rules changed),
  `docs/plans/0014-gates-hooks-and-watchers-optimization.md`.
- **Changes**:
  - Add an end-to-end integration test exercising the complete productivity loop in an
    isolated temp repo (using `test/fixture.mjs`, zero sibling access):
    `simt watch` -> file edit -> live diagnostics + pre-warmed ledger -> warm socket
    `agent-hook` allow/deny/warn + `post-tool-use` diagnostic -> instant cached `pre-commit` ->
    lazy zero-worktree `pre-push` -> `hooks timing` report.
  - Verify rendered consumer projection (`AGENTS.md` / Cursor rules) in a synthetic receiving
    repository to confirm zero `simt-dev`-only paths, commands, or estate names leak.
  - Run the full test suite from an isolated copy with no sibling directories (ADR-031) and
    record before/after latency benchmarks (agent-hook cold & warm, pre-commit cached &
    parallel, pre-push lazy skip & clean-HEAD, Studio idle wakeups).
- **Acceptance**:
  - `node --test test/gates-e2e.test.mjs` passes 100%.
  - Full `npm test` from an isolated no-sibling copy passes 100%.
  - `node bin/simt.mjs check` exits 0 with zero blocking findings.
