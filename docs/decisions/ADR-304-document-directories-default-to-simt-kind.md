---
simt-affects: ["src/name.mjs", "src/plan/config.mjs", "src/plan/template.mjs", "templates/plan/tracker.json", "simt.json", "src/projection/manifest.mjs", "src/journal.mjs", "src/state.mjs", "src/plan/writer.mjs", "src/plan/author.mjs", "src/plan/archive.mjs", "src/prbody.mjs", "src/brief/assemble.mjs", "src/memory/decide.mjs", "src/resolve/fingerprint-cache.mjs", "test/template.test.mjs", "agents/simt-agent.md", "docs/guides/agent-playbook.md"]
---

# ADR-304 — Document directories default to .simt/docs/<kind>; a repository files them where it declares

Status: accepted · 2026-12-09

## Context

The delivered tracker template hardcodes `docs/plans`, `docs/research` and
`docs/reviews`. Those are this repository's filing habit, not a universal one:
a consumer adopting the tool inherits a docs layout it never chose, and a
directory kind the template has never heard of has no default home at all.
The tool already keeps its own state under `.simt/`, with per-developer runtime
under `.simt/local/`; tracked work documents are repository content and need a
default home that belongs to the tool rather than to one repository's docs
tree. The override mechanism already exists — `plans.directories` in
`simt.json` replaces the delivered directories — so the only missing piece is
a default that is derived, not enumerated.

The default namespace is `.simt/docs/`, not the top level of `.simt/`: the top
level already carries runtime names (`local`, `hooks`, `worktrees`, `gate`,
`bench`, and legacy state paths such as `.simt/reviews`), so a document kind
placed there can collide with a runtime name and be silently treated as state.
A dedicated content namespace makes the boundary one prefix rule instead of an
enumerated list the engine must keep in sync.

A derived default alone still ignores the documents most repositories already
have: `docs/plans`, `doc/reviews`, a `docs/research` tree with years of work.
Such a repository would read an empty tracker until it declared
`plans.directories` — the declaration would be the price of admission for a
layout the repository already has. The two conventional parents are `docs/`
and `doc/`, in that order; checking the kind directory itself (not merely the
parent) keeps an unrelated `docs/` tree from claiming kinds it does not file.

## Ruling

1. **A directory's path resolves by adoption, then derivation.** When a
   directory entry omits `path`, the compiler checks the repository for an
   existing `docs/<kind>` directory, then `doc/<kind>`, and uses the first
   that exists; otherwise it derives `.simt/docs/<kind>` from the kind the
   entry declares. Both steps live in one resolution place, per kind: a
   repository with `docs/plans` but no research directory adopts plans and
   derives research. The delivered template declares kinds, words, naming,
   shape and skeleton — not paths — so reads and scaffolds resolve the same
   home.
2. **A declared path wins.** `plans.directories` in `simt.json` (or a
   template entry carrying `path`) replaces adoption and derivation exactly
   as before; a repository that files under `docs/` declares it once and
   keeps its behavior. This repository declares its current `docs/plans`,
   `docs/research`, `docs/reviews` paths, with research's date naming and
   milestone shape and the review skeleton. Adoption reads the working tree
   at load, so an untracked local directory can change resolution on one
   machine; the declaration is the machine-independent record of where the
   repository files its work.
3. **Documents are tracked content; runtime stays local.** `.simt/local/`
   remains the per-developer runtime home (journal, leases, briefs, worktrees).
   A document directory under `.simt/docs/` is committed like any other tracked
   file; a repository that ignores `.simt/` wholesale and wants tracked
   documents declares a path outside it, as this repository does.
4. **The runtime/content boundary is one prefix rule.** Everything under
   `.simt/docs/` is repository content; the rest of `.simt/` is machine-local
   runtime. Content filters (PR body paths, brief dirty files, fingerprint
   cache, decision memory) share that single predicate, so a new runtime path
   or a new document kind cannot shadow the other. The write journal keeps its
   prefix exclusion — runtime writes stay unrecorded — and the plan engine
   marks its document writes explicitly, so `plan done`, `plan add` and
   `plan archive` stay undoable in the default layout and under any declared
   path. The legacy runtime exclusions (including top-level `.simt/reviews`)
   keep their meaning: runtime reviews live at `.simt/local/reviews`.

## Consequences

- A repository with conventional docs directories gets a working tracker
  with zero configuration and without moving its documents; a repository
  starting from nothing gets the derived default.
- A new directory kind gets a default home without a code change: the default
  is a function of the kind, not a list the engine maintains.
- A kind directory that is a file, not a directory, is not adopted; the
  derived default applies.
- Document kinds cannot collide with runtime names: the content namespace is
  reserved for documents, and a kind named `docs` simply files at
  `.simt/docs/docs`.
- Repositories that adopted the docs default without declaring it must declare
  `plans.directories` to keep their documents read; the declaration is the
  record of where the repository files its work.
- The `DEFAULT_DIRECTORIES` export derives the same default the compiler
  applies as its fallback, so the test surface and the engine cannot drift
  apart; adoption is a repository-resolution step, not template data.
- Moving the default again is a new record, not an edit to this one.