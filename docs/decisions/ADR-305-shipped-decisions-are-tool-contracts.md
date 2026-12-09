---
simt-affects: ["simt.json", "docs/decisions-index.md", "test/rules.test.mjs", "test/shipped-decisions.test.mjs", "test/decisions-index.test.mjs", "agents/simt-agent.md", "docs/guides/agent-playbook.md"]
---

# ADR-305 — Shipped decisions are tool contracts; implementation records live in a declared repository source

Status: accepted · 2026-12-10

## Context

The package ships all 300 decision records in `docs/decisions` (npm `files`,
wheel force-include). Most of them are useful to a consumer: they govern
observable tool behavior, configuration, trust and the agent workflow. But a
large share records how this repository builds its own code — retrieval
research and qualification chains, benchmark corpus design, the release
pipeline, the own test suite. A consumer installing the package inherits
hundreds of records about internals they cannot act on, and the shipped
index buries the contracts they came for.

The engine already has the mechanism to separate the two: `decisions.sources`
declares repository decision sources beside the implicit package baseline
(ADR-270), ids namespace per source, and every reader — `rules why`, briefs,
check, MCP — resolves through the source-aware catalog. Nothing needs to be
built; the corpus needs to be filed.

Supersession today keeps the loser forever, annotated (ADR-049). Four records
are whole-record superseded; their rulings live on in the winner, and git
keeps the history. Keeping them shipped spends a consumer's attention on
reversed instructions.

## Ruling

1. **`docs/decisions` ships tool contracts only.** A record stays shipped
   when it governs what a consumer of the package can observe, configure or
   rely on: command and gate behavior, manifest and template formats, trust
   and privacy, the agent workflow, the decision feature itself.
2. **Implementation records file under `docs/dev-decisions`, declared as a
   repository source.** Records about this repository's own code — retrieval
   and knowledge research, qualification and promotion, benchmark corpus,
   release pipeline, own suite and repo practices — move there. `simt.json`
   declares `decisions.sources: [{ id: "dev", dir: "docs/dev-decisions",
   historicalCutoff: 96 }]`; the directory is not added to npm `files` or the
   wheel force-include, so nothing internal ships. The simt binary recognizes
   these records through the existing source-aware feature: `rules why`,
   briefs, check and MCP read both sources in this checkout.
3. **Whole-record superseded records are deleted, not kept.** The winner
   already carries the live ruling; the edge and prose naming the deleted
   record are removed in the same change, because a structured edge to a
   missing target is a blocking authority error. Git history is the archive.
   Ruling-level supersession keeps both records.
4. **Cross-source supersession pins its target.** An edge whose endpoints
   land in different sources carries `source` and a `sha256` digest pin
   (ADR-269); chains that move together keep same-source edges.
5. **The corpus guards follow the split.** Shipped-set guards keep guarding
   exactly what ships; tests that assert the old single-corpus shape are
   updated to the new one, not deleted.

## Consequences

- A consumer's shipped index carries the contracts (~194 records), not the
  research history; the own checkout still sees all live records through the
  dev source.
- The dev source has no rendered index in the package checkout (`rules
  decisions` renders package rows there); its records are reached by id
  through `rules why` and the source-aware readers.
- Number allocation is per source directory, as the engine already does for
  consumer repositories; citations that could be ambiguous name their source.
- Moving a record back across the boundary is a new decision about that
  record's audience, not a silent edit.