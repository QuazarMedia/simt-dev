# Plan 0012 — repository decision authority

Status: **closed** — 12 row(s): 12 Complete · 2026-11-29

## Scope

Give every adopting repository a first-class decision corpus without weakening the
authority of the decisions shipped by simt-dev. A repository may add accepted
decisions, use its own ADR format and template, and explicitly supersede, narrow or
withdraw a package decision or another repository decision. The same effective
corpus must drive `brief`, `impact`, `why`, rule provenance, checks, SQLite and MCP.

The implementation is generic: source identity, parser profiles, templates and
supersession are data. simt-social's numbered ADRs are a compatibility fixture, not
a product-specific branch. Package ADRs remain immutable, MCP remains read-only,
and no ranking signal is allowed to create authority.

This plan does not implement the feature. It records the contract and the bounded
slices that implement it.

## Decision basis

| Existing decision | Constraint this plan preserves |
| --- | --- |
| ADR-013 | New formats are repository-local data profiles, not hardcoded ecosystem branches. |
| ADR-020 | One canonical rule is projected to every agent surface; indexes point at records rather than copying policy. |
| ADR-074 | Decisions remain addressable resources; legacy package URIs keep their meaning. |
| ADR-087 | Index and validation evidence names one working tree. |
| ADR-126 | No MCP tool or resource writes configuration, decisions or indexes. |
| ADR-150 | Typed declarations create graph facts; prose is not silently promoted into authority. |
| ADR-151 | Authority is a declared partial order; conflicts are results; recency never breaks a tie. |
| ADR-178 | Only repository `control` material may change repository policy. |
| ADR-180 | Repetition and retrieval score never establish authority. |
| ADR-205 | Configured paths use canonical containment; executable extensions fail closed. |
| ADR-247 | Governance is materialized during `simt index` and reused only while its basis matches. |
| ADR-248 | Witnesses carry exact paths; historical citations do not establish current authority. |

Two new decision records are required before implementation: one for source
identity and authority, and one for configuration, profiles, templates, indexing
and resource identity. They use the next free ADR numbers at implementation time;
ADR-268 is the highest record when this plan is written.

## Current gap

The present local overlay is a lookup convenience, not an authority system:

- `src/commands/rules.mjs` merges package and local rows by bare `ADR-NNN` with
  `Map.set()`, so a same-number repository row replaces the package row.
- `origins` is keyed by bare ID and cannot represent both records.
- Supersession is resolved inside each corpus before the merge, so a repository
  cannot retire a shipped decision.
- `src/commands/why.mjs`, `brief` and `impact` use a second local-only reader that
  drops status, source, digest and supersession.
- SQLite governance is local-only and keys decision nodes as `decision:ADR-NNN`.
- MCP decision resources read package records only, and `rules_why` passes
  `root=null`.
- `decisions.dir` and `historicalCutoff` exist, but nested configuration is not
  validated, there is no `simt conf`, and custom templates/profiles do not exist.
- Package and repository indexes share one hardcoded renderer and destination.

The upgrade must preserve useful compatibility surfaces while replacing bare-ID
identity at every authority boundary.

## Target model

### 1. Sources and canonical identity

A decision has a canonical key:

```text
<source-id>:ADR-<number>
```

Examples: `simt:ADR-151`, `repo:ADR-001`, `platform:ADR-004`.

| Source | Kind | Authority | Mutability |
| --- | --- | --- | --- |
| `simt` | implicit package | ecosystem baseline | read-only at consumer runtime |
| configured repository source | repository | repository policy | accepted records are immutable; changes supersede them |

Rules:

1. `simt` is reserved and cannot name a repository source.
2. Repository source IDs are unique lowercase slugs matching
   `^[a-z][a-z0-9-]{0,63}$`; `repo` is the default.
3. Local IDs normalize to `ADR-NNN`, with at least three digits. Four-digit and
   larger IDs remain valid.
4. Paths locate records; they do not identify them. Moving a source directory
   changes provenance, not the decision key.
5. A source ID plus local ID is unique. Duplicate files claiming the same key are
   a blocking finding, never a first-file or last-file choice.
6. When simt-dev operates on its own checkout, its package decision directory is
   not also loaded as a duplicate repository source.
7. The internal loader returns a source array. Version one exposes either the
   existing shorthand or `decisions.sources[]`; both compile to that same array.

