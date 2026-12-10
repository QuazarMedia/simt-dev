---
simt-affects: ["src/decisions/authority.mjs", "test/shipped-decisions.test.mjs", "docs/decisions-index.md", "docs/decisions/ADR-059-the-version-a-repository-runs-is-the-one-it-pinned.md", "docs/decisions/ADR-091-the-map-ranks-files-a-task-mentions.md", "docs/decisions/ADR-094-a-change-runs-the-tests-that-import-it.md", "docs/decisions/ADR-108-an-adoption-builds-the-index-and-a-command-refreshes-it-on-read.md", "docs/decisions/ADR-144-the-work-namespace-is-versioned-and-adoption-fabricates-no-runner.md"]
simt-supersedes: [{ adr: "ADR-306", ruling: 3 }]
---
# ADR-307 — A shipped ruling's winner ships, so every shipped claim resolves

Status: accepted · 2026-12-10

## Context

ADR-306 met a real defect — five shipped status lines named winners that the dev source
held — by letting the shipped record state the change and name nothing. That form kept the
package closed under citation, and it left the reader with the rule but no record: the
claim printed as `superseded by an unnamed record`, which is a fact a consumer can neither
follow nor check.

The rule underneath is sharper than the form ADR-306 chose. A shipped record that states a
ruling moved is making a citation. A citation resolves to a record, and the record it
resolves to has to be one the reader receives. Where the two halves disagree, the record
that settles a shipped ruling belongs in the shipped set — the ruling it changes is a
contract, and the reasoning for a contract is part of the contract.

## Ruling

1. **Every supersession a shipped status states names a record, and that record ships.**
   `ruling 2 superseded by ADR-237` is a citation; `ruling 2 superseded` is not. A shipped
   claim with no target, or with a target outside the shipped set, is a blocking finding
   and fails the gate.

2. **The winner of a shipped ruling ships.** Nine records moved back to `docs/decisions`:
   ADR-058, ADR-097, ADR-098, ADR-099 and ADR-117 (the channel family, whose claims name
   each other), and ADR-199, ADR-225, ADR-237 and ADR-252 (the rulings that changed a
   shipped contract: the `work` schema, a published figure, live reads, retrieval
   defaults). Nothing else moved: the rest of the dev source changes no shipped ruling.

3. **The tool reports the violation instead of dropping it.** A claim with no target is
   still read (`by: null`), so the authority layer can name the record and withhold it;
   silently discarding the sentence was how a superseded ruling came to print as in force.

4. **The guard is a test, not a paragraph.** `test/shipped-decisions.test.mjs` sweeps the
   shipped corpus, asserts every claim target is a shipped record, and fails when the
   sweep finds nothing to check.

## Consequences

- `simt check` and the gate fail when a shipped status line names a record the package does
  not ship, or names none.
- A shipped citation resolves for every reader: `rules why ADR-108` prints ruling 2 as
  superseded by ADR-237, and ADR-237 is in the package.
- ADR-305's boundary moved by nine records and not by its rule: a record ships when it
  governs what a consumer can observe, configure or rely on, and a record that settles such
  a ruling does too.

## Rejected

- **Leave the claim unnamed (ADR-306 ruling 3).** It kept the package closed but made the
  claim unfollowable, and no check could tell an intentional unnamed claim from a claim
  whose target was deleted.
- **Drop the claim from the shipped record.** The ruling would print as in force, which is
  the defect ADR-049 was written to fix.
- **Name the internal record and accept a dangling key.** `check` would report a conflict
  for text the package itself wrote, and the reader would follow a key that resolves to
  nothing.
