---
simt-affects: ["src/commands/slice-shared.mjs", "rules/mdc/slice-commit.mdc", ".agents/skills/release-process/SKILL.md", "test/slice-finish.test.mjs"]
simt-supersedes: [{ adr: "ADR-230", ruling: 2, kind: "superseded" }]
---

# ADR-301 — The attribution trailer names SIMT Dev <dev@simt.app>

Status: accepted · 2026-12-08 · supersedes ADR-230 ruling 2

## Context

ADR-230 ruling 2 pinned the attribution trailer as text:
`Co-Authored-By: Simt Dev <noreply@simt.space>` is always last. That ruling settled
the *shape* of the message — the attribution is the last trailer, trailers are ASCII
grammar `git log --grep` can find — and the shape is not in question. What moves is
the identity: the contact address for agent-authored commits is now `dev@simt.app`,
and the name is styled SIMT Dev. The old address is retired for new commits.

The identity is not free text on one surface. The `CO_AUTHOR` constant stamps every
`slice finish` and squash commit, the `slice-commit` rule shows it to every adopting
repository, and the release-process skill names it on the release commit. A change to
it is a change to all three at once, which is why it gets a record and not an edit.

## Rulings

1. **The attribution trailer is `Co-Authored-By: SIMT Dev <dev@simt.app>`, and it is
   always last.** ADR-230 ruling 2's placement and grammar stand: `Refs:` above it,
   attribution last, ASCII, where `git log --grep` finds it. Only the identity moves.
2. **One identity, one change across its surfaces.** The `CO_AUTHOR` constant, the
   `slice-commit` rule's trailer example, and the release-process skill name the same
   string. A record that moves the identity moves every surface that quotes it, in the
   same commit.
3. **The rule binds forward only.** Historical commits keep the trailer they carry
   (ADR-230 ruling 4), and frozen corpora — CHANGELOG history, bench data, research
   evidence — are not rewritten. `git log --grep` against the old identity still
   answers for commits made before this record.

## Consequences

- `slice finish` and release commits carry the new trailer from this change on; a
  repository that adopts the package inherits it on its next render.
- A repository mid-migration shows both identities in history — the expected state
  ADR-230 already named for the format change, now for the identity.
- ADR-230 stays accepted: rulings 1, 3 and 4 are untouched, and only ruling 2's quoted
  string is superseded. The shape of the message remains governed by ADR-230; moving
  the shape again is a new record, not an edit to this one.
