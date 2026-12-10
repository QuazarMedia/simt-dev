---
simt-affects: ["src/decisions/index.mjs", "src/decisions/authority.mjs", "test/rules.test.mjs", "docs/decisions-index.md"]
---
# ADR-306 — A shipped record states a ruling change and names no record it cannot ship

Status: accepted · 2026-12-10 · ruling 3 superseded by ADR-307

## Context

ADR-049 rules that a ruling a later record moved says so where the record is printed: the
claim lives in the status line of the record that was changed, and a reader who follows a
citation learns that the ruling no longer stands.

ADR-305 then split the corpus. A shipped record's status line had been written when every
record shipped together, so it named the winner by id. Six winners moved to the dev source
(ADR-098, ADR-225, ADR-199, ADR-237, ADR-252), and five shipped status lines —
ADR-059, ADR-091, ADR-094, ADR-108 and ADR-144 — named records a consumer of the package
does not receive. The name resolved to nothing, so the reader printed
`ruling 2 superseded by` and then the superseded ruling, which is the sentence with no
object ADR-049 was written to remove.

Both halves of the rule were still right. The claim belongs on the changed record, and the
winner belongs in the source its audience can read. What was missing is a form for the case
where those two are different records: a shipped record moves, and the reasoning behind the
move is not part of what the package ships.

## Ruling

1. **A shipped status line names only records the package ships.** A citation a consumer
   cannot resolve is a dead end, and a dead end in a status line is worse than a missing
   sentence because it looks like an answer. A shipped record therefore states the change
   and the rule that replaced the ruling, and names no record.

2. **The replacement rule is stated as a rule.** A clause after the colon says what now
   holds — the command, the flag, the accepted shape — so a reader who never sees the
   winner's reasoning can still act. A clause that only says "superseded by a later record"
   satisfies the grammar and helps nobody.

3. **A claim with no target is a claim, not a conflict.** `ruling 2 superseded`, with no
   `by`, is read as `{ ruling: 2, kind: "superseded", by: null }`. The authority layer
   reports an unnamed target only for a repository source, where an unresolved claim is a
   gap in that repository's own corpus. A shipped record keeps its other rulings in force:
   the ruling stopped standing, the record did not.

4. **A name beats no name in a corpus that has it.** When a loaded source declares the
   record that moved the ruling, the readers print that name instead of the unnamed claim.
   The unnamed form is what a consumer sees; a maintainer's checkout shows both records and
   gets the id.

## Consequences

- `rules why ADR-108` prints ruling 2 as superseded, states what replaced it, and does not
  withhold the other two rulings. The same holds for ADR-059, ADR-091, ADR-094 and ADR-144.
- The shipped corpus stays closed under supersession: every id a shipped status line prints
  belongs to a shipped record. `test/rules.test.mjs` fails when that stops being true.
- A maintainer reading this checkout still sees the winner named, because the dev source is
  loaded beside the baseline; the two claims are merged to one line.

## Rejected

- **Ship the winners instead.** ADR-098, ADR-225, ADR-199, ADR-237 and ADR-252 are release
  and retrieval research, and shipping them re-opens the same defect one level down: ADR-098
  names three more records that do not ship, and ADR-252 names the experimental arms that
  live beside it. The boundary would have to move again, and the package would carry the
  reasoning it exists to keep out.
- **Leave the claim off.** A moved ruling would print as in force, which is the defect
  ADR-049 was written to fix.
- **Keep the id and accept a dangling citation.** A consumer's `rules why` would answer with
  a key that resolves to nothing, and `check` would report a conflict for text the package
  itself wrote.
