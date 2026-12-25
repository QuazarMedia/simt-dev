# Supported surface and deprecations

Rendered from `src/surface.mjs` by `node scripts/docs-commands.mjs --yes`; do not edit by hand.
Every dispatchable path resolves to exactly one disposition, and the test that holds this
page to the module fails when a new group, export or tool is left unclassified.

The vocabulary is exactly `stable`, `optional`, `prototype`, `experimental`: a stability
promise, a shipping decision, a prototype without one, and a frozen experimental surface.

## Dispositions

| Surface | Stability | Owner | Consumer | What the word means here | Qualification SHA |
| --- | --- | --- | --- | --- | --- |
| `adoption` | stable | adoption | a repository adopting the tool, and the agent working in it | the path this review is about: init, projection, gates, hooks, evidence, index, brief | — |
| `workspace-sharing` | stable | workspace | a maintainer carrying rules once for a workspace of repositories | the user-level half of the workspace surface (ADR-084); an alias spelling stays supported | — |
| `bench` | optional | bench | maintainers measuring brief quality against their own corpus | shipped because its fixtures are the measurement; not needed to adopt or run the gates | — |
| `finetune` | experimental | embed | a maintainer fine-tuning the builtin embedding on repository history | export prepares and proves the split; train drives an external trainer and validates the bundle it declares (ADR-012, ADR-296); import lands the bundle in the repository’s own store and declares it, and evaluate reports the holdout delta as a finding, never a switch (ADR-298); no GPU time before the leakage report clears | — |
| `pack` | experimental | packs | rule-pack authors, once a repository vendors one | frozen until a real repository adopts a pack (ADR-130); local profiles are the supported route, and `pack migrate` moves a pinned pack onto them | — |
| `distill` | optional | distill | a maintainer turning a repository into a skill or rule proposal | one command, proposal output only; it writes no rule into a projected region | — |
| `plugin` | optional | distribution | a harness vendor packaging the same tables this repository ships | generates a harness package; the shipped artefacts are qualified by the packaging tests | — |
| `studio` | optional | studio | a maintainer watching and steering the doors of the tool in a browser | one loopback socket, opened only by explicit invocation and read-only except the guarded writer path (ADR-212, ADR-227); nothing leaves the machine (ADR-075) | f6760f1 |
| `watch` | optional | watch | a developer or agent pre-warming index, checks, and focused gates on edit | opt-in background file watcher and local state pre-warmer (ADR-283) | — |
| `local-models` | optional | local | an operator pointing at a loopback model endpoint | off unless configured; bounded by ADR-075 and ADR-204 | — |
| `work` | prototype | work | a design partner sequencing work from documents | document-driven doors; `work inspect` and `work setup` are the usable half and ship in the core path | — |
| `action` | prototype | action | an execution runner reading a journal | read and review only; no command here starts an operation | — |
| `verify` | prototype | verification | a maintainer validating contracts, documents or procedures | the read doors (`verify plan`, `verify select`, `verify status`) are used by the core path; the validators are prototypes | — |
| `knowledge` | prototype | knowledge | a repository exchanging a scoped corpus with another | declared-scope reads are stable in behaviour; the exchange format is a prototype | — |
| `federation` | optional | federation | an MCP client asking a declared sibling repository | transport-only, user-allowlisted, and the only tool that may start a process (ADR-205) | — |
| `aliases` | stable | compatibility | a script written against an earlier name | every merged spelling resolves to its path and stays until the next major; an alias adds no capability | — |

## The surfaces this review named

| Surface | Settled by |
| --- | --- |
| bench | `bench` |
| pack | `pack` |
| distill | `distill` |
| work | `work` |
| action | `action` |
| verify | `verify` |
| federation | `federation` |
| workspace sharing | `workspace-sharing` |
| studio | `studio` |
| compatibility aliases | `aliases` |

## Command inventory

144 dispatchable paths, one row each in `src/commands/spec.mjs`. The generated
command pages carry the flags; this table carries the promise.

