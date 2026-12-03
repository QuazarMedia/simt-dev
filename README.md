# simt-dev

**The local-first operating system for AI coding agents — deterministic code graphs, bounded task briefs, isolated slice worktrees, dual checkpoints, and verifiable evidence across every harness.**

[![simt-dev gate](https://github.com/QuazarMedia/simt-dev/actions/workflows/simt-dev-check.yml/badge.svg)](https://github.com/QuazarMedia/simt-dev/actions/workflows/simt-dev-check.yml)

[Quickstart](#60-second-quickstart) · [Capabilities](#what-it-gives-your-agent) · [Briefs & Graph](#directed-intelligence-not-blind-search) · [Worktrees & Gates](#parallel-slices-dual-checkpoints--evidence) · [Studio & Loop](#close-the-loop-studio-lessons--benchmarks) · [Commands](docs/commands/README.md)

![One deterministic core, every agent and door: rules, skills, ADRs, and a local SQLite code graph feed SIMT Core across CLI, MCP Server, Dual Hooks, and Local Studio for 11+ harnesses and 30+ stacks with zero runtime dependencies.](https://raw.githubusercontent.com/QuazarMedia/simt-dev/main/res/marketing/01-one-core-many-doors.png)

Coding agents can write code, yet waste context re-discovering repositories, drift across
tools, collide in shared branches, and skip checks when nobody is watching.

**simt-dev** turns your repository into a deterministic, machine-readable workspace for
**Claude Code, Cursor, Codex, OpenCode, Gemini CLI, GitHub Copilot, Antigravity, Qoder,
Pi, Mistral Vibe, and DeepSeek** (plus custom `.simt/harnesses/` definitions). The default
path is **100% local, deterministic, and zero-dependency** (built on Node 24's native
SQLite): no model calls, no network, no telemetry. CLI, MCP, hooks, and Studio all call
the exact same functions.

## What it gives your agent

| Pillar | What ships today |
| --- | --- |
| **Code Graph & Task Briefs** | Incremental SQLite FTS5 + symbol, commit, and co-change graph (retrieval v3 default, v4 opt-in) packs ranked files, symbol spans (`file:L1-L2 sym`), mapped tests, ADRs, skills, and lessons into a `<= 2 KB` brief. |
| **11+ Harnesses, 30+ Stacks** | Detects 30+ ecosystems from real build files and lockfiles, projecting native rules, `Simt-Agent`, skills, ignore files, hooks, MCP configs, and standalone `simt plugin` packages from one source. |
| **Plan & Slice Worktrees** | Dependency DAGs (`plan next\|batch\|graph\|lint`), disjoint parallel lanes, isolated Git worktrees (`slice start\|verify\|handoff\|resume\|finish`), and session file leases (`simt lease`). |
| **Dual Gates & Evidence** | Before-tool agent hooks block unapproved pushes, history rewrites, lease violations, and region edits with remedies; Git hooks record tree-SHA receipts so `pre-push` skips redundant re-runs on proven trees. |
| **Decisions, Knowledge & MCP** | Source-qualified ADRs (`simt decide`, `simt conf`), scoped knowledge/verification doors (`knowledge`, `verify`, `work`), and a read-only stdio MCP server (37 tools, 2 prompts, 9 `simt://` resources). |
| **Local Studio & Safe Writes** | Loopback-only dashboard (`simt studio`) with zero mutations; every repository writer defaults to dry-run (`--yes` to apply, `--diff` to inspect, `simt undo --yes` to revert untouched writes). |

[Ecosystem & stack matrix →](docs/reference/ecosystems.md) · [MCP surface →](docs/reference/mcp.md) · [Module map →](docs/reference/modules.md)

## 60-second quickstart

Requires **Node >= 24.0.0** for npm and PyPI on **macOS, Linux, or WSL2** (Homebrew and
standalone release binaries bundle their own Node runtime). [Support matrix →](docs/reference/support.md)

Install via `npm i -g simt-dev`, `npm i -D simt-dev`, `pip install simt-dev`, or
`brew install QuazarMedia/homebrew-tap/simt-dev`, then run in your repository:

```sh
simt init                              # preview detected stack, gates, and projections
simt init --yes --harness cursor       # apply rules, agent, and hooks (or claude/codex/...)
simt index                             # build the local SQLite FTS5 + symbol graph
simt brief "fix auth token refresh"    # bounded packet: files, spans, tests, ADRs, commands
simt studio                            # open the live local dashboard (optional, loopback only)
```

Every read-only command supports `--json`, `--max-bytes <n>`, and live discovery via
`simt help <command>` or `simt help --json`. [Installation guide →](docs/getting-started.md) · [Retrieval guide →](docs/guides/retrieval.md) · [Local work scopes →](docs/guides/local-work.md)

## Directed intelligence, not blind search

![Bounded task briefs: simt brief queries the local SQLite FTS5 and symbol graph prism to emit a 2 KB packet of files and spans, tests, decisions, blast-radius impact, and runner commands.](https://raw.githubusercontent.com/QuazarMedia/simt-dev/main/res/marketing/02-context-with-direction.png)

Instead of burning turns on recursive `grep`, start every task with a deterministic
packet that connects symbols, tests, decisions, and blast radius in one local call.

```sh
simt brief "add password reset"        # ranked files/spans, tests, ADRs, skills, lessons
simt why src/auth.ts                   # governing ADRs, rules, skills, gates, and lessons
simt impact src/auth.ts --max-hops 2   # direct & transitive importers, tests, cross-repo refs
simt map --task "token" --level names  # symbol-level ranking within a strict byte budget
```

Skills load progressively (`skills index` → `brief --only skills` → `skills show`) so
startup context stays lean (`simt tokens`). [Agent playbook →](docs/guides/agent-playbook.md)

## Parallel slices, dual checkpoints & evidence

![Parallel slice worktrees, dual checkpoints, and tree-SHA ledger: isolated slices flow through before-tool agent hooks and Git gates into a verified tree ledger that skips redundant re-runs.](https://raw.githubusercontent.com/QuazarMedia/simt-dev/main/res/marketing/03-checks-at-the-moment.png)

Coordinate one agent or a team safely in isolated Git worktrees, with enforcement at
both tool-call time and Git time — backed by cryptographic tree-SHA receipts.

```sh
simt plan batch --capacity 3           # pick conflict-free ready slices across disjoint lanes
simt slice start S12 --yes             # create worktree, branch, lease, and slice contract
simt hooks install --yes               # install Git-time phased gates + tree-SHA ledger
simt agent-hooks install --yes         # install before-tool checkpoints (block + remedy)
simt gate --changed                    # run only the tests reachable from your diff
simt slice finish S12 --yes            # verify gates, commit, record SHA, merge, and clean up
```

Only gates your repository can actually run are installed; `simt evidence` verifies that
cited test runs match the exact `git write-tree` on disk. [Pipeline architecture →](docs/architecture/pipeline.md)

## Close the loop: Studio, lessons & benchmarks

![Closed feedback loop around Simt Studio: gates and tests feed the evidence ledger, reviewed lessons, and sharper future task briefs.](https://raw.githubusercontent.com/QuazarMedia/simt-dev/main/res/marketing/04-close-the-loop.png)

Turn every session into durable repository intelligence you can inspect and measure:

- **Live local dashboard (`simt studio`):** inspect repository health, plan boards,
  slice worktrees, custody ledgers, startup token budgets, and benchmarks on loopback.
- **Human-reviewed memory (`simt lessons`):** capture failure-to-fix candidates from
  real gate runs and promote reviewed lessons into future task briefs and post-tool hints.
- **PR evidence & staged review (`simt pr-body`, `simt review`):** compile verifiable
  PR descriptions and structured ADR-008 diff reviews directly from recorded evidence.
- **Real Git-history benchmarks (`simt bench`):** mine tasks from your own commits to
  measure context and retrieval choices on your codebase — uplift is **measured on your
  repo**, never assumed. Optional local models are strictly opt-in (`--local`, `--embed`).

[Research & measurement plan →](docs/research/archive/0003-intelligence-amplifier-research-plan.md)

## Go deeper

- **Start:** [getting started](docs/getting-started.md) · [agent playbook](docs/guides/agent-playbook.md) · [workspace shapes](docs/guides/workspace-shapes.md)
- **Understand:** [architecture](docs/architecture/overview.md) · [module map](docs/reference/modules.md) · [MCP surface](docs/reference/mcp.md) · [decisions](docs/decisions-index.md)
- **Inspect:** [files written](docs/reference/files-written.md) · [exit codes](docs/reference/exit-codes.md) · [all commands](docs/commands/README.md)
- **Contribute:** [contributor guide](CONTRIBUTING.md) · [report a vulnerability](SECURITY.md)

Apache-2.0 · [Licence](LICENSE)