Bare `ADR-NNN` remains a compatibility lookup, not authoritative cross-source
syntax. Direct CLI lookup is repository-first when exactly one repository source
contains the ID; otherwise it reports ambiguity. A bare supersession target inside
a record means a target in that record's own source. Package rule citations are
always bound to `simt`, regardless of same-number repository records.

### 2. Explicit supersession and effective authority

Structured frontmatter is the authority-bearing form:

```yaml
simt-supersedes:
  - { adr: "ADR-151", source: "simt", digest: "sha256:…", ruling: null, kind: "superseded" }
  - { adr: "ADR-004", ruling: 2, kind: "narrowed" }
```

CLI target syntax is:

```text
[source:]ADR-NNN[:ruling[:kind]]
```

Examples:

```text
simt:ADR-151
simt:ADR-151:2:narrowed
ADR-004:1:withdrawn
```

`source` defaults to the current record's source. `kind` is one of `superseded`,
`narrowed` or `withdrawn`. `ruling: null` means the whole record.

| Edge kind | Whole record | Named ruling |
| --- | --- | --- |
| `superseded` | Target leaves the effective set; replacement is effective. | Target ruling leaves the effective set; other target rulings remain. |
| `narrowed` | Target remains, qualified by the replacement. | Target ruling remains, qualified by the replacement. |
| `withdrawn` | Target leaves the effective set without replacement content. | Target ruling leaves the effective set without replacement content. |

Authority resolution rules:

1. Only accepted records can assert authority. Draft and proposed records remain
   visible, with their pending edges, but do not alter the effective set.
2. An edge must resolve to exactly one existing target. Missing, ambiguous,
   self-referential and cyclic edges are findings.
3. A ruling target must exist in the parsed target record.
4. Number order is irrelevant. Repository ADR-001 may supersede package ADR-151.
5. Multiple incomparable replacements for the same target or ruling produce a
   conflict set. An explicit chain between replacements resolves the order; date,
   filename, source URL and retrieval score do not.
6. A whole-record edge and a partial edge that overlap are a conflict unless an
   explicit chain orders them.
7. A stale target digest makes the override unresolved. The target and replacement
   are reported as conflicted/stale rather than silently applying either policy.
8. Historical records remain readable with their replacement chain. Historical
   commit citations remain evidence, not current authority.

New cross-source edges must pin the target's raw-byte `sha256` digest. `simt decide`
fills it automatically. Existing same-source edges without digests remain valid
legacy declarations and receive an advisory migration finding; they are not
rewritten automatically. New same-source scaffolded edges are pinned as well.

The effective view is a fact object, not a mutated parse tree:

```text
{
  records,
  effective,                 // accepted and currently authoritative
  historical,                // superseded or withdrawn, with replacements
  proposals,                 // draft/proposed records and inactive edges
  conflicts,                 // typed, source-qualified conflict sets
  findings,                  // configuration, parse and graph findings
  basis                      // package/source/config/file digest identity
}
```

### 3. Parser profiles

Two built-in profiles ship:

| Profile | Filename | Heading | Ruling section |
| --- | --- | --- | --- |
| `simt` | `ADR-001-title.md` | `# ADR-001 — Title` | `Rulings` |
| `numbered` | `001-title.md` | `# ADR 001: Title` | `Decision` |

The `numbered` profile reads simt-social's current ADRs unchanged, including
`Status: accepted`, `Date:`, `Decision`, `Consequences`, `Rejected` and
`Exit evidence`. Exit evidence is retained as evidence, not mistaken for a ruling.

A custom profile is a bounded repository-relative JSON data file:

```json
{
  "version": 1,
  "file": { "style": "numbered-dashed" },
  "heading": { "style": "adr-space-colon", "prefix": "ADR" },
  "status": { "label": "Status" },
  "sections": {
    "rulings": ["Decision", "Rulings"],
    "rejected": ["Rejected"],
    "consequences": ["Consequences"]
  }
}
```

Supported styles are closed vocabularies, not arbitrary regular expressions:
`adr-dashed` / `numbered-dashed` for files and `adr-dash` /
`adr-space-colon` for headings. Unknown keys, styles, duplicate IDs and
filename/heading disagreement are findings. The existing summarizer's supported
ruling shapes remain intact; profile section aliases feed that same summarizer.

