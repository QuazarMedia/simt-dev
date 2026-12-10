---
simt-affects: ["src/plan/parser.mjs", "src/plan/author.mjs", "src/plan/lint.mjs", "test/plan-dependencies.test.mjs"]
simt-supersedes: []
---

# ADR-314 — a dependency names rows the way a tracker writes them

Status: accepted · 2026-12-10

## Context

A tracker's Depends-on cell is written by people, and three ways of writing it were
reported as unknown slices even though each names rows that exist:

- A bare id held by one row in another document (`H04` from a UI tracker whose hardening
  work lives in the hardening tracker). ADR-279 ruling 1 accepts a bare id while it names
  exactly one row, and `plan add` accepted it, but the linker looked only in the slice's own
  document, so `plan lint` reported `unknown-dependency` and readiness treated the row as
  blocked on nothing it could find.
- A range, `U02–U16`, the way a plan says "all of those".
- The two combined: a cell mixing local ids, other-document ids and a range.

The lint already told an ambiguous id from an unknown one by asking every document, so the
linker and the lint disagreed about the same cell, and `plan add` had a third opinion.

## Ruling

1. **One resolver.** `resolveDependencies` reads a cell for the linker (readiness), `plan lint`
   and `plan add`. A reference one accepts is a reference all three accept.
2. **A bare id resolves in its own document first, then to the only row of that id in any
   document.** Two documents holding the id leave it unresolved and `plan lint` reports
   `ambiguous-dependency` naming both; nothing holding it is `unknown-dependency`. Archived
   documents count, so a collision with history is resolved by qualifying `<doc>:<id>`
   (ADR-279 rulings 1 and 2). A clause that names a document keeps to it.
3. **A range is every row of one prefix between two ids, in the document that holds them.**
   The operator is an en dash, em dash, hyphen, `..`, `...` or `to`, split at the operator
   that leaves two valid ids, so `A-1–A-5` and `U02-U16` both read as ranges. The ends must
   exist; a gap between them is not an error, because the range names the rows that are
   there. A missing end is reported by its own id. A reversed range, or one whose ends have
   different prefixes, is reported whole rather than guessed at.
4. **A range reaches its own slice as a cycle.** The expansion is ordinary dependencies, so
   a row whose range includes itself is reported by the cycle check.

## Consequences

- A tracker that leans on other trackers by bare id lints clean while those ids are unique,
  and fails closed with the competing documents named when they stop being unique.
- `plan add --depends` accepts ranges and other-document ids, and now checks a wave label it
  previously let through unchecked.
- The linker indexes rows by id once per load, so resolving a cell is a map read per token,
  not a scan of every slice per reference.