| Command | Stability | Owner | Writes | MCP tool | Aliases |
| --- | --- | --- | --- | --- | --- |
| `simt action review` | prototype | action | none | `action_review` | — |
| `simt action status` | prototype | action | none | `action_status` | — |
| `simt adapter check` | prototype | action | none | `adapter_check` | — |
| `simt agent-hook` | stable | adoption | none | — | `harness hook` |
| `simt agent-hooks explain` | stable | adoption | none | — | — |
| `simt agent-hooks install` | stable | adoption | repo | — | `harness install` |
| `simt agent-hooks status` | stable | adoption | none | — | — |
| `simt agents install` | stable | adoption | repo | — | — |
| `simt agents status` | stable | adoption | none | — | — |
| `simt bench ablate` | optional | bench | none | — | — |
| `simt bench calibrate` | optional | bench | none | — | — |
| `simt bench compat` | optional | bench | none | — | — |
| `simt bench corpus` | optional | bench | none | — | — |
| `simt bench critic` | optional | bench | none | — | — |
| `simt bench export` | optional | bench | repo | — | — |
| `simt bench import` | optional | bench | none | — | — |
| `simt bench mine` | optional | bench | repo | — | — |
| `simt bench probes` | optional | bench | repo | — | — |
| `simt bench replay` | optional | bench | none | — | — |
| `simt bench report` | optional | bench | none | — | — |
| `simt bench run` | optional | bench | repo | — | — |
| `simt bench world` | optional | bench | none | — | — |
| `simt brief` | stable | adoption | none | `brief` | — |
| `simt check` | stable | adoption | none | `check` | — |
| `simt completions` | stable | adoption | none | — | — |
| `simt conf lint` | stable | adoption | none | — | — |
| `simt conf set` | stable | adoption | repo | — | — |
| `simt conf show` | stable | adoption | none | — | — |
| `simt conf unset` | stable | adoption | repo | — | — |
| `simt decide lint` | stable | adoption | none | — | — |
| `simt decide new` | stable | adoption | repo | — | — |
| `simt distill` | optional | distill | none | — | — |
| `simt doctor` | stable | adoption | repo | `doctor` | — |
| `simt evidence` | stable | adoption | none | — | `evidence show` |
| `simt evidence check` | stable | adoption | none | — | — |
| `simt evidence validate` | stable | adoption | none | `evidence_validate` | — |
| `simt explain` | stable | adoption | none | — | — |
| `simt finetune env` | experimental | embed | repo | — | — |
| `simt finetune evaluate` | experimental | embed | repo | — | — |
| `simt finetune export` | experimental | embed | repo | — | — |
| `simt finetune import` | experimental | embed | repo | — | — |
| `simt finetune train` | experimental | embed | repo | — | — |
| `simt gate` | stable | adoption | none | — | — |
| `simt graph lint` | stable | adoption | none | — | `skills lint` |
| `simt harness detect` | stable | adoption | none | — | — |
| `simt harness loaders` | stable | adoption | none | — | — |
| `simt hooks install` | stable | adoption | repo | — | — |
| `simt hooks run` | stable | adoption | repo | — | — |
| `simt hooks status` | stable | adoption | none | — | — |
| `simt hooks timing` | stable | adoption | none | `gate_timing` | `hooks bench` |
| `simt ignore` | stable | adoption | repo | — | — |
| `simt impact` | stable | adoption | none | `impact` | — |
| `simt index` | stable | adoption | none | — | — |
| `simt index overlay` | stable | adoption | none | `index_overlay` | — |
| `simt init` | stable | adoption | repo | — | — |
| `simt knowledge build` | prototype | knowledge | repo | — | — |
| `simt knowledge debt` | prototype | knowledge | none | — | — |
| `simt knowledge derivations` | prototype | knowledge | none | — | — |
| `simt knowledge export` | prototype | knowledge | none | `knowledge_export` | — |
| `simt knowledge impact` | prototype | knowledge | none | — | — |
| `simt knowledge import` | prototype | knowledge | none | `knowledge_import` | — |
| `simt knowledge rank` | prototype | knowledge | none | — | — |
| `simt knowledge sections` | prototype | knowledge | none | — | — |
| `simt knowledge why` | prototype | knowledge | none | `knowledge_why` | — |
| `simt lease` | stable | adoption | repo | — | — |
| `simt lessons capture` | stable | adoption | none | — | — |
| `simt lessons discover` | stable | adoption | none | `lessons_discover` | — |
| `simt lessons list` | stable | adoption | none | — | — |
| `simt lessons review` | stable | adoption | repo | — | — |
| `simt local doctor` | optional | local | none | — | — |
| `simt map` | stable | adoption | none | — | — |
| `simt mcp` | stable | adoption | none | — | — |
| `simt mcp install` | stable | adoption | repo | — | — |
| `simt mcp status` | stable | adoption | none | — | — |
| `simt pack lint` | experimental | packs | none | — | — |
| `simt pack migrate` | experimental | packs | repo | — | — |
| `simt pack new` | experimental | packs | repo | — | — |
| `simt pack publish` | experimental | packs | registry | — | — |
| `simt plan add` | stable | adoption | repo | — | — |
| `simt plan archive` | stable | adoption | repo | — | — |
| `simt plan batch` | stable | adoption | none | `plan_batch` | — |
| `simt plan done` | stable | adoption | repo | `plan_done` | — |
| `simt plan graph` | stable | adoption | none | — | — |
| `simt plan labels` | stable | adoption | none | — | — |
| `simt plan lint` | stable | adoption | none | `plan_lint` | — |
| `simt plan list` | stable | adoption | none | — | — |
| `simt plan new` | stable | adoption | repo | — | — |
| `simt plan next` | stable | adoption | none | `plan_next` | — |
| `simt plan show` | stable | adoption | none | — | — |
| `simt plan status` | stable | adoption | none | `plan_status` | — |
| `simt plugin` | optional | distribution | repo | — | `harness plugin` |
| `simt pr-body` | stable | adoption | none | `pr_body` | — |
| `simt review` | stable | adoption | none | — | — |
| `simt rules decisions` | stable | adoption | repo | — | — |
| `simt rules list` | stable | adoption | none | `rules_list` | — |
| `simt rules show` | stable | adoption | none | — | — |
| `simt rules why` | stable | adoption | none | `rules_why` | — |
| `simt skills brief` | stable | adoption | none | `skills_brief` | `skills select` |
| `simt skills compile` | stable | adoption | repo | — | — |
| `simt skills eval` | stable | adoption | none | — | — |
| `simt skills find` | stable | adoption | none | `skills_find` | — |
| `simt skills index` | stable | adoption | none | `skills_index` | `skills list` |
| `simt skills install` | stable | adoption | repo | — | — |
| `simt skills show` | stable | adoption | none | `skills_show` | — |
| `simt skills why` | stable | adoption | none | `skills_why` | — |
| `simt slice abandon` | stable | adoption | repo | — | `plan abandon` |
| `simt slice block` | stable | adoption | repo | — | — |
| `simt slice brief` | stable | adoption | none | — | — |
| `simt slice finish` | stable | adoption | repo | — | `plan finish` |
| `simt slice gc` | stable | adoption | repo | — | — |
| `simt slice handoff` | stable | adoption | repo | — | — |
| `simt slice resume` | stable | adoption | repo | — | — |
| `simt slice start` | stable | adoption | repo | — | `plan start` |
| `simt slice status` | stable | adoption | none | `slice_status` | — |
| `simt slice sync` | stable | adoption | repo | — | — |
| `simt slice verify` | stable | adoption | none | — | — |
| `simt status` | stable | adoption | none | — | — |
| `simt studio` | optional | studio | none | — | — |
| `simt sync` | stable | adoption | repo | — | — |
| `simt tests` | stable | adoption | none | — | — |
| `simt tokens` | stable | adoption | none | — | `harness cost` |
| `simt undo` | stable | adoption | repo | — | — |
| `simt verify contracts` | prototype | verification | none | `verify_contracts` | — |
| `simt verify documents` | prototype | verification | none | `verify_documents` | — |
| `simt verify plan` | prototype | verification | none | `verify_plan` | — |
| `simt verify procedures` | prototype | verification | none | `verify_procedures` | — |
| `simt verify run` | prototype | verification | repo | — | — |
| `simt verify select` | prototype | verification | none | `verify_select` | — |
| `simt verify status` | prototype | verification | none | `verify_status` | — |
| `simt watch start` | optional | watch | none | — | — |
| `simt watch status` | optional | watch | none | `watch_status` | — |
| `simt watch stop` | optional | watch | none | — | — |
| `simt why` | stable | adoption | none | — | — |
| `simt work graduate` | prototype | work | none | — | — |
| `simt work handoff` | prototype | work | none | — | — |
| `simt work inspect` | prototype | work | none | `work_inspect` | — |
| `simt work packet` | prototype | work | none | `work_packet` | — |
| `simt work resume` | prototype | work | none | — | — |
| `simt work schedule` | prototype | work | none | — | — |
| `simt work setup` | prototype | work | repo | — | — |
| `simt workspace compare` | stable | adoption | none | `compare` | `compare` |
| `simt workspace install` | stable | workspace | repo | — | `shared install` |
| `simt workspace share` | stable | workspace | repo | — | `shared plan` |
| `simt workspace upgrade` | stable | adoption | repo | — | `upgrade` |