Profiles never import code, evaluate expressions, glob outside their source, or
execute repository content.

### 4. Configuration and `simt conf`

The existing `decisions` namespace is extended. The shorthand remains the common
form:

```json
{
  "decisions": {
    "dir": "docs/adr",
    "sourceId": "repo",
    "profile": "numbered",
    "template": "docs/templates/adr.md",
    "index": "docs/adr/index.md",
    "historicalCutoff": 0,
    "maxRecordBytes": 262144
  }
}
```

Multiple repository sources use an explicit registry:

```json
{
  "decisions": {
    "sources": [
      {
        "id": "repo",
        "dir": "docs/adr",
        "profile": "numbered",
        "template": "docs/templates/adr.md",
        "historicalCutoff": 0
      },
      {
        "id": "platform",
        "dir": "docs/platform-decisions",
        "profile": "simt"
      }
    ],
    "index": "docs/decisions-index.md",
    "maxRecordBytes": 262144
  }
}
```

`decisions.sources` and the shorthand keys `dir`, `sourceId`, `profile`,
`template` and top-level `historicalCutoff` are mutually exclusive. An explicit
empty `sources: []` means package-only. Omitting both forms preserves detection of
`docs/decisions`, `docs/adr`, `docs/adrs` and `adr`, with an implicit `repo` source
available when `simt decide` needs to create the default directory.

| Key | Default | Meaning |
| --- | --- | --- |
| `dir` | detected, else `docs/decisions` | Repository source directory; existing key. |
| `sourceId` | `repo` | Stable repository source identity. |
| `profile` | `simt` | Built-in profile ID or contained JSON profile path. |
| `template` | built-in scaffold | Contained Markdown template path; `null` restores built-in. |
| `index` | `docs/decisions-index.md` | Generated repository-only index; `null` disables generation. |
| `historicalCutoff` | existing behavior | Legacy frontmatter exemption; existing key. |
| `maxRecordBytes` | `262144` | Per-record read bound; accepted range 1 KiB–1 MiB. |
| `sources` | absent | Explicit repository source registry; package source remains implicit. |

Hard bounds are eight sources, 10,000 records and 64 MiB total decision text.
`includeDrafts` is not configurable: drafts are always visible and never
authoritative.

A new CLI-only command group exposes the typed registry:

```text
simt conf show [key] [--json]
simt conf set <key> <value> [--json] [--yes]
simt conf unset <key> [--yes]
simt conf lint [--json]
```

Examples:

```text
simt conf show decisions
simt conf set decisions.dir docs/adr
simt conf set decisions.profile numbered
simt conf set decisions.template docs/templates/adr.md
simt conf set decisions.index docs/adr/index.md
simt conf set decisions.sources '[{"id":"repo","dir":"docs/adr","profile":"numbered"}]' --json --yes
simt conf unset decisions.template --yes
simt conf lint
```

`conf` defaults to `conf show`. `set` and `unset` print a manifest diff and require
`--yes`; they reuse `readManifest`, `manifestText`, `writeManifest`, the write-mode
preview, journaling and `undo`. They do not introduce a second configuration
writer. Unknown keys and malformed typed values are refused. Structured values use
JSON; there is no interactive editor and no MCP write tool.

Nested `decisions` keys are validated. Unknown non-`x-` keys are blocking because a
misspelled authority setting must not become a silent default. Invalid repository
configuration fails closed for repository authority while leaving the package
baseline readable with an explicit configuration finding.

### 5. Custom decision templates

`decisions.template` names a contained `.md` file. Templates are text data with a
small placeholder grammar:

```text
{{frontmatter}}  {{id}}  {{title}}  {{status}}  {{date}}  {{source}}
```

- `{{frontmatter}}` emits the generated `simt-affects` and `simt-supersedes`
  block. If absent, the block is prepended, allowing body-only custom templates;
  a template that already contains frontmatter must use the placeholder instead.
- `{{id}}` and `{{title}}` are required so the profile can parse the scaffold.
- `{{status}}`, `{{date}}` and `{{source}}` are optional.
- Unknown placeholders, duplicate `{{frontmatter}}`, control characters in values,
  unresolved supersession targets and invalid profile/template combinations fail
  before any write.
