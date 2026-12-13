---
simt-affects: ["scripts/qualify-v3-reference.mjs", "scripts/qualify-package-decisions.mjs", "docs/research/evidence/v3-reference-internal.json.gz"]
simt-supersedes: [{ adr: "ADR-305", ruling: 2, kind: "superseded", source: "dev", digest: "sha256:3422db830ebb0f4be2ec1cd567257e2b588c4f987b60ab25b056b381f8d071d4" }]
---
# ADR-316 — The v3 reference is measured over package decisions frozen at its commit

Status: accepted · 2026-12-14 · supersedes dev:ADR-305 ruling 2

## Context

dev:ADR-305 ruling 2 pins the frozen `v3` as the `full-v3` arm of the internal panel run at
`8429bb82`. RV35's panel moved 18 of its 780 rankings at `2b47eeff`, and review 0006 traced the
movement to the tool's own decisions, not to code:

- **Every index reads them.** Each index reads this repository's `docs/decisions/` as its `simt`
  source, whatever repository it indexes. Each package decision filed here adds decision records,
  governance edges and concept-map rows to every panel base, and `v3` ranks with them.
- **One record moved a ranking.** A bisect of `main` from `8429bb82` found `077e36c7` first moves a
  pinned ranking. Built at it and at its parent, the two indexes of that task's base differ by one
  record, `simt:ADR-318`, which `077e36c7` filed.
- **The code has not moved.** RV43 gave the harness `--package-decisions <commit>`. At `35bca1de`,
  with the decisions frozen at `8429bb82`, the internal panel compared 780 rankings with the old
  reference and moved none.

A reference that tracks the live decisions decays with every decision filed: 9 landed between
`2b47eeff` and `35bca1de`.

## Ruling

1. **The frozen `v3` is the one pinned in
   `docs/research/evidence/v3-reference-internal.json.gz`.** That file is the `full-v3` arm of the
   internal panel run on the tree of commit `35bca1de`, with the package decisions frozen at that
   commit: 230 records, commit `35bca1deb7efc941bebf8acf44b6dbec34ca2649`, digest
   `f67c66c34c7690d45daab2171087111ac7fc1dd3c7cec753d500c37ad0e865d9`. It covers 876 tasks, 780 of
   them with a ranking to compare, and its sha256 is
   `a1b8e63af7d7d501c9cf3c7e581c687c500d1688f2b1c099d3ead305800fbf2c`.

2. **The reference names the decisions it was measured over, and the gate holds a run to them.**
   A run with `--v3-reference` indexes with the decisions the reference records unless
   `--package-decisions` names others. The `v3 matches pinned reference` gate fails when the run's
   digest differs from the reference's, whether or not a ranking moved.

3. **The gate measures retrieval code only.** A package decision filed after the pin moves no
   ranking the gate compares; a code change that moves one fails it. Replacing the reference still
   needs a record that supersedes ruling 1, and a test pins the file to the digest above.

## Consequences

- Consumers see `v3` move with each release's package decisions, because every consumer's index
  reads the decisions its installed version ships. Against the old reference, `v3` at `2b47eeff`
  moved 18 of 780 rankings this way. The gate does not cover that movement, and it is not a
  change to the retrieval code.
- The new reference differs from the old in 36 of 780 rankings: 23 of 150 `identifier-masked` and
  13 of 150 `verbose-body`. Mean RR moves from 0.2543 to 0.2546 and from 0.6043 to 0.6042. Every
  difference is the 17 package decisions filed between `8429bb82` and `35bca1de`, since the
  old reference is reproduced exactly at `8429bb82`'s decisions.
- RV26 qualifies against the same frozen decisions, so its panels and this reference share one
  yardstick.
- `test/qualify-v3-reference.test.mjs` pins the file to the digest in ruling 1, and this record to
  the commit and digest the file records.

## Rejected

- **Repin over the live decisions.** Rejected: every package decision filed after the pin would
  fail the gate without any code change.
- **Keep package decisions out of `v3`.** Rejected: `v3` would move once for every consumer, which
  needs a record superseding dev:ADR-291, and its governance channel would lose records that
  consumers' indexes read.
- **Keep the old reference and freeze at `8429bb82`.** It is reproduced exactly, so it was viable.
  Rejected: qualification would measure over decisions 17 records behind the release it qualifies.
