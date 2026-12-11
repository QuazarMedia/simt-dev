---
simt-affects: ["templates/plan/tracker.json", "test/template.test.mjs", "test/plan-author.test.mjs"]
simt-supersedes: []
---

# ADR-315 — a row id takes dots only between its digits

Status: accepted · 2026-12-11

## Context

The delivered tracker pattern `^[A-Za-z]{0,4}[- ]?[0-9]{1,4}$` accepts one
letter prefix and one run of one to four digits, so a tracker that numbers its
rows hierarchically — `X23.234`, `DF23.4.1234` — is refused at the first door
that reads it: `plan add` says the id does not match the template pattern, and
the parser never counts the row. Every repository that wanted dotted rows had
to overlay `id.pattern` in its manifest, and the delivered default kept
teaching the opposite.

The shapes around a dot are not ids, and the widening has to refuse them with
the same confidence it accepts the dotted ones: `.DFR243` opens with a dot,
`IJ.234` puts one after a letter, `JI234.` trails one, and `jih23..4` doubles
it. A pattern that accepted any of those would let a malformed cell count as a
row, and the dependency linker would then resolve a name no tracker meant.

## Rulings

1. **The delivered row id takes a dotted numeric tail.** The pattern is
   `^[A-Za-z]{0,4}[- ]?[0-9]{1,4}(?:\.[0-9]{1,4})*$`: a dot is accepted only
   between digits, so `X23.234` and `DF23.4.1234` are rows, while a leading
   dot, a dot after the letter prefix or the letter/digit separator, a
   trailing dot, a doubled dot, and letters after a dot are not.

2. **The change only adds.** The dot group is zero or more, so every id the
   old pattern accepted still matches and a repository that tracked `S01`-style
   rows reads unchanged on upgrade. The per-segment digit bound stays at one
   to four; a repository that wants a wider segment overlays `id.pattern`,
   because templates are data and the manifest section replaces the delivered
   one (ADR-280 ruling 1).

3. **Range syntax is untouched.** A Depends-on cell still splits at the ADR-314
   range operators, which need two or more dots, so `X23.234` stays one token
   and resolves by exact id; `jih23..4` in a cell is a range expression that
   ADR-314 reports, never an id the pattern could accept.

## Consequences

- Dotted rows parse, add, lint and resolve by `<doc>:<id>` as any row does
  (ADR-279 ruling 1), and the malformed edges are refused at `plan add` with
  the template's own pattern named in the error.
- The engine's prefix/number extraction reads the leading letter run and the
  first digit run, so a dotted id ranks and range-matches on its leading
  segment; a range whose ends are dotted includes its ends and never drops a
  row it names.