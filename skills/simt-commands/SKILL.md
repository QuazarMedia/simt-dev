---
name: simt-commands
description: "Complete command, MCP tool, prompt, and resource reference for simt-dev: read-only vs mutating permissions, workflow mapping, and live self-discovery for any agent."
---

<!-- Generated from the live command and MCP registries. Do not edit by hand. -->

## Operating rules & self-discovery

- **Dry-run by default:** Every mutating command prints its plan and writes nothing until you pass `--yes`. Add `--diff` to inspect unified diffs first, and `simt undo --yes` to reverse untouched writes.
- **CLI and MCP parity:** Every read-only CLI command accepts `--json` and `--max-bytes <n>`. Where the `simt` MCP server is configured, its read-only tools and `simt://` resources call the same deterministic functions — use whichever surface your harness exposes.
- **Live self-discovery:** Never guess flags or assume a feature is missing. Run `simt help <group>`, `simt help <command>`, `simt help --all`, `simt help --json`, or `simt mcp --list` for exact live usage and allowed values. Run `simt explain <CODE>` for any check finding.

### Mutating commands (require `--yes` to write)

`agent-hooks install`, `agents install`, `bench export|mine|probes|run`, `conf set|unset`, `decide new`, `doctor`, `finetune env|evaluate|export|import|train`, `hooks install|run`, `ignore`, `init`, `knowledge build`, `lease`, `lessons review`, `mcp install`, `pack migrate|new|publish`, `plan add|archive|done|new`, `plugin`, `rules decisions`, `skills compile|install`, `slice abandon|block|finish|gc|handoff|resume|start|sync`, `sync`, `undo`, `verify run`, `work setup`, `workspace install|share|upgrade`

Every other command below is read-only and safe to run without `--yes`.

## Capabilities by workflow phase

Commands marked `--yes` preview without it and write only with `--yes`. Paired read-only MCP tools appear in brackets.

### Orient & Task Briefs

- `simt brief` [mcp: `brief`]: the packet for a task: rules, skills and the files it names, within a budget
- `simt work packet` [mcp: `work_packet`]: the proof-bearing task packet, inside its byte budget or explicitly incomplete

### Code Graph, Retrieval & Impact

- `simt index`: rebuild the index, or ask the open cache for rows and ranks
- `simt index overlay` [mcp: `index_overlay`]: a working-tree or staged node labelled by its provenance, never both
- `simt map`: the files a task is most likely to touch, within a byte budget
- `simt impact` [mcp: `impact`]: trace the import closure, tests and related evidence for a change
- `simt tests`: the stored test edges that exercise a file; --run asks the gate instead
- `simt gate`: the tests a change reaches over the import closure, and only those

### Governance, Rules & Decisions

- `simt why`: what governs paths, symbols, rules, decisions, skills or finding codes
- `simt explain`: what one check finding code means, and how to fix it
- `simt conf lint`: validate decision and plan configuration and source containment
- `simt conf set --yes`: set one typed decision or plan setting, previewed before it writes
- `simt conf show`: show typed decision and plan settings, origins and resolved sources
- `simt conf unset --yes`: remove one typed decision or plan setting, previewed before it writes
- `simt decide lint`: check every decision record for the structure a supersession needs
- `simt decide new --yes`: scaffold a numbered decision record with its frontmatter, and keep the decision index current
- `simt rules decisions --yes`: every known decision, and which layer each came from
- `simt rules list` [mcp: `rules_list`]: the rule catalogue, marked with what applies to this repository
- `simt rules show`: one rule body
- `simt rules why` [mcp: `rules_why`]: the decision that settled a rule, and whether it is still in force

### Plans, Slices & Work Coordination

