---
simt-affects: ["src/plan/config.mjs", "src/plan/template.mjs", "src/manifest/schema.mjs", "src/commands/conf.mjs", "templates/plan/tracker.json"]
---
# ADR-280 — Plans configuration is typed, templates are data, and the slice lifecycle is declared

Status: accepted · 2026-11-30

## Context

The `plans` manifest key was an untyped overlay: a misspelled section was
accepted and silently indexed nothing, and everything a repository might want to
say about its slice lifecycle had no place to be said. Templates lived only in
the delivered JSON, so a repository could not carry its own tracker shape as
data, and a template path that escaped the repository was a read the tool would
happily perform.

## Rulings

1. **Every `plans.*` key is typed, and an unknown key fails closed.**
   The manifest schema and `simt conf` validate the same key table. A key the
   table does not name is refused with its own name, unless it starts with `x-`,
   which belongs to the repository. Configuration-only keys (`template`,
   `archivableKinds`, `limits`, `selection`, `slice`) never enter the template
   compiler; template sections overlay the selected body exactly as before.
2. **`plans.template` names a built-in preset or a repository-contained JSON file.**
   A lower-case slug selects a delivered preset; anything else is a
   repository-relative `.json` path, resolved through canonical containment so a
   symlink cannot point out. The file must be regular, size-bounded, and parse as
   data — a template carries no code and no executable instruction.
3. **The slice lifecycle is declared, not improvised.**
   `plans.slice` carries `landStrategy`, `branchPrefix`, `worktreeDir`,
   `leaseTtlSeconds`, `reviewGate`, `briefBudget`, `commitStyle`, `cleanupBrief`,
   and `requireAcceptance`; `plans.limits` and `plans.selection` carry the read
   bounds and ranking policy. Defaults reproduce the delivered behaviour, so a
   repository that declares nothing sees no change.
4. **Leases are canonical-path scoped and capsules make resume deterministic.**
   A lease names the canonical path it covers with a TTL, and directory leases
   extend the same record to the paths a slice owns. A resume capsule records the
   slice identity, base, and head it was cut at, so continuation re-derives its
   state from the record rather than from the shell's memory.
5. **New tracker columns and states arrive as backward-compatible defaults.**
   `files` and `priority` are optional columns and `blocked` an optional
   non-satisfying state role in the delivered template. A tracker without them
   parses exactly as before; a tracker with them gains overlap exclusion,
   deterministic ranking, and an explicit parked state.

## Consequences

- A misspelled `plans` key is a named error at write time, not a tracker that
  quietly reads the wrong directory.
- `simt conf show|set|unset|lint` speaks for `plans.*` with the same dry-run,
  journaling, and undo discipline as every other manifest write.
- A repository ships its tracker shape as a data file it can review, and the
  lifecycle policies later slice commands enforce are stated in one place.