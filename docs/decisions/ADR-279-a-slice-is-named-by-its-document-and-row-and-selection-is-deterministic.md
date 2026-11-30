---
simt-affects: ["src/plan/index.mjs", "src/plan/template.mjs", "src/commands/slice.mjs"]
---
# ADR-279 — A slice is named by its document and row, and selection is deterministic

Status: accepted · 2026-11-30

## Context

Trackers in different documents can carry the same row id, and a bare id told the
reader which row was meant only while one document was in play. Archiving moved
rows between directories, dependencies could form cycles that a depth-first walk
reported inconsistently, and "the next slice" had no stated order once more than
one row was ready. Each of these made two agents disagree about what was being
worked on, which is the failure a slice engine exists to prevent.

## Rulings

1. **Canonical slice identity is `<doc>:<id>`.**
   `<doc>` is the plan document's file stem and `<id>` the tracker row id. A bare
   id is accepted only while it names exactly one row across the active
   documents; an ambiguous bare id fails closed and names the candidates. The
   identity survives archiving: moving a row changes its scope, not its name.
2. **Active and archived are scopes, not states.**
   Selection reads the active directories the template declares. Archived rows
   are read only when `plans.selection.includeArchived` says so, and a dependency
   on an archived row is satisfied by the archive's own record, never by silence.
3. **Cycles are reported as strongly connected components.**
   Dependency cycles are detected with Tarjan's algorithm and reported as the
   whole component, in a stable order. A cycle blocks selection of every member;
   the engine never breaks a cycle by picking a row out of it.
4. **Selection strategies are deterministic and named.**
   `plans.selection.strategy` chooses among `order` (the delivered default),
   `critical-path`, `unblock`, and `tier-first`. Every strategy ranks by stated
   scores and breaks ties by document order then row order — no model, no
   network, no wall-clock input — so two runs on one tree answer the same row.

## Consequences

- Commands and events name slices by `<doc>:<id>`; a reader can resolve the name
  without asking which document was current when it was written.
- A repository that wants a different ranking declares a strategy instead of
  patching the engine, and a pull request can diff the selection result.
- Cycle reporting is a blocker with the component listed, not a warning the next
  agent may ignore.