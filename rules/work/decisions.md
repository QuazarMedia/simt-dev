---
simt-id: work/decisions
simt-title: Decision authority
simt-applies: always
simt-priority: convention
---

# Decision authority

Where a decision cites a record, run `simt rules why <source:ADR-NNN>` to read it
along with its effective status and replacement chain (ADR-269, ADR-270).

## Reading and citing authority

- Run `simt brief "<task>"` or `simt why <path>` before changing governed areas.
- Treat accepted repository decisions as repository policy and `simt` package decisions
  as the ecosystem baseline.
- Follow explicit supersession chains (`simt-supersedes`); never rely on same-number
  shadowing, file order, or recency.
- Cite `<source>:ADR-NNN` when provenance matters: `simt` for a package decision,
  and the id `simt conf show decisions` lists for one of this repository's own.
- Surface authority conflicts instead of choosing a winner by recency or retrieval rank.

## Authoring and configuring

- Use `simt decide "<title>" --yes` to scaffold a new decision record and `simt conf`
  to configure decision sources, parser profiles, templates, or generated indexes.
- Keep runbooks operational; a runbook is not a substitute for an ADR.