- `simt status`: the repository snapshot, or one line of the last check
- `simt lease --yes`: claim files for one session, or list the claims
- `simt pr-body` [mcp: `pr_body`]: the pull request body: evidence, decisions, gate state and residual risk
- `simt undo --yes`: restore the last journaled set of writes, if untouched
- `simt plan add --yes`: append a validated slice row and section to a tracked document
- `simt plan archive --yes`: close a finished plan or review: move it to its archive and rewrite the links to it
- `simt plan batch` [mcp: `plan_batch`]: select up to N conflict-free ready slices for parallel work
- `simt plan done --yes` [mcp: `plan_done`]: mark one tracker row complete, with its SHA and its evidence
- `simt plan graph`: render the dependency DAG, critical path, waves and cycles
- `simt plan labels`: the header each tracker column matched, and the labels this repository configured
- `simt plan lint` [mcp: `plan_lint`]: check trackers for malformed rows, cycles, unknown deps and drift
- `simt plan list`: list available plans, research and reviews, with archives counted unless requested
- `simt plan new --yes`: scaffold a new plan, review or research document; research defaults to milestones
- `simt plan next` [mcp: `plan_next`]: one ready slice's section, or the one named, inside a tier, a wave or a lane
- `simt plan show`: inspect one slice with its dependencies, metrics, worktree and lease
- `simt plan status` [mcp: `plan_status`]: count the tracker rows, the share of the plan done, and its tiers, waves and lanes
- `simt slice abandon --yes`: remove a slice worktree, delete its branch, and return the row
- `simt slice block --yes`: mark a slice blocked with a reason and optionally release its lease
- `simt slice brief`: read or rebuild a section-aware slice brief bounded by briefBudget
- `simt slice finish --yes`: run the gates, commit or land the slice, record it, merge it and remove its worktree
- `simt slice gc --yes`: preview and prune orphaned worktrees, stale admin entries, dangling briefs, and expired leases
- `simt slice handoff --yes`: build or write a secret-free simt.capsule/1 handoff capsule for a slice
- `simt slice resume --yes`: revalidate a slice capsule or worktree state and optionally renew its lease
- `simt slice start --yes`: give a slice its worktree, branch and brief; -- starts one from a prompt, no row
- `simt slice status` [mcp: `slice_status`]: inspect active slices, worktrees, leases, briefs, and lifecycle anomalies
- `simt slice sync --yes`: rebase or merge main into a slice worktree, aborting cleanly on conflict
- `simt slice verify`: check slice acceptance items against command specs, diffs, and ledger evidence
- `simt work graduate`: whether repeated traces can be proposed as a procedure, and what still blocks it
- `simt work handoff`: build a resume capsule from ids and provenance, never from a transcript
- `simt work inspect` [mcp: `work_inspect`]: what this repository's work consists of, and which validations are actually available
- `simt work resume`: revalidate permission, target, dependencies, authorization and lease before reuse
- `simt work schedule`: which ready tasks can run together under capacity and resource constraints
- `simt work setup --yes`: declare one work scope in the manifest, previewed before it writes

### Dual Gates & Evidence

- `simt evidence`: the runs recorded against the tree on disk
- `simt evidence check`: a commit message claiming a run this tree does not have
- `simt evidence validate` [mcp: `evidence_validate`]: validate ledger evidence and the chain of custody behind it
- `simt agent-hooks explain`: what one harness payload is in the policy table terms, and how the boundary would judge it
- `simt agent-hooks install --yes`: write this repository's policies into each harness hooks file
- `simt agent-hooks status`: what each harness will run, and what is not trusted yet
- `simt hooks install --yes`: install the shared dispatcher; --agent writes each harness hooks file
- `simt hooks run --yes`: run one event's gates now: a git event as git would, or a slice or plan lifecycle event
- `simt hooks status`: what each git event routes to; --agent reports each harness instead
- `simt hooks timing` [mcp: `gate_timing`]: summarise gate timings, skip hits, parallel speedup, and optimization tips
- `simt watch start`: watch repository edits and pre-warm index, checks, and focused gates
- `simt watch status` [mcp: `watch_status`]: report background watcher state, PID, and cached diagnostics
- `simt watch stop`: stop a running background watcher daemon

### Adoption, Projection & Drift

- `simt init --yes`: adopt this repository: manifest, region, agents, agent-hooks; git hooks install separately
- `simt doctor --yes` [mcp: `doctor`]: report what is wrong with this installation
- `simt check` [mcp: `check`]: report stale or missing generated regions and every check finding
- `simt sync --yes`: re-render the generated regions from the rule content, and the decision index from the records
- `simt ignore --yes`: render the one ignore list into every harness ignore file
- `simt workspace upgrade --yes`: replace this installation with the pinned release

### Skills & Progressive Disclosure

