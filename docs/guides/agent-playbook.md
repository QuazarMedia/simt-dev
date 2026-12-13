# Agent playbook: how and when to use every capability

An agent working in an adopted repository should use `simt` as its primary orientation,
retrieval, governance, planning, validation, and memory layer rather than scanning files
by hand. Every read-only CLI command accepts `--json` and `--max-bytes <n>`, and paired
read-only MCP tools and `simt://` resources call the exact same deterministic functions
through `simt mcp`.

Need live flags or a newly added command? Run `simt help <group>`, `simt help <command>`,
`simt help --all`, `simt help --json`, or `simt mcp --list`.

## Decision tree: which command to run when

| Situation | First command | If you need more |
| --- | --- | --- |
| New task, no context yet | `simt brief "<task>"` | `simt map --task "<task>" --level signatures` |
| About to edit a file or symbol | `simt why <path\|symbol>` | `simt impact <target> --max-hops 2` · `simt impact --changed` |
| Need exact tests to run | `simt tests <file>` | `simt gate --changed` (add `--precise` or `--conservative`) |
| Working from a plan | `simt plan next` | `simt plan batch --capacity N` · `simt plan graph` · `simt plan lint` |
| Authoring a plan or row | `simt plan new "<title>" --yes` | `simt plan add <doc> <id> "<title>" --yes` · `simt plan archive <doc> --yes` |
| Building an isolated slice | `simt slice start <id> --yes` | `simt slice brief\|status\|sync\|verify\|handoff\|resume\|finish` |
| Rule or ADR question | `simt rules why <ADR\|rule>` | `simt rules show <id>` · `simt decide "<title>" --yes` · `simt conf show` |
| Before committing | `simt check` | `simt evidence` · `simt review` · `simt explain <CODE>` |
| Opening a pull request | `simt pr-body` | `--base <ref>` to compare against another base ref |
| Failure or lesson lookup | `simt lessons list` | `simt lessons capture` · `simt lessons review <id> --yes` |
| Adoption, hooks & harnesses | `simt init --yes` | `simt doctor` · `simt agents install --yes` · `simt mcp install --yes` |
| Multi-repo workspace | `simt workspace compare` | `simt workspace share` · `simt workspace install --yes` |
| Live local inspection | `simt studio` | `simt status` · `simt tokens` · `simt local doctor` |
| Reversing a simt write | `simt undo --yes` | Preview without `--yes` first; reverts only untouched files |

## 1. Orient in one call instead of broad exploration

1. **Assemble the task brief first.** Run `simt brief "<task>"` (or MCP `brief`, or read
   the injected brief when `simt agent-hooks install --yes` wired prompt submission).
   Within `--budget 2048` bytes (`--budget 0` for unlimited, `--explain` to inspect why
   each item was kept or cut, `--only <section>` to isolate one section), the packet
   returns:
   - `TASK`: classified task kind (`bugfix`, `feature`, `refactor`, `docs`, `research`,
     `chore`, `writing`) and its evidence.
   - `COMMANDS`: exact `build`, `test`, `lint`, `format`, `typecheck`, and focused test
     templates for the repository.
   - `FILES`: ranked files under retrieval `v3` (default) combining BM25F (including
     invocations and string literals), entity anchors, bounded `commit_fts` history,
     repo-mined `concept_map`, HITS directional walks, and co-change/lexical coupling,
     emitting bound symbol-scope line spans (`path:L1-L2 sym`) for large files. Pass
     `--retrieval v4` for opt-in calibrated log-odds fusion with conformal/leximin
     packing, or `--retrieval v2` / `v1` to switch policies on the same SQLite cache with
     zero rebuild.
   - `SUBTASKS`, `--subtask <n>`, `--nash`, `--scopes`, `--seen`: multi-clause prompts
     decompose into numbered subtasks (`--subtask <n>` drills into one); `--nash` enables
     fair packing across subtasks/facets; `--seen <paths|ledger>` down-weights unchanged
     items already loaded earlier in the session.
   - `TESTS`, `DECISIONS`, `SKILLS`, `LESSONS`, `CAUTIONS`, and `FEDERATION`: mapped
     tests, governing ADRs, matched skills, promoted lessons, active worktree/hook
     cautions, and structural answers from any declared external code-graph server.
2. **Keep the cache fresh.** If a brief warns that the index is cold or behind `HEAD`,
   run `simt index`. It hashes tracked blobs via `git ls-files --stage` and re-extracts
   only changed files. Query the open cache directly with `simt index --open`,
   `simt index --search "<task>"`, or `simt index --rank "<task>"`.

