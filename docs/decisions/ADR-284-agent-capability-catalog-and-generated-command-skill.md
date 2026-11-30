---
simt-affects: ["src/docs/capabilities.mjs", "src/docs/skill.mjs", "src/docs/reference.mjs", "src/docs/commands.mjs", "src/commands/docs.mjs", "src/commands/help.mjs", "agents/simt-agent.md", "skills/simt-commands/SKILL.md"]
simt-supersedes: []
---
# ADR-284 — Declarative capability taxonomy and generated agent command reference

Status: accepted · 2026-11-30

## Context

The command surface had grown beyond a hundred subcommands, thirty-seven read-only MCP tools,
two MCP prompts, and nine fixed or parameterized `simt://` resources. While per-command pages
were already rendered from the command spec, the shipped `simt-commands` agent skill and the
module and MCP resource references remained hand-maintained. Over time they drifted: withdrawn
commands lingered, newer plan, slice, configuration, and work commands went unlisted, and more
than half of the MCP surface was invisible to agents reading the shipped skill.

## Ruling

1. **Every dispatchable command belongs to exactly one declarative capability domain.**
   A single workflow-ordered capability taxonomy classifies every command path in the spec
   (exact paths taking precedence over top-level group membership). Any unclassified command
   or overlapping claim fails generation and tests immediately.

2. **The shipped `simt-commands` skill and reference pages render deterministically from the live registries.**
   Running `simt docs commands --yes` renders the command pages, the module and MCP reference
   pages (including every tool, prompt, and `simt://` resource), and the `simt-commands` skill
   from the live command spec, MCP registries, and exit-code table, syncing the vendored skill
   digest and self-adopted copy in the same journaled write plan.

3. **Machine self-discovery travels with the binary via `simt help --json`.**
   Each spec row emitted by `simt help --json` carries its usage pattern, capability domain,
   tier, write class, declared flags, allowed enum values, and paired MCP tool name so any
   agent or harness can discover new capabilities at runtime without hardcoded prompt lists.

4. **Shipped agent instructions remain harness-agnostic, LLM-agnostic, and consumer-clean.**
   Agent prompts and generated skills avoid vendor-locked tool lists, internal repository
   paths, withdrawn commands, and stale workflow ordering, and automated tests enforce both
   consumer cleanliness and live-spec alignment.

## Consequences

- Adding a subcommand to an existing command group automatically updates the module reference,
  the `simt-commands` skill, the vendored skill digest, and `simt help --json` on the next
  `simt docs commands --yes`.
- Adding a brand-new command group fails closed until it is assigned a workflow domain in the
  capability taxonomy.
- The `simt-commands` skill stays compact and below the 20 KB deferral threshold so harnesses
  load it directly instead of deferring it.

## Rejected

- **Keeping the `simt-commands` skill hand-authored alongside generated command pages.**
  Rejected: hand-maintained skills already drifted to withdrawn commands and omitted dozens of
  commands and MCP tools despite group-level coverage checks.
- **Listing vendor-specific todo-tool names in the universal agent prompt.**
  Rejected: hardcoding harness tool names breaks as new harnesses onboard and trains smaller
  models to misreport unlisted tools as absent.
