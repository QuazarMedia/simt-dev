---
simt-affects: ["src/decisions/authority.mjs", "test/decision-authority.test.mjs"]
---
# ADR-310 — a package decision never supersedes a repository decision

Status: accepted · 2026-12-10

## Context

The package ships a baseline of decisions and a repository adds its own beside
it. A repository decision may supersede a package one through an explicit,
digest-pinned edge, because the repository is the one that runs the code and
answers for its choices. Nothing stopped the reverse: a package record that named
a repository record as its target. That edge cannot be written by a consumer, but
a package upgrade would ship it, and the upgrade would then reverse a ruling the
repository had made, silently and without anyone in that repository deciding it.

## Ruling

1. **Authority flows one way.** Only a repository decision supersedes, narrows or
   withdraws a package decision. A package decision never does that to a
   repository decision, whatever its number, date or digest pin.
2. **The edge is rejected, not applied.** An edge from a package record to a
   repository record is invalid and reported as the blocking finding
   `decision-authority-package-over-repository`. The repository decision stays
   effective and the package record keeps its own standing.
3. **A repository-to-repository or package-to-package edge is unchanged.** This
   rules on the direction across the two sources only; same-source supersession
   and the digest pin a repository places on a package target are as they were.

## Consequences

- `simt check` fails on a package record that targets a repository record, so
  the defect is found where the package is built, not in a consumer.
- A repository that disagrees with a package ruling writes its own record and
  pins the package record; it does not wait for the package to change.
