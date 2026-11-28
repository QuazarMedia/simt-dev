---
simt-affects: ["src/decisions", "src/manifest/schema.mjs", "src/commands/conf.mjs", "src/commands/decide.mjs", "src/commands/index.mjs", "src/commands/spec.mjs", "src/decisions/index-doc.mjs", "src/index/persist.mjs", "src/projection/manifest.mjs", "src/mcp/resources.mjs", "src/mcp/tools-read.mjs", "test/manifest-config.test.mjs", "docs/plans/0012-repository-decision-authority.md"]
simt-supersedes: []
---
# ADR-270 — repository decision configuration is typed data

Status: accepted · 2026-11-28

## Context

Repository decisions need configuration that can name a local directory, a
non-SIMT ADR format, a custom scaffold and a generated index. The existing
`decisions.dir` and `historicalCutoff` keys are under-validated, no configuration
command exists, and the only parser assumes `ADR-NNN-title.md` plus SIMT section
names. A repository such as simt-social uses `001-title.md`, `# ADR 001: Title`
and a `Decision` section, so hardcoding another filename branch would not scale.

ADR-013 requires local formats to be data profiles. ADR-205 requires canonical
containment and fail-closed trust configuration. ADR-074 and ADR-126 require
stable resource identity and a read-only MCP surface. This record defines the
configuration and persistence contract that follows from those constraints.

## Rulings

1. **Extend the existing `decisions` namespace.** The shorthand `dir`, `sourceId`,
   `profile`, `template`, `index`, `historicalCutoff` and `maxRecordBytes` compiles
   to one source registry. `decisions.sources[]` is the explicit multi-source form;
   shorthand and registry forms are mutually exclusive. The implicit package
   source is always `simt`.
2. **`simt conf` is the typed CLI configuration surface.** `show`, `set`, `unset`
   and `lint` use the existing manifest reader, serializer, writer, preview,
   journal and undo. Writes are dry-run by default and require `--yes`. MCP exposes
   no configuration writer.
3. **Parser profiles are bounded data.** Built-in `simt` and `numbered` profiles
   cover SIMT and numbered ADR conventions. Custom profiles are contained JSON
   with closed filename, heading and section vocabularies; they cannot execute
   code or supply arbitrary expressions.
4. **Templates are bounded Markdown data.** Placeholders are limited to
   `{{frontmatter}}`, `{{id}}`, `{{title}}`, `{{status}}`, `{{date}}` and
   `{{source}}`. Generated frontmatter remains machine-readable, unknown
   placeholders fail before writing, and exclusive creation, journaling and undo
   are unchanged.
5. **Authority configuration fails closed.** Directories, profiles, templates and
   index paths use canonical `realpath` containment. Reads and total corpus size
   are bounded. Unknown non-extension keys, malformed values and unreadable policy
   are findings; auto-detection never substitutes for an invalid declaration.
6. **SQLite stores source-aware facts.** Schema version 8 adds decision sources,
   records, edges, conflicts and FTS. The governance basis includes package,
   source, profile, configuration and content digests. Read-only queries reuse a
   valid cache but do not write it; `simt index` owns persistence.
7. **Generated indexes stay separate.** The package decision index renderer and
   its bytes remain stable. A configurable repository-only index points at local
   records and does not copy package policy into the repository.
8. **MCP resources are source-qualified and read-only.**
   `simt://decisions/{source}/{adr}` addresses package and repository records;
   legacy `simt://decisions/ADR-NNN` remains package-bound. URI validation rejects
   traversal, extra segments and unknown sources.

## Consequences

- Repositories can adopt numbered or custom ADR conventions without an engine
  branch or runtime dependency.
- `simt conf` becomes the single writer for typed decision configuration.
- Package and repository indexes have independent renderers and destinations.
- Existing `decisions.dir`, `historicalCutoff`, detected directories and bare
  same-source supersession remain compatible.
- Cache format and SQLite schema version invalidate old source-poor data honestly.

## Rejected

- **Executable templates or parser plugins.** A clone must not gain code execution
  by changing a decision path.
- **A hardcoded simt-social parser.** It does not scale to the next repository and
  turns content conventions into engine branches.
- **One combined package/repository generated index.** It copies package policy
  into repositories and breaks the byte-stable package artifact.
- **A second configuration writer.** `simt conf` must reuse the manifest and
  journal contracts rather than inventing another persistence path.
- **MCP configuration or ADR writers.** They would violate ADR-126 and move human
  review into a model-controlled tool call.