## Compatibility aliases

An alias is a second spelling of a dispatch key: it resolves before the registry is
consulted, it never appears in help, and it adds no capability. One is kept until the
next major, and removing one is a deprecation with a window like any other name.

| Alias | Path |
| --- | --- |
| `compare` | `workspace compare` |
| `evidence show` | `evidence` |
| `harness cost` | `tokens` |
| `harness hook` | `agent-hook` |
| `harness install` | `agent-hooks install` |
| `harness plugin` | `plugin` |
| `hooks bench` | `hooks timing` |
| `plan abandon` | `slice abandon` |
| `plan finish` | `slice finish` |
| `plan start` | `slice start` |
| `shared install` | `workspace install` |
| `shared plan` | `workspace share` |
| `skills lint` | `graph lint` |
| `skills list` | `skills index` |
| `skills select` | `skills brief` |
| `upgrade` | `workspace upgrade` |

## Library exports

| Export | Module | Stability |
| --- | --- | --- |
| `run` | `src/run.mjs` | stable |
| `renderText` | `src/run.mjs` | stable |
| `renderJson` | `src/run.mjs` | stable |
| `checkRepo` | `src/commands/sync.mjs` | stable |
| `checkTargets` | `src/commands/sync.mjs` | stable |
| `checkTarget` | `src/commands/sync.mjs` | stable |
| `frozenFindings` | `src/commands/sync.mjs` | stable |
| `diagnose` | `src/commands/doctor.mjs` | stable |
| `serialisedFindings` | `src/commands/doctor.mjs` | stable |
| `rulesCatalogue` | `src/commands/rules.mjs` | stable |
| `rulesWhyFacts` | `src/commands/rules.mjs` | stable |
| `skillsFindFacts` | `src/commands/skills.mjs` | stable |
| `skillsShowFacts` | `src/commands/skills.mjs` | stable |
| `skillsWhyFacts` | `src/commands/skills.mjs` | stable |
| `assembleBrief` | `src/brief/assemble.mjs` | stable |
| `loadRegistry` | `src/graph/load.mjs` | stable |
| `discover` | `src/compare/discover.mjs` | stable |
| `buildRows` | `src/compare/row.mjs` | stable |
| `resolveConcurrency` | `src/compare/row.mjs` | stable |
| `summarise` | `src/compare/row.mjs` | stable |
| `planNext` | `src/plan/index.mjs` | stable |
| `buildPrBody` | `src/prbody.mjs` | stable |
| `federationAccess` | `src/federation/config.mjs` | stable |
| `readFederation` | `src/federation/config.mjs` | stable |