- `simt graph lint`: check the skill registry against the skills on disk
- `simt skills brief` [mcp: `skills_brief`]: the packet's SKILLS section: names, sizes and why, without bodies
- `simt skills compile --yes`: compile a skill to the Agent Skills standard
- `simt skills eval`: score the skill registry against transcripts
- `simt skills find` [mcp: `skills_find`]: skills that match a query
- `simt skills index` [mcp: `skills_index`]: rebuild the skill index
- `simt skills install --yes`: install skills into the workspace
- `simt skills show` [mcp: `skills_show`]: one skill packet
- `simt skills why` [mcp: `skills_why`]: which skill covers a task

### Memory & Lessons

- `simt lessons capture`: scan the ledger and history for new lesson candidates
- `simt lessons discover` [mcp: `lessons_discover`]: deduplicate discovery candidates and report their authority
- `simt lessons list`: deterministic lesson candidates and the promoted lessons
- `simt lessons review --yes`: promote one lesson candidate into docs/lessons

### Knowledge, Verification & Action Doors

- `simt action review` [mcp: `action_review`]: a reviewable bundle of contract, delta, target, authorization and postconditions
- `simt action status` [mcp: `action_status`]: where an operation stands from its journal, and what the state permits next
- `simt adapter check` [mcp: `adapter_check`]: validate adapter descriptors as data, and separate observe-only from execute
- `simt knowledge build --yes`: build the scoped corpus of declared sections under the ignored local area
- `simt knowledge debt`: rank stale and unsupported knowledge by consequence per effort
- `simt knowledge derivations`: which outputs a source, template or skill change puts in question
- `simt knowledge export` [mcp: `knowledge_export`]: a bounded, permission-filtered packet another repository can read offline
- `simt knowledge impact`: what a change reaches over typed edges, and where the graph is unknown
- `simt knowledge import` [mcp: `knowledge_import`]: validate an exported packet as data, and never execute it
- `simt knowledge rank`: rank evidence units by authority and quality, and report what was excluded
- `simt knowledge sections`: the retrieval units a long document yields, with anchors and byte ranges
- `simt knowledge why` [mcp: `knowledge_why`]: what a claim derives from, what depends on it, what applied at a date, and where it conflicts
- `simt verify contracts` [mcp: `verify_contracts`]: evaluate obligations against observations, with the result states kept apart
- `simt verify documents` [mcp: `verify_documents`]: check a generated document against its template, sections and source scope
- `simt verify plan` [mcp: `verify_plan`]: the next observation worth making, and the point at which there is not one
- `simt verify procedures` [mcp: `verify_procedures`]: check procedures for missing imports, calls and impossible prerequisites
- `simt verify run --yes`: run selected local validators and record scoped evidence
- `simt verify select` [mcp: `verify_select`]: the narrowest checks that prove a change, and whether a Git hook may run them
- `simt verify status` [mcp: `verify_status`]: closure over recorded obligations, and what is unresolved

### Harnesses, Agents, MCP & Workspaces

- `simt tokens`: count tokens per instruction file and per skill
- `simt plugin --yes`: generate a harness package from the same tables the hooks use
- `simt completions`: print a bash, zsh or fish completion script generated from this spec
- `simt workspace compare` [mcp: `compare`]: the adoption and drift matrix across every sibling repository
- `simt workspace share --yes`: what repeated rules in a workspace cost to carry, and where they would go
- `simt workspace install --yes`: carry those rules once per reader, at user level
- `simt agents install --yes`: write the Simt-Agent into each harness agents file
- `simt agents status`: what each harness carries, and what is not installed yet
- `simt harness detect`: which harness is installed, and what it carries
- `simt harness loaders`: the instruction files each harness loads, and what they cost
- `simt mcp`: serve the read-only MCP surface over stdio
- `simt mcp install --yes`: write the registry servers into the selected harnesses project configs
- `simt mcp status`: which servers the selected harnesses have configured, entry-level
- mcp `federation_query` _(MCP only)_: Ask a declared code-graph server one structural question; the answer names the server. Starts only servers simt.json names; none declared is an error.
- mcp `gate_diagnostics` _(MCP only)_: Read-only cached per-file diagnostics and gate outcomes from the background watcher (.simt/local/diagnostics.json).

### Studio, Reviews, Benchmarks & Packs

