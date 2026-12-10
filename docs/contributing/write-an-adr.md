# Write a decision record

A decision is what the tool believes: which gates run, what a rule requires, how a conflict
is classified. It is a numbered file in `docs/decisions/`, and it is the only place a ruling
lives.

```sh
simt decide new "a short title that names the ruling" --yes
simt decide lint          # the structure a supersession needs
```

1. **Number and title.** `simt decide` picks the next number. The title states the ruling as
   a claim ("the index has one format"), not the topic ("index formats").
2. **Status line.** `Status: accepted · <date>`. A record that is no longer in force says so
   in the same line, and names the record that changed it.
3. **Context, Rulings, Consequences, Rejected.** The rulings are numbered, because later
   records supersede *rulings*, not documents. Rejected alternatives earn their place by
   recording the option that looked right and was not.
4. **Declare the move in `simt-supersedes`, and say nothing about it in the status.** The
   edge names the record, the ruling and the kind, and it is the only record of a
   ruling-level move (`ADR-309`). A status line states acceptance, the date and the fields
   an author needs; it carries no "ruling N superseded by" sentence. `simt decide lint`
   reads the edge, so a move the edge does not declare is a move nothing sees.
   When the whole record is replaced, delete it: a record kept as a loser is a record a
   reader can mistake for policy (`ADR-305`).
5. **Regenerate the index.** `simt rules decisions --yes` rewrites `docs/decisions-index.md`;
   a test fails when it is stale. `simt rules why ADR-NNN` prints a record, including whether
   it is still in force.

A ruling that changes shipped rule text is a change to every adopting repository at once.
State which existing behaviour it invalidates, and bump the records that settled it rather
than editing a ruling in place.