- Values are escaped for their YAML or Markdown position. There are no includes,
  loops, expressions, partials or executable hooks.
- `simt decide --source <id>` selects the source and allocates the next number in
  that source. Package sources cannot be scaffolded.
- Dry-run, `--yes`, exclusive creation with `flag: 'wx'`, retry-on-collision,
  journaling and `undo` remain unchanged.

`compare`/learn may render a noncanonical `ADR-DRAFT-NNN` preview through the same
renderer, but it never writes or grants the draft authority.

### 6. One catalog, one effective view, one index basis

Introduce a shared source-aware catalog under `src/decisions/`:

- `source.mjs` resolves and validates package/repository sources and config.
- `profile.mjs` loads built-in and custom data profiles.
- `catalog.mjs` discovers, bounds, parses, hashes and caches records.
- `authority.mjs` resolves supersession, effective state, proposals and conflicts.
- `template.mjs` validates and renders scaffolds.

`src/commands/why.mjs::decisionRecords()` becomes a compatibility wrapper over the
catalog rather than a second reader. `rules`, `why`, `brief`, `impact`, `check`,
`doctor`, PR-body generation and MCP all consume the same fact functions.

Each record stores at least:

```text
key, source, localId, path, digest, profile, status, accepted, effective,
title, summary, affects, supersedes, supersededBy, partial, conflicts, bytes
```

SQLite schema version 8 adds a canonical decision catalog and FTS projection:

```text
decision_sources(source_id, kind, path, profile, authority, config_digest)
decision_records(key, source_id, local_id, path, digest, status, accepted,
                 effective, title, summary, affects_json, props)
decision_edges(src_key, kind, dst_key, ruling, target_digest, props)
decision_conflicts(id, kind, detail, keys_json, blocking)
decision_fts(key UNINDEXED, source UNINDEXED, status UNINDEXED,
             authority UNINDEXED, title, body, affects)
```

`governance_nodes` and `governance_edges` remain the path/command witness
projection, but decision keys become source-qualified and carry source,
authority, effective state and conflict metadata. They are rebuilt atomically from
the same catalog; they are not a second parser or authority store.

The governance basis gains a version bump and includes:

- simt-dev package version plus package decision-file signatures;
- resolved source IDs, canonical directories, profiles and config digest;
- repository decision filenames, sizes, content digests and missing/unreadable
  state;
- record, source and total-byte bounds;
- existing file, command, stack and policy signatures.

Local decision authority is read from the working tree, including untracked ADRs.
`simt index` materializes that same working-tree view. The code graph may still use
Git blobs, but any staged, unstaged or untracked decision change invalidates the
warm governance basis. Read-only commands may reuse a valid cache but do not write
it; `simt index` owns persistence. Long-lived MCP processes may keep an in-memory
cache keyed by the same basis.

Configured decision files receive decision metadata in the main index regardless
of path spelling. `brief` priors use that metadata instead of assuming every
decision lives under `docs/decisions`. Package records are searchable through
`decision_fts` even though they are not blobs in the consumer repository.

Schema migration is ordered 7 → 8. A newer canonical database keeps the existing
sidecar behavior. A stale or absent decision catalog falls back to the live shared
loader; it never serves bare-ID governance as if it were current.

### 7. Retrieval and command surfaces

| Surface | Required behavior |
| --- | --- |
| `rules why ADR-NNN` | Preserve repository-first bare lookup when unambiguous; report lookup provenance and collisions. |
| `rules why source:ADR-NNN` | Resolve exactly one source-qualified record and its effective replacement chain. |
| `rules why <rule-id>` | Bind each shipped citation to `simt`; show repository replacements without attaching an unrelated same-number local ADR. |
| `rules decisions` | List package and repository records, including same-number rows; retain `origin: repo\|package` and add `key`, `source`, `effective` and `conflicts`. |
| `rules decisions --yes` | In simt-dev, regenerate the package index byte-for-byte. In a consumer, write the configured repository-only index. |
| `why` | Return effective source-qualified decisions for path, command, diff, directory and symbol queries; show conflicts and historical replacements with their basis. |
| `brief` | Select direct `simt-affects` witnesses first, then task-relevant effective decisions from `decision_fts`; label proposals separately and respect packet budget. |
| `impact` | Add source-qualified governance rows and a typed decision-conflict result without changing existing section names. |
| `decide lint` | Parse every configured source and report config, identity, profile, target, digest, cycle and conflict findings. |
| `check` | Block on malformed authority configuration, duplicate keys, missing/ambiguous targets, cycles, digest drift and unresolved authority conflicts. |
| `doctor` | Explain resolved sources, paths, profiles, cache basis and findings; never guess which conflicting decision should win. |
| `pr-body` | Report changed repository decisions by canonical key, source and effective state. |
| MCP tools | Consume the same `impact`, `doctor`, `rules_why`, `why` and brief facts with an optional repository root where the protocol permits it. |
| MCP resources | List package and repository decisions; keep reads read-only and source-aware. |

