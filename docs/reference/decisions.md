# Repository Decision Authority

`simt-dev` gives every adopting repository a first-class decision corpus alongside the
shipped `simt` package baseline (ADR-269, ADR-270).

## Canonical identity

Every decision has a canonical key:

```text
<source-id>:ADR-<number>
```

- `simt` is the reserved implicit package source (`simt:ADR-151`). It is an immutable
  baseline at consumer runtime.
- Repository sources use lowercase slugs matching `^[a-z][a-z0-9-]{0,63}$`, with `repo`
  as the default (`repo:ADR-001`).
- Duplicate keys within a source are blocking findings (`decision-duplicate-key`).
- Bare `ADR-NNN` lookup in `simt rules why ADR-NNN` is repository-first only when
  unambiguous; shipped rule citations remain bound to `simt`.

## Explicit supersession and conflicts

Structured frontmatter declares authority edges:

```yaml
simt-supersedes:
  - { adr: "ADR-151", source: "simt", digest: "sha256:...", ruling: null, kind: "superseded" }
  - { adr: "ADR-004", ruling: 2, kind: "narrowed" }
```

- `kind` is `superseded`, `narrowed`, or `withdrawn`.
- Cross-source targets must pin the target record's raw-byte `sha256` digest; `simt decide`
  fills it automatically.
- Only accepted records assert authority; draft and proposed records remain visible as
  proposals without altering the effective set.
- Multiple incomparable replacements, cycles, missing targets, and stale digests produce
  explicit conflict findings rather than choosing a winner by number, recency, or rank.
- A status line that states a ruling was superseded, narrowed or withdrawn must name the
  record that did it. A claim with no target is `decision-authority-missing-target` and is
  blocking in every source, not only in the package (`ADR-307`).
- A shipped record (`docs/decisions/`) may name only a record the package ships. A consumer has
  the tarball and not `docs/dev-decisions/`, so a citation of a development record is a
  citation the consumer cannot follow; the shipped set is the set a shipped record may cite.

## Parser profiles and custom templates

- Built-in profiles: `simt` (`ADR-001-title.md`, `# ADR-001 — Title`, `Rulings`) and
  `numbered` (`001-title.md`, `# ADR 001: Title`, `Decision`).
- Custom profiles are bounded JSON files with closed filename (`adr-dashed`,
  `numbered-dashed`) and heading (`adr-dash`, `adr-space-colon`) vocabularies.
- Custom templates (`decisions.template`) are Markdown files using only
  `{{frontmatter}}`, `{{id}}`, `{{title}}`, `{{status}}`, `{{date}}`, and `{{source}}`.

## Configuration (`simt conf`)

Configure `decisions` in `simt.json` via `simt conf`:

```text
simt conf show [key] [--json]
simt conf set <key> <value> [--json] [--yes]
simt conf unset <key> [--yes]
simt conf lint [--json]
```

See [manifest.md](manifest.md) for the `decisions.*` and `decisions.sources[]` keys.

## Indexing, retrieval, and MCP

- SQLite schema 8 stores `decision_sources`, `decision_records`, `decision_edges`,
  `decision_conflicts`, and `decision_fts`. Working-tree decision edits invalidate the
  governance basis; `simt index` persists updates while read-only commands never write.
- `simt brief`, `simt impact`, `simt why`, `simt pr-body`, `simt check`, and `simt doctor`
  consume the same effective authority graph.
- MCP exposes read-only resources `simt://decisions/{adr}` (package-bound) and
  `simt://decisions/{source}/{adr}` (source-qualified), plus repository-aware `rules_why`.