## 2. Inspect blast radius, governance, and skills progressively

1. **Rank files or symbols at the right granularity.** Run
   `simt map --task "<task>" --level outline|names|signatures`. In `--json` mode, `basis`
   reports `no-task`, `matched`, or `unmatched` (graph-proximity/body context when no
   path or symbol matched task words). Add `--embed` only when `local.embed` is
   configured in `simt.json`.
2. **Trace blast radius before changing shared code.** Run
   `simt impact <file|symbol|file#symbol>...`, `simt impact --changed`, or
   `simt impact --task "<prompt>"`. Narrow output with `--only importers|tests|cochange|
   conceptual|governs|owners|consumers`, cap traversal with `--max-hops <n>`, and include
   declared knowledge dependencies with `--with-knowledge`.
3. **Inspect governance across any subject.** Run `simt why <subject>...` or
   `simt why --changed`. Subjects can be file paths, symbols, `ADR-NNN`, `rule:<id>`,
   `skill:<name>`, or finding codes. Run `simt why` bare to audit `UNRESOLVED-AFFECTS`.
4. **Resolve rules, ADRs, and typed configuration.** In `"mode": "kernel"`, fetch
   deferred rules on demand with `simt rules show <id>`, read decision chains with
   `simt rules why <source:ADR-NNN>` (or MCP `rules_why`), and inspect or edit typed
   `decisions.*` and `plans.*` settings with `simt conf show|set|unset|lint`.
5. **Load skills progressively (Tier 0 -> Tier 1 -> Tier 2):**
   - Tier 0: `simt skills index` (MCP `skills_index`) — one line per skill.
   - Tier 1: `simt brief "<task>" --only skills` or `simt skills brief --task "<task>"`
     (MCP `skills_brief`) — ranked compatible skills and byte sizes without bodies.
   - Tier 2: `simt skills show <name> --max-bytes 8192` (MCP `skills_show`) — full body
     for the chosen skill only.

## 3. Plan, parallelize, and execute slices in isolated worktrees

1. **Read and validate plans.** Run `simt plan status`, `simt plan list [--all|--archived]`,
   `simt plan lint [--strict]`, and `simt plan graph [--format text|mermaid|json]`.
2. **Pick single or parallel work:**
   - Single agent: `simt plan next [<id>] [--tier <t>] [--wave <w>] [--lane <l>] [--doc
     <name>] [--strategy order|critical-path|unblock|tier-first]` (MCP `plan_next`).
     Address ambiguous IDs across documents as `<doc>:<id>`.
   - Multiple agents: `simt plan batch [--capacity <n>]` (MCP `plan_batch`) selects
     conflict-free ready slices across disjoint lanes, excluding leased or overlapping
     paths.
   - Inspect one slice in full: `simt plan show <id>` (or MCP `simt://plan/slices/{id}`).
3. **Author plans through the tool.** Use `simt plan new "<title>" [--kind
   plan|review|research] --yes` and `simt plan add <doc> <id> "<title>" --yes` instead of
   hand-formatting markdown tables, and archive finished plans with
   `simt plan archive <doc> --yes`, which files them in an `archive/` folder beside the
   plan. A repository that already keeps finished plans in another folder of the plan
   directory names it once with `simt conf set plans.archiveDirectory <name> --yes`, and the
   tracker then counts that folder, not `archive/`, as closed (ADR-332). An undeclared
   document directory adopts an existing
   `docs/<kind>` or `doc/<kind>` directory, otherwise `.simt/docs/<kind>`; a repository
   that files elsewhere declares `plans.directories` in `simt.json`, and the declared
   paths win (ADR-304). Research scaffolds milestones by default: a milestone
   is a feature, benchmark, test, probe, or conditional further research, and each gets
   its own plan (`simt plan new "<milestone title>" --kind plan --yes`) recorded in the
   milestone's Plan column; the plan breaks the milestone into slices. `--slices` keeps a
   small research document as a direct slice tracker, and `--milestones` forces the
   milestone shape in any directory. A slice section carries the data the tool reads:
   **Accept.** criteria for the slice contract, **Files.** paths in backticks for leases
   and overlap exclusion, and **Verify.** commands in backticks — `simt slice verify`
   runs the commands a section names. Review documents scaffold Verdict and
   reviewed-baseline front matter, a Priority column, and Observed/Change findings.
