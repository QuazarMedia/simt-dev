# Plan 0023 — Ship tool-contract decisions; file implementation records in a repository source

Status: **closed** — 3 row(s): 3 Complete · 2026-12-10

## 1. Scope

- Delete the four whole-record superseded losers (file-length, Windows
  support, single dependency budget, docs-only pre-push skip) and strip the
  edges/prose naming them from their winners ADR-300, ADR-012, ADR-226,
  ADR-147.
- Move implementation records (~102) to `docs/dev-decisions/`, declared as
  `decisions.sources` id `dev`; the directory does not ship (npm `files` and
  wheel force-include unchanged).
- Shipped `docs/decisions` keeps tool contracts (~194); cross-source
  supersession edges carry source + digest pins.
- Corpus tests and the docs citation sweep follow the split; guidance and
  changelog name it.

## 2. Decision basis

- ADR-305 — shipped decisions are tool contracts; implementation records
  live in a declared repository source.
- ADR-269/270 — source-qualified authority and typed repository decision
  configuration are the mechanism.
- ADR-049 — a moved ruling says so where it is printed; whole-record
  supersession now deletes the loser instead (ADR-305 ruling 3).

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: deletion** | DC01 |
| **1: split** | DC02 |
| **2: guidance** | DC03 |

## 4. Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| DC01 | delete whole-superseded records; winners drop the naming edges/prose; corpus tests follow | — | M | — | Complete | 35db09f3 · test: node --test test/rules.test.mjs test/rules-catalogue.test.mjs test/shipped-decisions.test.mjs test/decisions-index.test.mjs test/decisions.test.mjs test/decision-authority.test.mjs test/decide.test.mjs test/conflicts.test.mjs test/why-graph.test.mjs |
| DC02 | move implementation records to docs/dev-decisions; declare dev source; pin cross-source edges; tests and citation sweep follow | — | L | DC01 | Complete | 4d51db1e · test: node --test test/decide.test.mjs test/decision-authority.test.mjs test/decisions-index.test.mjs test/decisions.test.mjs; rules why dev:ADR-264 answers; npm pack --dry-run lists no dev-decisions file; gate suite fails only baseline test/api.test.mjs |
| DC03 | guidance and changelog name the split; packed install ships contracts only | — | S | DC02 | Complete | test: node --test test/work-release.test.mjs test/decisions-index.test.mjs test/packaging.test.mjs test/shipped-decisions.test.mjs; simt docs commands reports current |

### DC01 — delete whole-superseded records; winners drop the naming edges/prose; corpus tests follow

The four losers — file-length (winner ADR-300), Windows support (ADR-012),
single dependency budget (ADR-226), docs-only pre-push skip (ADR-147) — are
deleted; git history is their archive.
The winners' `simt-supersedes` entries and Status prose naming them are
removed in the same change; a structured edge to a missing target is a
blocking authority error. Tests asserting the old not-accepted set and the
old loser→winner pairs are updated to the new corpus.

**Accept.** `loadDecisions` reports no superseded whole records and no
errors; the authority check has no missing-target findings; the decisions
index regenerates; focused decision/rules tests pass.

### DC02 — move implementation records to docs/dev-decisions; declare dev source; pin cross-source edges; tests and citation sweep follow

Records about the own code — retrieval/knowledge research and qualification,
bench corpus, release pipeline, own suite and repo practices — move to
`docs/dev-decisions/` (criterion: ADR-305 rulings 1–2). `simt.json` declares
`decisions.sources` with id `dev`, dir `docs/dev-decisions`,
historicalCutoff 96. Edges crossing the boundary gain `source` + digest
pins; chains that move together stay same-source. The docs citation sweep
resolves against both sources. npm `files` and pyproject force-include are
unchanged.

**Accept.** `rules why dev:ADR-264` answers in this checkout; `simt check`
has no new blocking decision findings; the shipped index carries only
package rows; the full gate suite passes except the three known baseline
failures; `npm pack --dry-run` lists no dev-decisions file.

### DC03 — guidance and changelog name the split; packed install ships contracts only

Agent guidance and the playbook name the two sources and where a new
decision files; CHANGELOG carries the entry; derived docs regenerate
without drift.

**Accept.** `node bin/simt.mjs docs commands --yes` regenerates without
drift; doc checks pass; the packed-install test still answers
`rules why ADR-001`.