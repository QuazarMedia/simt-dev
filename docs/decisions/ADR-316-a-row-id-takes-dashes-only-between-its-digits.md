---
simt-affects: ["templates/plan/tracker.json", "test/template.test.mjs", "test/plan-author.test.mjs"]
simt-supersedes: []
---

# ADR-316 — a row id takes dashes only between its digits

Status: accepted · 2026-12-12

## Context

ADR-315 gave the delivered pattern a dotted numeric tail, so hierarchical
rows like `X23.234` and `DF23.4.1234` became valid slice ids. A tracker that
also numbers rows with a dashed tail — `R17-11`, `R17-25`, `R17-28` — was
still refused at the first door that reads it: `plan add` says the id does
not match the template pattern, and the parser never counts the row.

The shapes around a dash are not ids in the same sense as the shapes around a
dot: `-Y788` opens with a dash, `GH676-` trails one, `R17--11` doubles it.
But the dash has one shape the dot does not. The pattern has always allowed a
single dash or space as the letter/digit separator, so `R-67`, `S-01` and
`TASK-12` are accepted today, and ADR-315 ruling 2 promises those forms read
unchanged on upgrade. Refusing the dash after the letter prefix would refuse
them with it, because `R-67` and `S-01` are the same shape.

## Rulings

1. **The delivered row id takes a dashed numeric tail.** The pattern is
   `^[A-Za-z]{0,4}[- ]?[0-9]{1,4}(?:[.-][0-9]{1,4})*$`: a dot or a dash is
   accepted only between digits, so `R17-11` and `X23.234-5678` are rows,
   while a leading dash, a trailing dash, a doubled dash and letters after a
   separator are not. The two separators share one tail group because both
   obey the same rule — each must sit between digits — and a tail may
   interleave them (`R17-11.5`) without giving either the edge the rule
   refuses.

2. **The letter/digit separator is untouched, and `R-67` stays valid.** The
   dash directly after the letter prefix is the separator the pattern shipped
   with before ADR-315, not a tail. It is kept beside the new tail group, not
   replaced by it, so `S-01`, `S 01` and `TASK-12` keep the validity
   ADR-315 ruling 2 protects. The change only adds: the tail group is zero or
   more, so every id the previous pattern accepted still matches.

3. **Range syntax keeps its precedence.** A Depends-on cell still splits at
   the ADR-314 range operators, and the exact-id lookup runs before range
   expansion, so a cell naming a real dashed row resolves to that row and a
   cell naming nothing is reported the way ADR-314 reports any unknown
   reference. A range whose ends are dashed resolves on the leading segment —
   the consequence ADR-315 records for dotted ends — and includes its ends.

## Consequences

- Dashed rows parse, add, lint and resolve by `<doc>:<id>` as any row does
  (ADR-279 ruling 1), and the malformed edges are refused at `plan add` with
  the template's own pattern named in the error.
- The engine's prefix/number extraction reads the leading letter run and the
  first digit run, so a dashed id ranks and range-matches on its leading
  segment: `R17-11` ranks as prefix `R`, number 17.
- A repository that wants a wider segment, or a different separator set,
  overlays `id.pattern` in its manifest; the manifest section replaces the
  delivered one (ADR-280 ruling 1).
