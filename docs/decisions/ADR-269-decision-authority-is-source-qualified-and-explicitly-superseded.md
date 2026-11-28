---
simt-affects: ["src/decisions", "src/commands/rules.mjs", "src/commands/why.mjs", "src/commands/sync.mjs", "src/brief/assemble.mjs", "src/commands/impact.mjs", "src/index/governance-store.mjs", "src/index/why-graph.mjs", "src/mcp/resources.mjs", "src/prbody.mjs", "test/decisions.test.mjs", "docs/plans/0012-repository-decision-authority.md"]
simt-supersedes: []
---
# ADR-269 — decision authority is source-qualified and explicitly superseded

Status: accepted · 2026-11-28

## Context

A repository can already keep local ADRs, but the reader merges package and local
records by bare number. A local `ADR-003` replaces the shipped `ADR-003` in a
`Map`, supersession is resolved inside each corpus before the merge, and rule
citations can therefore acquire an unrelated repository record with the same
number. The behavior is useful as a lookup convenience and invalid as authority:
it loses provenance and cannot express a repository's deliberate exception to a
shipped decision.

ADR-151 requires authority to be a declared partial order whose conflicts remain
visible. ADR-178 permits only repository control material to change repository
policy. This record applies those constraints to decision corpora.

## Rulings

1. **A decision is identified by source and local ID.** The canonical key is
   `<source-id>:ADR-<number>`. `simt` is the reserved implicit package source;
   `repo` is the default repository source. Paths locate records but never identify
   them, and duplicate keys are findings rather than ordering choices.
2. **Package authority is an immutable baseline.** Accepted repository decisions
   add repository policy. They change package policy only through an explicit,
   validated supersession edge. Draft and proposed records remain visible but do
   not alter the effective set.
3. **Supersession is typed and explicit.** Whole-record and ruling-level edges use
   `superseded`, `narrowed` or `withdrawn`. Number order is irrelevant: repository
   `ADR-001` may supersede package `ADR-151`. A bare target inside a record resolves
   in that record's own source.
4. **Cross-source targets are digest-pinned.** A new cross-source edge records the
   target's raw-byte SHA-256 digest. If a package upgrade changes those bytes, the
   override is stale and unresolved; the tool reports the conflict instead of
   applying either policy silently.
5. **Conflicts are results.** Multiple incomparable replacements for one target or
   ruling, cycles, missing targets and ambiguous targets are reported. Recency,
   filename order, source URL, repetition and retrieval score never break a tie.
6. **Bare lookup is compatibility, not authority.** Direct `rules why ADR-NNN`
   remains repository-first only when exactly one repository source has that ID.
   Shipped rule citations are always bound to `simt`; a same-number repository ADR
   cannot become their provenance.
7. **One effective view drives every surface.** CLI, brief, impact, why, checks,
   SQLite and MCP consume the same source-aware catalog and authority graph.
   Historical records remain readable with their replacement chain.
8. **Authority follows current repository evidence.** Working-tree decisions,
   including untracked records, participate in the current basis. Historical
   commit citations remain evidence and never establish current authority.

## Consequences

- Same-number package and repository records can coexist in listings and indexes.
- Repository exceptions are reviewable edges in a new ADR, not silent shadowing.
- Package ADRs are never rewritten or mutated in a consumer repository.
- Cache and index keys include source, profile, configuration and content digest.
- Existing same-source supersession without a digest remains valid legacy input
  with an advisory migration finding.

## Rejected

- **Same-number local shadowing as authority.** It loses source identity and lets a
  filename collision rewrite package provenance.
- **Newest, highest-number or best-ranked wins.** Each invents policy and violates
  ADR-151 and ADR-180.
- **Automatic semantic conflict inference.** The graph reports declared conflicts;
  it does not claim to understand whether two prose rulings are compatible.
- **Rewriting old ADRs during migration.** Supersession is a new record and an
  explicit edge; history is not silently edited.
