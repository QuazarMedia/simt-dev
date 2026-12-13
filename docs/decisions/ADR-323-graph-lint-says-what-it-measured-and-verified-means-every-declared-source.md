---
simt-affects: ["src/graph/load.mjs", "src/graph/shape.mjs", "src/graph/sources.mjs", "src/graph/speccheck.mjs", "src/commands/graph.mjs", "src/commands/spec.mjs", "src/commands/help.mjs", "src/text/frontmatter.mjs", "src/graph/spec.mjs", "src/projection/disclosure.mjs", "test/graph-shape.test.mjs", "test/graph-verified.test.mjs", "test/frontmatter-yaml.test.mjs"]
simt-supersedes: []
---

# ADR-323 — `graph lint` says what it measured, and `verified` means every declared source

Status: accepted · 2026-12-13

## Context

`simt graph lint` is what a repository wires to its `lint` gate when it keeps a skill
registry. Three of its answers were not supported by the repository's state.

- A registry that was not shaped like one (`{}`, `[]`, `{"version":2}`, `null`) crashed the
  text report with the engine's own `TypeError`, exit 1, and a remedy that sent the reader to
  `--help`. `--json` gave the registry exit code for three of the four and crashed on `null`.
- `verified` was true whenever any repository the registry names existed in the workspace.
  The same registry and the same bodies printed "byte counts checked" in a checkout called
  `simt-dev` and "NOT checked" in one called `checkout`, with exit 0 in both. In the
  registry this repository ships, eight of ten declared sources were never measured on any
  machine and the report still ended in `OK`.
- The workspace a manifest declares was read from the working directory, so the same
  repository answered differently from a subdirectory.
- A skill's frontmatter was read one line at a time. A description written over two lines
  was its first line, a quoted `#` cut the value short, a folded scalar stopped at its first
  blank line and `>2` was the value `>2`. The lint passed or failed on text a client would
  never see, and the same reader built the Disclosure section projected into every
  adopter's AGENTS.md, so the truncated text shipped.

ADR-014 ruling 4 makes a missing workspace a fact reported once and never a fatal error, and
that stays. What the lint must not do is claim a count was checked when nobody checked it.

## Rulings

1. **A registry that is not shaped like one is a registry error.** The parsed file must be an
   object whose `skills` and `capabilities` are arrays of objects, whose list fields (`stack`,
   `paths`, `keywords`, `requires`, `capabilities`) hold strings and whose `sources` and
   `variants` hold objects. Every failure is exit 4 in text and in `--json`, names the field
   (`skills[3] (cloudflare): sources[0]: expected an object, found a string`), and the loader
   returns no registry, so a caller has nothing to dereference. An empty `skills` list is
   still the structural finding it was.
2. **`verified` is true only when every declared source was measured.** A source is measured
   when its body is on this machine: a vendored source whose repository is the package's own
   is measured from the package root, any other from the workspace member that holds it. The
   answer no longer depends on what the checkout directory is called or on whether some other
   named repository exists.
3. **What was not measured is reported by skill and declared repository.** The text report
   leads with its verdict, and when not every source was measured the verdict says
   `structural checks only` with the count. One warning per file names the skills. `--json`
   carries `sources` with `measured` (each with its `bytes` and `sha256`), `unmeasured` (each
   with a `reason`) and `unreadable` lists, and `verified` is derived from them.
4. **`--strict` makes an unmeasured source a failure.** Exit 4, one error per source naming
   the skill, the declared `repo/path` and the reason. Without the flag the exit code is
   unchanged, so ADR-014's default stands and a gate that wants the measurement asks for it.
5. **The repository the reader is in decides, not the directory they typed the command
   from.** The workspace is resolved against the repository root, as the registry already
   was, and `--spec` reads every skill whose body this machine holds by the same location
   rule instead of skipping the pass unless every body verified. The skills it could not
   read are one warning that names them.

6. **A skill's frontmatter is read as the YAML it is.** `src/text/frontmatter.mjs` holds the
   one reader: plain, single- and double-quoted scalars over several lines with YAML's
   folding and escapes, comments that start only after whitespace and outside quotes, folded
   and literal block scalars with chomping and indentation indicators, and a nested
   `metadata` map. Values are strings and each key reports its YAML type beside it. Text YAML
   would refuse (a quote that never closes, text after the closing quote) is read as written,
   because a lint that cannot parse a file reports nothing about the rest of it. The
   Disclosure projection and `--spec` call it, and nothing else reads a skill's fields.
7. **The closing `---` is a whole line**, and an empty block is a block. `---x` and `----` no
   longer end the frontmatter, and `---` directly followed by `---` no longer lets the first
   rule in the body close it.
8. **`--spec` reports what the YAML says.** A description is counted in code points without
   the newline a block scalar ends in; `name`, `description` and `compatibility` that YAML
   reads as a number or a boolean are errors; a `metadata` value that is not a string, or
   `metadata` that is not a map, is a warning.

## Consequences

- Invalidates the report text of `graph lint`: its first line is now the verdict, and the
  closing `OK no findings` / `OK structural checks only` line is gone. Nothing that parses
  the text is shipped; `--json` keeps every field it had and adds `strict` and `sources`.
- `verified` is stricter wherever it is read, including the `skills_index` tool. A registry
  that names a repository the workspace lacks is `false` where it was `true` before.
- `--spec` now runs against a registry that is not fully verified and checks the bodies that
  are here. Its count differs from the old one only where the old count was an accident of
  the directory name.
- A registry that previously loaded with a non-object in a list field now fails with exit 4
  instead of crashing or being half read.
- A description that was truncated now projects whole, so the Disclosure section of a region
  can change. The correction is the change; no skill shipped by this package changes.
- A document whose body held a line beginning `---` directly after an empty frontmatter
  block now keeps its body. A closing line with trailing spaces still closes.
- Repositories that kept `lint` green with unmeasured sources keep it green; they gain
  `simt graph lint --strict` as the gate that fails when the measurement did not happen.

## Rejected

- **A YAML library.** The package has no runtime dependencies (ADR-012), and the subset a
  frontmatter block uses is small enough to read in one file whose cases are tests.
- **Reject what YAML rejects.** A `: ` inside a plain description is invalid YAML, and a skill
  of this repository once shipped one; the lint reads it as text and leaves the verdict on the
  rest of the file.
- **Strict by default.** Every lone clone of a repository whose registry names sibling
  repositories would fail, and ADR-014 ruling 4 exists so that the common case pays no
  configuration tax.
- **Keep `verified` as "some repository exists" and add a second flag.** Two booleans that
  disagree about whether the byte counts were checked is the defect, not its fix.
- **Rename the repository labels in this repository's registry.** They are the registry's own
  data and were made generic on purpose; the report names each unmeasured source by its skill
  first, so a reader never has to resolve the label to act on it.