- `simt studio`: serve the local dashboard over a loopback socket, guarded by a one-time token
- `simt review`: review the staged diff against repository rules
- `simt distill`: turn a repository into a skill or rule proposal
- `simt local doctor`: the local model endpoints, and whether they answer
- `simt finetune export --yes`: mine commit history into a leak-free temporal-holdout fine-tune dataset of the text the index embeds
- `simt finetune env --yes`: provision a repo-local Python trainer environment from the pins @simt-dev/embed ships
- `simt finetune train --yes`: drive the external trainer over the fine-tune dataset and validate the bundle it produced
- `simt finetune import --yes`: validate a trained bundle and declare it in the repository model store
- `simt finetune evaluate --yes`: measure the fine-tuned model against the baseline and report the paired recall delta
- `simt bench ablate`: measure rule ablations or replay retrieval observations
- `simt bench calibrate`: false-accept rate against expert labels, and the autonomy it does or does not justify
- `simt bench compat`: compare two baselines, or audit the predecessor document
- `simt bench corpus`: the stratified canary corpus, with gold, noop and wrong graded apart
- `simt bench critic`: score the review critic against the labelled bench set
- `simt bench export --yes`: write the sealed bench corpus as one signed document
- `simt bench import`: verify a sealed corpus and load it into the vault
- `simt bench mine --yes`: mine tasks out of a repository history
- `simt bench probes --yes`: run the deterministic probes against a workspace
- `simt bench replay`: counterfactual replay: did an irrelevant change move the outcome?
- `simt bench report`: summarise the runs recorded in the vault
- `simt bench run --yes`: run agents against the mined tasks
- `simt bench world`: run the seeded world model and ask the oracle what the effects should be
- `simt pack lint` [experimental]: lint a rule pack in the working directory
- `simt pack migrate --yes` [experimental]: move a pinned pack onto local profiles byte for byte, keeping the pin auditable
- `simt pack new --yes` [experimental]: scaffold a rule pack
- `simt pack publish --yes` [writes registry; experimental]: publish a rule pack

## MCP prompts & `simt://` resources

Prompts (read-only templates):
- `simt-brief` (`task` (required)): Start a task from the pre-assembled brief packet, and work from what it selected and why.
- `simt-slice` (`id` (optional)): Implement the next ready slice of the working plan, or the named one.

Resources and RFC 6570 templates (read-only markdown):
- `simt://kernel`: The rules this repository packs in kernel mode, with the deferrals named by their fetch command
- `simt://plan/status`: Active and archived plan tracker counts and progress summary
- `simt://plan/next`: The next queued slice whose dependencies are complete
- `simt://rules/{id}`: One rule as this tool projects it: its frontmatter, its body and its decision citations.
- `simt://decisions/{adr}`: One package decision record, including the rulings and the reasons they were given.
- `simt://decisions/{source}/{adr}`: One package or repository decision record, addressed by source and ADR ID.
- `simt://plan/slices/{id}`: One tracked slice design section by slice ID.
- `simt://plan/slices/{doc}/{id}`: One tracked slice design section disambiguated by document name or prefix.
- `simt://slice/{id}/brief`: Cached or read-only assembled SLICE CONTRACT brief for a slice.

## Trackers, slices & exit codes

- **Canonical slice identity:** Address a slice across documents as `<doc>:<id>` or pass `--doc <name>`. Filter queues with `--tier <name>`, `--wave <name>`, `--lane <name>`, and `--strategy order|critical-path|unblock|tier-first`. A filter matching nothing says so instead of falling back.
- **Parallel lanes & lifecycle:** Lanes own disjoint file sets; use `simt plan batch [--capacity <n>]` to select conflict-free parallel slices. `To review`, `Blocked` and `Postponed` slices are excluded from ready work, and nothing waits on a `Postponed` one; run `simt slice finish <id> --yes` from the main checkout (never inside the worktree).
- **Doors (`--input <file>` or `--scope <id>`):** `knowledge`, `verify`, `work`, `action`, `adapter`, `lessons discover`, `index overlay`, and `evidence validate` accept JSON (`-` for stdin) or declared scopes and return deterministic facts.
- **Exit codes:** `0` OK (success (or preview printed without writing)); `1` FAIL (gate, drift, or policy failure); `2` USAGE (unknown command, missing argument, or invalid flag); `3` CONFIG (missing or invalid repository manifest / configuration); `4` REGISTRY (invalid skill registry or manifest check failure); `5` UNSUPPORTED (unsupported on this repository, platform, or mode).
