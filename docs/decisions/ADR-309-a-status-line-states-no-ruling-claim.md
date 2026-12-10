---
simt-supersedes: [{ adr: "ADR-307", ruling: 1, kind: "superseded" }, { adr: "ADR-307", ruling: 3, kind: "superseded" }, { adr: "ADR-307", ruling: 4, kind: "superseded" }]
---

# ADR-309 — A status line states no ruling claim

Status: accepted · 2026-12-10 · affects `simt-supersedes`, `rules why`, every decision record

## Context

A status line used to carry a sentence like `ruling 2 superseded by ADR-237: a read merges
working-tree edits`. The line is read by a person, and a tool cannot act on it: the parser had
to re-read it with a pattern, the pattern had to know which verb meant which kind, and a claim
written in the wrong shape was a claim no finding could see.

The rule it states is the one the reader needs least. A reader wants the rule that holds now.
A sentence about which numbered ruling moved gives them a second thing to look up, and a
number that changes when a ruling is added above it.

The machine already has the fact. `simt-supersedes` names the record, the ruling and the kind,
and ADR-269 gives it a resolution order. The status sentence was a second copy, written by
hand, of a fact the frontmatter holds.

## Ruling

1. **A status line carries acceptance, date and the fields an author needs. It states no
   ruling claim.** The `simt-supersedes` edge is the only record of a ruling-level move, and
   `simt decide lint` reads it.

2. **`rules why` prints no per-ruling verdict.** It prints the record, its rulings, and the
   record that replaced it. It does not append `(superseded by ADR-NNN)` to a ruling and it
   does not print a `partial` line.

3. **The edge stays, and so does the authority computation.** Which ruling is in force is a
   fact the tool answers for `brief`, `why` and `impact`; it is not text a record carries.

4. **A record that states only what holds is a separate pass.** Eighteen rulings are
   superseded or withdrawn and eleven are narrowed. Removing the sentence does not remove
   that text, and deleting a rule is a judgement per record, made with the winner open.

## Consequences

- Twenty-nine status lines lost a clause. `simt decide lint` and the parser no longer look for
  one, so a status sentence can no longer disagree with the edge.
- The nine tests that asserted the sentence and the note are deleted with them.
- Editing a record's status changed its bytes, so seven `simt-supersedes` digests were
  re-pinned to the target's current raw bytes.
- A superseded ruling now prints in its record with no mark until the content pass deletes it.
  That is the cost of this record, stated here rather than discovered by a reader.

## Rejected

- **Reading the claim and reporting a missing target (ADR-307).** It made a sentence
  authoritative enough to fail a gate, which is worse than a sentence nobody reads.
- **Removing the per-ruling edge as well.** It would drop a fact the tool uses to answer which
  ruling is in force, and it would rewrite 25 records to remove a string no reader sees.