4. **Run the full slice worktree lifecycle:**
   - **Start:** `simt slice start <id> --yes` (or prompt mode
     `simt slice start -- "<task>" --yes`) creates a branch, worktree, and `SLICE CONTRACT`
     brief (`simt slice brief <id> [--refresh]`). Work only inside that worktree.
   - **Manage in-flight work:** `simt slice status` (MCP `slice_status`) inspects active
     worktrees and leases; `simt slice sync <id> --yes` rebases or merges main cleanly;
     `simt slice block <id> --reason "<why>" --yes` records blockers;
     `simt slice handoff <id> --yes` and `simt slice resume <id> --yes` persist and
     revalidate secret-free continuation capsules; `simt slice gc --yes` prunes clean
     orphaned worktrees and expired leases.
   - **Verify & land:** run `simt slice verify <id>`, then run
     `simt slice finish <id> --yes` **from the main checkout** (never inside the worktree)
     to run gates, commit or land the branch, record the SHA, merge (or `--strategy branch`
     / `--review`), and remove the worktree and branch.
   - **Manual row updates:** use `simt plan done <id> <sha> --test "<cmd>" --yes` only
     when recording completion outside `slice finish` or setting `--state "to review"`.

## 4. Validate incrementally under dual gates and evidence

1. **Run diff-affected tests.** Use `simt tests <path>` to inspect covering tests (add
   `--cochange` for historical co-change pairs) and `simt gate --changed` to execute only
   tests reachable from the diff (`--precise` narrows via bound symbols; `--conservative`
   uses full file import closure).
2. **Respect dual checkpoints — and never install git hooks over someone else's.**
   `simt agent-hooks install --yes` enforces pre-tool policies (unapproved `git push`,
   history rewrites, file leases, generated-region edits) and matches post-tool failures
   against promoted lessons; inspect any payload judgment with
   `simt agent-hooks explain --harness <id>`. `simt hooks install --yes` installs the
   Git-time gates backed by the tree-SHA evidence ledger — but only where the repository
   has no git hooks of its own. Check `git config --get core.hooksPath`, a `.husky/`
   directory, and a `"prepare": "husky"` script first. If hooks are already routed
   elsewhere the command refuses by design; that refusal is a decision for the human, not
   an error to clear with `--yes`. Ask before overriding. If they keep their framework,
   simt still adopts and serves every read-only surface, but the git-time gate, the
   evidence ledger, the focused pre-push, and `simt hooks timing` stay inactive — see
   [getting started](../getting-started.md).
3. **Verify drift, evidence, and reviews before landing:**
   - `simt check` (MCP `check`) checks projection drift, manifest, and policy rules; fix
     projection drift with `simt sync --yes`.
   - `simt evidence` verifies that cited test runs match the current `git write-tree`
     digest, and `simt evidence check <msg-file>` validates commit-message evidence.
   - `simt review` drafts the ADR-008 staged-diff verdict (`BLOCK`,
     `APPROVE WITH RESIDUAL RISK`, or `APPROVE`).
   - `simt pr-body [--base <ref>]` (MCP `pr_body`) compiles PR evidence, decisions, and
     gate state.
   - Record new rulings with `simt decide "<title>" [--supersedes ADR-NNN[:<ruling>]]
     --yes`, capture/promote lessons with `simt lessons capture` / `simt lessons list` /
     `simt lessons review <id> --yes`, and commit locally (push only on explicit approval).

## 5. MCP surface and read-only JSON doors

- **MCP server (`simt mcp`):** configure per-harness project entries with
  `simt mcp status` and `simt mcp install --yes`. List live tools with `simt mcp --list`.
  Clients get read-only tools matching CLI facts, two workflow prompts (`simt-brief`,
  `simt-slice`), and read-only `simt://` resources (`simt://kernel`, `simt://plan/status`,
  `simt://plan/next`, `simt://plan/slices/{id}`, `simt://plan/slices/{doc}/{id}`,
  `simt://slice/{id}/brief`, `simt://rules/{id}`, `simt://decisions/{adr}`,
  `simt://decisions/{source}/{adr}`).
- **Knowledge doors (`--input <file>` or `--scope <id>`):** `simt knowledge build --yes`,
  `why`, `rank`, `impact`, `derivations`, `debt`, `sections`, `export`, and `import`.
- **Verification doors:** `simt verify plan`, `select`, `run --yes`, `status`,
  `contracts`, `documents`, and `procedures`.
- **Work, action, adapter, overlay & custody doors:** `simt work inspect|setup|schedule|
  handoff|resume|graduate|packet`, `simt action status|review`, `simt adapter check`,
  `simt lessons discover`, `simt index overlay`, and `simt evidence validate`.
- **Local inspection & benchmarking:** `simt studio` opens the loopback-only dashboard
  without mutating files; `simt bench` mines real Git history and measures retrieval or
  rule uplift.