`brief --json` gains an additive `decisions` array with at least `key`, `source`,
`status`, `effective`, `relevance`, `witness` and `conflicts`. Existing envelope
fields remain. `impact` governance rows gain additive source/effective fields and
a top-level conflict list. MCP output schemas document the same additions.

Relevance ranking only orders returned decisions. Direct path/command evidence and
the effective-authority graph decide what governs; task-text similarity cannot
promote a historical, draft or conflicted record.

The repository index renderer is separate from `renderDecisionsIndex()`:

```text
Source | ADR | Decision | Status | Effective | Supersedes
```

It lists repository sources only and links to canonical files relative to the
configured index path. Package policy is referenced by key/resource URI, not
copied, preserving ADR-020. The existing package renderer, columns, links and bytes
do not change.

### 8. MCP resource identity

Add a second decision resource template:

```text
simt://decisions/{source}/{adr}
```

Examples:

```text
simt://decisions/simt/ADR-151
simt://decisions/repo/ADR-001
simt://decisions/platform/ADR-004
```

Legacy `simt://decisions/ADR-151` remains package-bound. URI parsing accepts
exactly one source segment and one ADR segment, rejects empty, encoded traversal,
extra segments and unknown sources, and retains the existing revision-correct
missing-resource errors. Resource frontmatter reports canonical key, source,
authority, status, effective state, digest and conflicts.

`rules_why` gains an optional root and source-qualified `what` syntax. Resources
continue to use the server's repository root; no resource or tool writes.

### 9. Agent-facing behavior

Add one canonical `rules/work/decisions.md` rule, projected to every existing
agent surface. It instructs agents to:

1. run `brief` or `why` before changing governed areas;
2. treat accepted repository decisions as repository policy and package decisions
   as the baseline;
3. follow explicit supersession chains, never same-number shadowing;
4. cite `source:ADR-NNN` when provenance matters;
5. surface conflicts instead of choosing by recency or retrieval rank;
6. use `simt decide` for a new decision and `simt conf` for source/profile/template
   configuration;
7. keep runbooks operational; a runbook is not a substitute for an ADR.

Update the `simt-commands` skill and generated command reference in the same
slice. The rule cites the actual ADRs filed by RA01.

### 10. Findings, security and compatibility

Blocking findings:

```text
decision-config-invalid
decision-source-escape
decision-profile-invalid
decision-template-invalid
decision-id-mismatch
decision-duplicate-key
decision-target-missing
decision-target-ambiguous
decision-target-digest-missing
decision-target-drift
decision-ruling-missing
decision-supersession-cycle
decision-authority-conflict
decision-read-bound-exceeded
```

Advisory findings include unpinned legacy same-source targets, unresolved
`simt-affects` tokens, proposals awaiting acceptance and a stale generated local
index. `doctor --fix` may regenerate a configured index but never edits an ADR,
chooses a conflict winner or changes authority configuration.

Security requirements:

- Resolve `dir`, `template`, `profile` and `index` through the shared canonical
  `realpath` containment helper, including nearest-existing-ancestor handling for
  paths that do not exist yet.
- Refuse absolute paths, parent escape, symlink escape, unreadable paths and
  non-Markdown decision/template files before reading content.
- Profiles are JSON data only. Templates are Markdown data only. Neither can
  import or execute code.
- Bound every read and the total corpus before parsing or indexing.
- Source-aware redaction applies package-internal path redaction only to package
  records; legitimate repository paths are not scrubbed from repository ADRs.
- A malformed authority-bearing manifest never falls back to auto-detection as if
  the invalid configuration were absent.
- No network access, runtime dependency, MCP mutation or new trust-execution path.

