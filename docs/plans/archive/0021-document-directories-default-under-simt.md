# Plan 0021 — Document directories default under .simt/docs

Status: **closed** — 2 row(s): 2 Complete · 2026-12-09

## 1. Scope

- The tracker's document directories default to `.simt/docs/<kind>` —
  `.simt/docs/plans`, `.simt/docs/research`, `.simt/docs/reviews` — derived from the
  directory kind, not a hardcoded trio. A directory entry may omit `path`;
  a repository that declares paths in `simt.json` `plans.directories` keeps
  exactly where it files today.
- This repository declares its current `docs/plans`, `docs/research`,
  `docs/reviews` paths in `simt.json`, so its behavior is unchanged.
- Runtime state stays under `.simt/local/`; document directories under
  `.simt/` are tracked work, not per-developer state.

## 2. Decision basis

- ADR-304 — document directories default to .simt/docs/<kind>; a repository files
  them where it declares.
- ADR-013 — content is data: the default is derived from the kind the
  template declares, and the override is the existing directories overlay.
- ADR-089 — local runtime state is a per-developer cache; tracked documents
  are repository content wherever the repository files them.

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: default + declaration** | DP01 |
| **1: guidance** | DP02 |

## 4. Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| DP01 | directory path defaults to .simt/docs/<kind>; this repo declares docs/; fixtures migrate | — | M | — | Complete | 33e3d2d4 · test: node --test test/template.test.mjs test/config.test.mjs test/plan-author.test.mjs test/plan.test.mjs |
| DP02 | guidance and changelog describe the default and the override | — | S | DP01 | Complete | 6967c595 · test: node --test test/agent-references.test.mjs test/shipped.test.mjs test/mdc.test.mjs test/docs.test.mjs test/agents.test.mjs |

### DP01 — directory path defaults to .simt/docs/<kind>; this repo declares docs/; fixtures migrate

`path` becomes optional in directory validation and compiles to
`.simt/docs/<kind>` when omitted, derived in one place. The shipped template drops
its explicit paths; `simt.json` here declares the current docs paths with
research's date naming and milestone shape and the review skeleton. Test
fixtures that relied on the docs default move to the new default or declare
their directories explicitly. The runtime/content boundary follows ADR-304
ruling 4: everything under `.simt/docs/` is content and the rest of `.simt/`
is runtime, one shared predicate; the journal records the plan engine's
document writes explicitly so undo works in the default layout.

**Accept.** A repository with no `plans.directories` reads and scaffolds
under `.simt/docs/plans`, `.simt/docs/research`, `.simt/docs/reviews`; a declared path wins;
this repository's `plan status`, `plan next`, and `plan lint` see the same
documents as before; template/config tests cover the omitted path; the gate
suite passes except the three known baseline failures.

### DP02 — guidance, conf text, and changelog describe the default and the override

Agent guidance, the playbook, and the changelog name the
`.simt/docs/<kind>` default and the `plans.directories` override (the
manifest key description and the tracker $comment ship with the engine);
CHANGELOG carries the entry; derived docs regenerate without drift.

**Accept.** `node bin/simt.mjs docs commands --yes` regenerates without
drift; the rendered guidance names only commands that exist; doc checks pass.