## Package exports

| Entry | Stability | What it is for |
| --- | --- | --- |
| `.` | stable | the library surface above |
| `./package.json` | stable | so a consumer can read the version and engines floor |
| `./src/brief/assemble.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/brief/kind.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/brief/packet.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/commands/doc-input.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/commands/skills.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/ecosystem/records.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/graph/compile.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/graph/load.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/hooks/dispatcher.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/commit-ir.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/cord-calibrate.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/entities.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/extract.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/live.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/map-v2.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/map.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/prf.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/recall.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/retrieval-mode.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/index/store.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/knowledge/observations.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/measure/ablation.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/measure/corpus.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/measure/metrics.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/measure/records.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/measure/stats.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/measure/task-schema.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/measure/tasks.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/name.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/output/index.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/package-version.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/plan/index.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/projection/manifest.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/projection/markers.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/projection/mdc.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/projection/project.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/projection/rules.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/projection/surfaces.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/repo-root.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/resolve/fingerprint.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/review/critic.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/run.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/state.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/sys/git-history.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/sys/git.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/sys/proc.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/testing/parsers.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/testing/patches.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/testing/paths.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/testing/runners.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/testing/vault.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/text/identifiers.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/text/tokens.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/util/canonical.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/util/sort.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |
| `./src/work/assurance.mjs` | deprecate | the optional bench still imports this exact module; import from the package root instead |

## Deprecations

| Working today | Use instead | Window |
| --- | --- | --- |
| simt sync --check | simt sync (drop --check: it reports before it writes) | accepted and announced; sync reports before it writes, so the flag asks nothing new |
| deep imports through simt-dev/src/<module> | the package root exports; the optional bench uses the exact ./src/<module> entries above | the wildcard is gone; only the bench migration list remains and it gains no new paths |

A removal is a separate, later decision: it needs the replacement to be the documented
route for a release, and the deprecation to have been printed by the surface it names.
