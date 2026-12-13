# MCP surface

Rendered from the command spec and MCP registries by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

`simt mcp` serves JSON-RPC over stdio. The surface is read-only: a tool answers from the same
functions the commands call, and a flag absent from a tool's allowlist is not reachable
through it. `simt mcp --list` prints the surface without reading stdin.

## Tools

| Tool | Answers |
| --- | --- |
| `action_review` | A review bundle before execution: contract, semantic delta, target incarnation, authorization and postconditions, with the checks still missing. |
| `action_status` | Where an operation stands from its journal: the state, whether it is resumable, whether an effect may be in flight, the recovery the state permits, the recorded authorization, and the guarantee the adapter can promise. |
| `adapter_check` | Validate adapter descriptors as data: interfaces, capability and side effects, with observe-only kept apart from execute. Nothing is loaded or run. |
| `brief` | The packet for a task prompt in prompt-sized bytes: kind, commands, files, tests, decisions, skills. With no task it describes the repository. |
| `check` | The whole gate, as the check command: every finding with its remedy. Read-only; it records nothing. With changed the run is scoped to changed files and says scoped: true; a scoped ok is not the gate's verdict. |
| `compare` | The workspace matrix: adoption, region, SHA, hooks and gates per repo, plus problems. Pages with limit/cursor; honors progressToken and cancellation. |
| `doctor` | Classify a repository: stack tags, the facts with the file that proved each, manifest presence, and its findings; severity error is what `check` fails on. Call this first when the repo is unknown. Read-only: `--fix` stays on the command. |
| `evidence_validate` | Validate a ledger evidence record against a tree, target and obligations, and report the chain of custody behind it. |
| `federation_query` | Ask a declared code-graph server one structural question; the answer names the server. Starts only servers simt.json names; none declared is an error. |
| `gate_diagnostics` | Read-only cached per-file diagnostics and gate outcomes from the background watcher (.simt/local/diagnostics.json). |
| `gate_timing` | Read-only gate timing analytics from the ledger: p50/p95/max latencies, skip hit rate, parallel speedup estimate, and filter/watch tips. |
| `impact` | Trace impact for file or symbol targets, Git diff hunks, or named entities in a task. Reports callers, tests, governance and consumers. |
| `index_overlay` | A working-tree or staged index node labelled by the provenance its revision proves, with the artifact obligations it carries. |
| `knowledge_export` | A bounded, permission-filtered packet another repository can read offline; restricted facts are dropped before the page is cut. |
| `knowledge_import` | Validate an exported packet as data: schema, version, expiry and revision digests. It executes nothing and treats every fact as text. |
| `knowledge_why` | Why a claim is held: what it derives from, what depends on it, the conflicts that mention it, and its validity window. Reads declared claims only, so a clean scan certifies nothing. |
| `lessons_discover` | Deduplicate discovery candidates by proposition and scope, and report the authority each one has actually earned. |
| `plan_batch` | Select up to N conflict-free ready slices for parallel work, deferring busy lanes and file overlaps. |
| `plan_done` | Preview the one-row rewrite for a slice. The write stays on the plan done command, behind --yes. |
| `plan_lint` | Static tracker lint: malformed rows, duplicate IDs, dependency cycles, unknown deps, and worktree drift. |
| `plan_next` | Next ready slice in tier, wave or lane order, plus blocked, cycle and awaiting-review diagnostics. Pass id for one named slice. |
| `plan_status` | Plan tracker progress across active and archived documents, with per-tier, per-wave and per-lane counts. |
| `pr_body` | The pull request body: ledger evidence for this tree, the decisions the diff touches, gate state, and the ADR-008 verdict with what was not reviewed. |
| `rules_list` | The rule catalogue, and which rules a repository actually receives. Pass root for the selection, not just the catalogue. |
| `rules_why` | Why a rule exists: a rule id for the decisions that settled it, or an ADR id for the rules that repeat it. An uncited rule is a finding, reported so. |
| `skills_brief` | The skills view of `brief`: the same packet with only its SKILLS section. Skill names and sizes; read a body with skills_show. |
| `skills_find` | Raw search across capability, keyword and summary. Use when the brief names nothing and you suspect a skill exists. |
| `skills_index` | Full skill catalogue: every skill with summary, size, stack tags and deferred flag. The fallback when brief returns nothing useful. |
| `skills_show` | One skill body and the metadata needed to judge it: source path, the location it was read from, and its cited decisions. |
| `skills_why` | The signal chain for one skill in one repository: its score, the reasons, whether the stack gate admits it, and what would select it. |
| `slice_status` | Active tracked and prompt slices, worktrees (ahead/behind/dirty), lease TTLs, brief age, and lifecycle anomalies. |
| `verify_contracts` | Evaluate obligations against observations, keeping pass, fail, unknown, unavailable, not-run and waived apart from a review verdict. |
| `verify_documents` | Check a generated document against its pinned template, required sections, source scope and declared representation. |
| `verify_plan` | The next observation worth making: which declared capability discharges the most unmet obligation inside the stated constraints, and why it stops when nothing admissible remains. Suggests only; executes nothing. |
| `verify_procedures` | Check procedures for missing imports, calls to undeclared procedures, and flag prerequisites no environment can satisfy. |
| `verify_select` | The narrowest checks that prove a change: mandatory first, then cover by cost, with independence kept and unverified said out loud. |
| `verify_status` | Closure over recorded obligations: the verdict, what is unresolved and why. An unreachable verifier is never a pass, and a remote-scope closure needs its reviewed contract. |
| `watch_status` | Read-only background watcher state, PID, Unix socket availability, and cached failing-gate summary. |
| `work_inspect` | What a repository work consists of: artifact kinds, activities, execution loci, and five validation capabilities that keep declared, available and authorized apart. Derived from paths and the manifest; nothing is executed. |
| `work_packet` | The proof-bearing task packet: mandatory units kept, citations required, and an over-budget packet reported as incomplete rather than trimmed. |

## Prompts

A prompt is a read-only template the client renders into an agent workflow.

| Prompt | Arguments | Description |
| --- | --- | --- |
| `simt-brief` | `task` (required) | Start a task from the pre-assembled brief packet, and work from what it selected and why. |
| `simt-slice` | `id` (optional) | Implement the next ready slice of the working plan, or the named one. |

## Resources and templates

A resource is a read-only markdown document the client can attach directly.

| URI / template | Kind | Description |
| --- | --- | --- |
| `simt://kernel` | fixed | The rules this repository packs in kernel mode, with the deferrals named by their fetch command |
| `simt://plan/status` | fixed | Active and archived plan tracker counts and progress summary |
| `simt://plan/next` | fixed | The next queued slice whose dependencies are complete |
| `simt://rules/{id}` | template | One rule as this tool projects it: its frontmatter, its body and its decision citations. |
| `simt://decisions/{adr}` | template | One package decision record, including the rulings and the reasons they were given. |
| `simt://decisions/{source}/{adr}` | template | One package or repository decision record, addressed by source and ADR ID. |
| `simt://plan/slices/{id}` | template | One tracked slice design section by slice ID. |
| `simt://plan/slices/{doc}/{id}` | template | One tracked slice design section disambiguated by document name or prefix. |
| `simt://slice/{id}/brief` | template | Cached or read-only assembled SLICE CONTRACT brief for a slice. |

The tool list is declared on the command spec (`mcp: { name, flags }` on a row), so a tool and
its command cannot disagree about which flags exist. `test/mcp*.test.mjs` holds the list
against the spec, and `test/docs.test.mjs` holds this page against tools, prompts, and resources.
