---
simt-affects: ["src/brief/kind.mjs", "scripts/qualify-v3-reference.mjs", "docs/research/evidence/v3-reference-internal.json.gz"]
simt-supersedes: [{ adr: "ADR-291", ruling: 2, kind: "narrowed", source: "dev", digest: "sha256:a2b2180f712454833ddb5e297875fb06f8e3ae87a9d2851b94614a31ea8804b0" }]
---
# ADR-305 — v3 retrieval keeps the research, chore and writing task kinds

Status: accepted · 2026-12-11 · narrows dev:ADR-291 ruling 2

## Context

dev:ADR-291 ruling 2 lets a consumer switch back to a byte-frozen `v3`. Two later commits
changed what `v3` ranks without a record. `39ee3047` gave `src/brief/kind.mjs` the research,
chore and writing kinds, and `13bd3f37` stopped a document noun from making a task a docs task.
The task kind feeds `v3`'s walk intent. Review 0006 (RV03) traced the internal panel's movement
to that file alone: with `kind.mjs` from before the kinds, internal verbose-body MRR is 0.5981;
with the kinds it is 0.6043. No index code changed in between. Both commits shipped in v0.16.0,
so its consumers already rank with the kinds.

RV03 also gave qualification a gate that compares each run's `full-v3` arm with a pinned
receipt and lists every task whose ranking moved. Until now nothing was pinned.

## Ruling

1. **`v3` includes the research, chore and writing kinds.** This is an accepted change to `v3`,
   and the frozen `v3` that dev:ADR-291 ruling 2 refers to is the one that ranks with them.
   The rest of that ruling stands.

2. **The frozen `v3` is the one pinned in
   `docs/research/evidence/v3-reference-internal.json.gz`.** That file is the `full-v3` arm of a
   qualification receipt over the internal panel: 876 tasks over 287 bases, 780 of them with a
   ranking to compare. It was run on the tree of commit `8429bb82`, and its sha256 is
   `f4456838cfc24542c26739abb28caf2f3d6d7ceb83016e0a835ac6c8d66c6a16`. A qualification run
   with `--v3-reference` pointed at it fails the `v3 matches pinned reference` gate when any
   `v3` ranking moves.

3. **Replacing the reference is itself a change to `v3`.** It needs a record that supersedes
   ruling 2, and a test pins the file to the digest above.

## Consequences

- v0.16.0 consumers see no further change to `v3`.
- A change to shared code that moves a `v3` ranking on the internal panel now fails a named
  gate, instead of moving the yardstick that every `v4` and `v5` comparison is paired against.
- The synthetic freeze test (`test/retrieval-v3-freeze.test.mjs`) still pins `v3` on its
  fixture. The reference adds the real panel and does not replace that test.
- The first run against the reference, at `8429bb82`, compared 780 tasks and moved none.

## Rejected

- **Give retrieval the classifier from before the kinds.** Rejected: `v3` would return to the
  rankings dev:ADR-291 measured, but v0.16.0 consumers would see `v3` move a second time, and
  internal verbose-body MRR would fall from 0.6043 to 0.5981.
