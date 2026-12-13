---
simt-affects: ["src/graph/load.mjs", "src/graph/shape.mjs", "src/graph/sources.mjs", "src/graph/speccheck.mjs", "src/commands/graph.mjs", "src/commands/spec.mjs", "src/commands/help.mjs", "src/text/frontmatter.mjs", "src/graph/spec.mjs", "src/projection/disclosure.mjs", "test/graph-shape.test.mjs", "test/graph-verified.test.mjs", "test/frontmatter-yaml.test.mjs", "test/graph-lint-wiring.test.mjs", "test/graph-integrity.test.mjs", "scripts/unused-imports.mjs", "src/ci/workflow.mjs"]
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
- The help and the remedies named things that did not work: `--registry` was documented for
  `graph lint` and refused, `help graph lint` omitted the registry argument its own exit-4
  remedy needs, the workspace remedy offered an environment variable that does nothing until
  the manifest declares a workspace, the `no sha256` warning named no command that prints a
  digest, and `graph lint <directory>` answered "EISDIR ... invalid JSON". The `lint` script
  and the pre-commit gate check the registry and nothing else, while `lint:imports` was
  `eslint --fix`: the name that promised a check rewrote files.
- A skill's frontmatter was read one line at a time. A description written over two lines
  was its first line, a quoted `#` cut the value short, a folded scalar stopped at its first
  blank line and `>2` was the value `>2`. The lint passed or failed on text a client would
  never see, and the same reader built the Disclosure section projected into every
  adopter's AGENTS.md, so the truncated text shipped.

- A registry could say things that were false and pass. A skill directory on disk that no
  source names, a skill with no name or a name no client can address, a registry name that is
  not the one in its `SKILL.md`, a duplicate capability id, a source path that climbs out of
  its repository, a node whose `bytes` is not its only body's, and a `deferredThreshold` of
  `"abc"` all passed. Every disk failure ended in "registry points at a path that does not
  exist", including a permission, a loop and a dangling link; a symlink inside a body was
  followed and counted, and a stray `.DS_Store` failed the byte count without being named.
  The report printed `over undefined bytes` and `names ()`, and counted deferred skills by a
  flag it was not checking.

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
9. **A flag or argument the help documents is accepted, and a remedy names only what works.**
   `graph lint [<registry>]` takes the registry as an argument or as `--registry`; the
   `--registry` help says which commands read it. A directory named as the registry is
   reported as a directory. The workspace remedy offers `--workspace`, a `workspace` entry in
   the manifest, or a `workspace` entry in the user config file, each of which was exercised
   by a test, and not the environment variable. The `no sha256` warning names
   `graph lint --json` and the `sources.measured` digests it prints.
10. **A script named `lint` writes no file, and the lint says what it reads.** `lint:imports`
    runs `eslint` without `--fix` and `fix:imports` repairs; the unused-imports guard names
    the second. The help for `graph lint` says it reads the skill files and the registry, not
    source code, because a repository that declares it as its `lint` gate has no code lint
    unless it adds one. The generated workflow no longer says its lint step runs eslint.

11. **A registry is checked against itself.** Every skill has a name, and the name is
    lowercase letters, digits and hyphens (the rule `--spec` applies); a capability id is
    declared once; a source's `repo` is one directory name and its `path` is relative with no
    `..` segment; a node with no variants has the `bytes` of its canonical source;
    `deferredThreshold` is a number of bytes. Each is an error that names the skill and the
    edit. One `DEFAULT_DEFERRED_THRESHOLD` (20000) is used by the lint and by the report, so
    a registry that omits the field gets the same line in both, and deferred skills are the
    ones whose `bytes` exceed it.
12. **A measured body is checked against what the registry says about it.** The name its
    `SKILL.md` gives (canonical, variant and duplicate sources; a stub or a deprecated source
    carries the retired name on purpose) must be the registry's. A directory beside a
    registered body that holds a `SKILL.md` and that no source names is an error, whether or
    not `--spec` is given, because resolution cannot reach a skill the registry does not
    list. Only directories next to a located body are read, hidden directories are skipped, a
    link to a registered body is that body, and the directory a vendored body of this
    package lives in is not read, because a consumer that vendors one shipped skill does not
    own the rest.
13. **A read that fails says why.** A body that does not exist, a dangling link, a parent
    that is a file, a permission, a loop, a directory with no `SKILL.md` and an entry that is
    neither file nor directory each have their own sentence. A link inside a body is an
    error naming the link, because it points at bytes that are not in the body; the entry
    point itself may be a link. A byte mismatch names the editor and operating-system files
    the body holds (`.DS_Store`, `Thumbs.db`, `._*`) with their sizes. `bytes: 0` is one
    finding, the mismatch.
14. **The report is the registry's.** An empty workspace names what the registry names, or
    says it names nothing; the members of an ambiguous workspace are sorted; `--spec` counts
    the body's tokens without the frontmatter and reports `compatibility: ""` as the error
    it is.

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
- `npm run lint:imports` stops fixing: a caller that used it to repair imports runs
  `npm run fix:imports`. Earlier changelog entries still name the old behaviour.
- A workspace whose repositories hold a skill the registry does not list now fails
  `graph lint` with exit 4 where it passed, and so does a registry whose node `bytes` was
  never reconciled with its body. Both are the registry being wrong; the remedy is in the
  message. This repository's own registry passes.
- Following a link is still what installing and resolving a skill do; only the lint refuses
  one, so the identity `skills install` records is unchanged.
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