Compatibility and migration:

- Existing `decisions.dir` and `historicalCutoff` keep their meanings.
- Existing detected directories and four-digit IDs keep working.
- Direct bare `rules why ADR-NNN` remains repository-first when unambiguous.
- `rules decisions` intentionally begins showing both same-number package and
  repository rows; the old overwrite was a provenance defect.
- Shipped rule citations intentionally stop attaching same-number repository ADRs.
- Existing same-source bare supersession remains valid; no ADR is rewritten.
- Existing local ADRs do not gain package override authority without an explicit
  edge.
- Package `docs/decisions-index.md` remains byte-compatible.
- JSON outputs gain fields; existing fields and section names remain.
- Cache format and SQLite schema version invalidate old decision data honestly.
- Read-only commands do not create or update decision cache files.

## Tracker

| id | state | slice | depends | evidence |
| --- | --- | --- | --- | --- |
| RA01 | Complete | File authority, migration and resource-identity ADRs | none | pending — d14f1cf3 · test: node --test test/decisions-index.test.mjs test/decisions.test.mjs |
| RA02 | Complete | Typed decision configuration and canonical source resolver | RA01 | pending — 3827b5bb · test: node --test test/decisions-config.test.mjs test/decisions.test.mjs test/manifest-config.test.mjs test/manifest-schema.test.mjs |
| RA03 | Complete | `simt conf` show, set, unset and lint | RA02 | pending — ca7e3490 · test: node --test test/conf.test.mjs test/decisions-config.test.mjs test/decisions.test.mjs test/manifest-config.test.mjs test/manifest-schema.test.mjs |
| RA04 | Complete | Source-qualified identity, parser profiles and shared catalog | RA02 | pending — 7da655d3 · test: node --test test/decision-catalog.test.mjs test/decisions.test.mjs test/decisions-index.test.mjs test/why.test.mjs test/why-precision.test.mjs test/decide.test.mjs test/rules.test.mjs |
| RA05 | Complete | Effective-authority graph, digest pinning and lint | RA04 | pending — 57b08b46 · test: node --test test/decision-authority.test.mjs test/decide.test.mjs test/decisions-index.test.mjs test/surfaces.test.mjs test/manifest-config.test.mjs |
| RA06 | Complete | Custom templates and source-aware scaffolding | RA04 | pending — 263094c912574c5e46cb110e7bab8599e7183c64 · test: node --test test/decide.test.mjs test/decisions.test.mjs test/decisions-config.test.mjs test/decision-catalog.test.mjs test/compare2.test.mjs test/undo.test.mjs |
| RA07 | Complete | SQLite decision catalog, FTS and incremental invalidation | RA05 | pending — 1f554f1f · test: node --test --test-concurrency=4 --test-reporter=tap test/*.test.mjs |
| RA08 | Complete | Rule/why CLI surfaces and repository index generation | RA05, RA07 | pending — b4351f35f2797b7fc72acb65468110b427ef0089 · test: node --test --test-concurrency=4 --test-reporter=tap test/*.test.mjs |
| RA09 | Complete | Decision-aware brief and impact facts | RA07, RA08 | pending — 5efd583c · test: node --test test/decision-brief-impact.test.mjs test/decision-authority.test.mjs test/brief.test.mjs test/impact.test.mjs test/mcp.test.mjs |
| RA10 | Complete | Check, doctor, PR-body and projected agent guidance | RA05, RA08 | pending — 64f3b271 · test: node --test test/decision-diagnostics.test.mjs test/work-profiles.test.mjs test/doctor.test.mjs test/prbody.test.mjs test/explain.test.mjs |
| RA11 | Complete | Read-only MCP tools and source-qualified resources | RA07, RA08 | pending — 9fc78129 · test: node --test test/decision-mcp.test.mjs test/mcp.test.mjs test/resources.test.mjs |
| RA12 | Complete | Documentation, compatibility fixtures and full validation | RA03, RA06, RA09, RA10, RA11 | pending — 030de8fc · test: isolated node --test --test-concurrency=4 test/*.test.mjs (3239/3240 pass; repo-identity local git.config baseline) |

## RA01 — file the authority decisions

Create the next two free ADRs. The first declares source-qualified identity,
repository authority, explicit supersession, conflict semantics and digest-pinned
cross-source targets. The second declares configuration, data-only profiles and
templates, repository index separation, SQLite basis and MCP URI compatibility.
Both cite the existing constraints above and explicitly reject newest-wins and
same-number authority.

Acceptance: `graph lint` passes; regenerating the package decision index changes
only the two new ADR rows and preserves every existing row and renderer byte; no
existing ruling is rewritten in place.

## RA02 — typed configuration and source resolution

Implement `src/decisions/source.mjs`; extend `src/manifest/schema.mjs`,
`src/decisions/dir.mjs` and manifest unknown-key handling. Compile shorthand and
`decisions.sources[]` into one validated source list with the implicit package
source. Add canonical containment, bounds, profile/template/index validation and
fail-closed errors.

Acceptance: existing `notes/adr`, detected `docs/adr` and cutoff tests pass;
malformed nested keys, duplicate/reserved source IDs, path escape, symlink escape,
invalid profile paths and shorthand/registry mixing have focused tests.

## RA03 — `simt conf`

Add `src/commands/conf.mjs`, registry handlers, spec rows, help/completions and
JSON/text renderers. Implement typed show/set/unset/lint over the existing manifest
writer and journal. Keep all writes CLI-only and dry-run by default.

Acceptance: show reports value, origin and resolved source facts; set/unset preview
then apply idempotently; unknown keys and malformed values write nothing; `undo`
restores the manifest; MCP exposes no configuration writer.

## RA04 — source identity, profiles and shared catalog

Implement `src/decisions/profile.mjs` and `src/decisions/catalog.mjs`. Extend
frontmatter with optional `source` and `digest`, remove numeric-order assumptions,
and normalize all records to canonical keys. Replace the local-only
`decisionRecords()` implementation with a compatibility wrapper. Make citations
and redaction source-aware.

Acceptance: simt and numbered profiles parse equivalent fixtures; simt-social-style
`001-*.md` records load unchanged; same-number package/repository records coexist;
bare same-source targets still resolve; duplicate keys, heading mismatch and
four-digit IDs have focused tests.

## RA05 — effective authority and lint

Implement `src/decisions/authority.mjs`. Resolve whole-record and ruling-level
edges, proposals, replacement chains, digest drift, cycles and conflict sets.
Update `src/memory/decide.mjs` lint and `src/commands/sync.mjs` to consume the
shared findings. Preserve historical prose parsing as legacy evidence without
allowing it to bypass structured authority after the cutoff.

Acceptance: repository ADR-001 supersedes package ADR-151 regardless of number;
partial supersession leaves other rulings effective; narrowed/withdrawn semantics
match the contract; draft edges are inactive; incomparable replacements, cycles,
missing targets/rulings and digest drift are reported without a winner.

## RA06 — templates and scaffolding

Implement `src/decisions/template.mjs`; wire `--source`, configured profile and
template through `src/memory/decide.mjs` and `src/commands/decide.mjs`. Pin target
digests during scaffold creation. Reuse the renderer for read-only compare/learn
draft previews.

Acceptance: built-in and custom templates produce parseable records; missing or
unknown placeholders fail before write; dry-run and apply agree; exclusive
creation, collision retry, journal and undo remain intact; package sources cannot
be scaffolded.

## RA07 — SQLite catalog and invalidation

Add schema 8 migration and `src/index/decision-store.mjs`. Persist canonical
records, effective state, edges, conflicts and FTS. Update `src/index/store.mjs`,
`governance-store.mjs`, `governance-persist.mjs`, `why-graph.mjs` and
`src/brief/kind.mjs` to use source-aware metadata and the new basis. Separate cache
persistence from read-only queries.

Acceptance: warm and cold governance return identical source-qualified facts;
source/profile/config/package/file edits invalidate correctly; staged, unstaged
and untracked ADRs are observed; unchanged blobs are reused; schema 7 migrates;
newer databases keep sidecar behavior; no read-only command writes a cache.

## RA08 — rule and why surfaces

Update `src/commands/rules.mjs`, `src/commands/why.mjs`, `src/decisions/index.mjs`
and `src/decisions/index-doc.mjs`. Add source-qualified lookup, source-bound rule
citations, both-origin listings, conflict/effective fields and a separate
repository index renderer. Preserve package index bytes.

Acceptance: direct bare lookup keeps its compatibility behavior; source-qualified
lookup is exact; same-number rows both appear; the legacy `origins` map remains
bare-ID repository-first while a new `byKey` map represents every source; package
rule provenance cannot be hijacked; text and JSON replacement facts agree;
configured local index paths and links work; package index fixture stays
byte-for-byte equal.

## RA09 — brief and impact

Add a shared decision selector, replace direct local-reader use in
`src/brief/assemble.mjs` and `src/commands/impact.mjs`, and expose additive JSON
facts. Use direct governance first, then bounded FTS relevance. Keep drafts and
conflicts visibly separate from effective policy.

Acceptance: path and task-only briefs return relevant package/repository decisions;
superseded records appear only as history; conflicts are explicit; packet budgets
hold; impact governance keeps existing section names; CLI and shared MCP fact
functions return identical decisions.

## RA10 — checks, diagnostics and agent guidance

Finish `check`, `doctor`, `decide lint`, `pr-body` and generated projection work.
Add `rules/work/decisions.md`, update the `simt-commands` skill and command spec,
and map every finding to a stable code and remedy. `doctor --fix` only performs
safe, configured regeneration.

Acceptance: blocking findings fail `check`; advisories remain visible; doctor
explains source/config/cache provenance; PR-body rows use canonical keys; every
agent surface receives the same decision rule; no diagnostic rewrites policy.

## RA11 — MCP parity

Update `src/mcp/resources.mjs`, `src/mcp/tools-read.mjs`, schemas and tests. Add
source-qualified resource templates, repository listing/reading, optional tool
root and additive result fields. Preserve legacy package URIs and read-only
capabilities.

Acceptance: legacy and new URIs resolve correctly; traversal, extra segments and
unknown sources are refused; `rules_why` is repository-aware; tool/resource facts
match CLI; no MCP path writes configuration, decisions, indexes or caches.

## RA12 — documentation and full validation

Add `docs/reference/decisions.md`; update manifest, MCP, retrieval and command
references, templates, fixtures and changelog-facing command docs. Regenerate
tool-owned projections and the package decision index. Run focused tests, graph
lint, `simt check`, package dry run and the full suite from an isolated checkout
with no sibling repositories.

Acceptance: all new commands and config keys are documented; package contents
include every runtime profile/template/module; no fixture depends on simt-social
being present; clean-HEAD baseline failures are distinguished from regressions;
performance budgets below hold.

## Validation

Record actual commands, exit codes and counts here as slices complete. No evidence
is claimed by this queued plan.

```text
node bin/simt.mjs plan status
node bin/simt.mjs plan labels
node bin/simt.mjs graph lint
node --test test/decisions.test.mjs test/decide.test.mjs test/manifest-config.test.mjs
node --test test/rules.test.mjs test/why-precision.test.mjs test/impact.test.mjs
node --test test/index.test.mjs test/brief.test.mjs test/mcp.test.mjs test/resources.test.mjs
node bin/simt.mjs check
npm pack --dry-run
npm run test:all
```

Required performance evidence:

- warm `brief` and `why` add no more than 50 ms p95 over the clean-HEAD baseline on
  the simt-dev corpus;
- cold catalog load stays within the existing prompt-hook budget and never reads
  more than the configured bounds;
- `simt index` reuses unchanged blobs and reparses only changed decision records
  plus records affected by a source/profile/config change;
- package-only repositories without local decisions retain baseline query cost.

## Rejected alternatives

- **Same-number local shadowing as authority.** It loses source identity and lets a
  filename collision rewrite package provenance.
- **Newest, highest-number or best-ranked wins.** Each invents policy and violates
  ADR-151/ADR-180.
- **A hardcoded simt-social parser.** It does not scale to the next repository and
  turns content conventions into engine branches.
- **Executable templates or parser plugins.** A clone must not gain code execution
  by changing a decision path.
- **One combined package/repository generated index.** It copies package policy
  into repositories and breaks the existing byte-stable package artifact.
- **Automatic semantic conflict inference.** Version one reports declared graph
  conflicts; it does not claim to understand whether two prose rulings are
  compatible.
- **MCP configuration or ADR writers.** They would violate ADR-126 and move human
  review into a model-controlled tool call.
- **Rewriting existing ADRs during migration.** Supersession is a new record and an
  explicit edge; history is not silently edited.
