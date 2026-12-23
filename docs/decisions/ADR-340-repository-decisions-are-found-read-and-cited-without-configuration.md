---
simt-affects: ["src/decisions/records.mjs", "src/decisions/source.mjs", "src/decisions/config.mjs", "src/decisions/catalog.mjs", "src/decisions/profile.mjs", "src/decisions/index.mjs", "src/index/decision-store.mjs", "src/kernel/finding-rows/decisions.mjs", "src/commands/conf.mjs", "src/commands/doctor-decisions.mjs", "src/commands/rules.mjs", "src/commands/why.mjs", "src/commands/why-subjects.mjs", "src/mcp/schemas.mjs", "rules/work/decisions.md", "rules/core.md", "agents/simt-agent.md", "AGENTS.md", "test/rules-why-root.test.mjs", "test/decision-mcp.test.mjs", "test/shipped-decisions.test.mjs", "test/decisions-detect.test.mjs", "test/decisions.test.mjs", "test/decision-incomplete.test.mjs", "test/decision-context.test.mjs"]
simt-supersedes: []
---

# ADR-340 — Repository decisions are found, read and cited without configuration

Status: accepted · 2026-12-23

## Context

A repository with its own decision records could not rely on the tool to find them. An
undeclared source was always read as `simt`, and a file that profile could not identify was
dropped without a finding, so records named `NNN-title.md` were silently absent. The
built-in profiles accepted one status form and one heading separator, and one unreadable
record refused every lookup. A bare citation in shipped text could lead to a repository
record that happened to hold the same number.

This record builds on ADR-269 and ADR-270 and leaves both in force. Detection applies only
where nothing is declared, so it never substitutes for an invalid declaration (ADR-270
ruling 5). Bare lookup keeps the order of ADR-269 ruling 6. A new convention arrives as
data (ADR-013).

## Rulings

1. **An undeclared profile is chosen by filename style.** For a source that declares no
   `profile`, `ADR-NNN-*.md` files select `simt` and `NNN-*.md` files select `numbered`,
   where `NNN` is three or more digits. A source holding both styles reads nothing until a
   profile is declared, and `decision-profile-ambiguous` (blocking) says so, with the remedy
   `simt conf set decisions.profile <id> --yes`. A source holding neither defaults to
   `simt`. A declared profile is never replaced. A record-shaped file that the active
   profile cannot identify is `decision-file-unrecognized` (warning). `conf lint`,
   `decide lint`, `check` and `doctor` report these findings, and `conf show` and `doctor`
   say whether a directory and a profile were declared, detected or defaulted.
2. **Directory detection picks the directory that holds records.** When `decisions` declares
   neither `dir` nor `sources`, the candidates are, in order, `docs/decisions`, `docs/adr`,
   `docs/adrs`, `adr`, `doc/decisions`, `doc/adr` and `doc/adrs`. The one candidate that
   holds record-shaped files is the source. If several hold them,
   `decision-source-ambiguous` (blocking) says so, with the remedy
   `simt conf set decisions.dir <path> --yes`, and none is chosen by order. If none does,
   the first existing candidate is the default, or `docs/decisions` when none exists,
   because `decide` needs a directory to create in. A declared directory is used as written.
3. **A record-shaped file is a `.md` file whose name begins with a number, or with `ADR`
   and a number.** A file numbered 0 is a template and a file named by date, such as
   `2026-01-15-title.md`, is a note. Neither is a record. They are ignored, as are files of
   any other name.
4. **The built-in profiles read the common status and heading forms.** Status is read, in
   this order, from a `Status:` line, a bold `**Status:**` line, the first paragraph under
   `## Status`, and a YAML frontmatter `status:`. The first form present gives the status.
   Two forms whose status words disagree, ignoring case, are a `decision-profile-invalid`
   finding against the record. Both heading styles, `ADR-NNN` and `ADR NNN`, accept `:`,
   `—`, `–` or `-` before the title. A heading `N. Title` whose `N` is the file's number
   reads as `Title`. `Decision Outcome` is a ruling section of `numbered`. A heading id that
   disagrees with the filename id stays `decision-id-mismatch`. A record number padded
   beyond three digits names the same record, so `0001-*.md` and `ADR-0001` are `ADR-001`.
5. **One unreadable record does not refuse the corpus.** A record that cannot be read
   (`decision-profile-invalid`, `decision-id-mismatch` or a per-record
   `decision-read-bound-exceeded`) counts against that record only. `rules why` and `why`
   answer for the other records, exit 0, and carry `incomplete`: a list of `{ key, path, detail }`,
   with the key taken from the filename. Text output prints one `incomplete` line per file
   and `run: simt decide lint`; `--json` and MCP `rules_why` carry the same list. A lookup
   of an unread record is a usage error that names its parse error, not an unknown record.
   `decide lint`, `check`, the gates and the index writer still fail. A configuration that
   is invalid or leaves the repository, or a source that is ambiguous under ruling 1 or 2,
   refuses repository records with its finding and remedy. Package records stay readable
   (ADR-270 ruling 5).
6. **A citation resolves in its context.** A qualified `<source>:ADR-NNN` resolves in that
   source. A bare lookup from the repository resolves to the repository's record and shows
   only that one; `--json` `matches` still names every source that holds the id. A bare
   citation in the repository's own text resolves the same way. A bare citation in shipped
   text binds to `simt` (ADR-269 ruling 6), shipped text cites only records the package
   ships, and the shipped instruction for reading a citation names the source:
   `simt rules why simt:ADR-NNN`. Two sources holding the same number is not a conflict.
   Replacing a package decision still takes an explicit supersession edge (ADR-269
   ruling 3).

## Consequences

- A repository using the `simt`, `numbered`, adr-tools or MADR convention has its records
  read without a `decisions` declaration.
- A directory that holds both filename styles, or two directories that both hold records,
  must be declared before any of the ambiguous records are read.
- A lookup can succeed while the corpus is broken. A tool that needs the whole corpus must
  read `incomplete`.

## Rejected

- **Parsing with every profile and keeping whichever reads the most files.** Nobody declared
  that score, and with tolerant forms two profiles can read the same file.
- **Listing every source for a bare lookup, or refusing it as ambiguous.** Both treat a
  shared number as a conflict, which it is not when a citation carries its context.
- **Refusing the whole corpus for one unreadable record.** The repository can read none of
  its records until all are repaired.
- **A custom JSON profile per repository for these forms.** The vocabulary cannot express
  them, and they are common conventions, not one repository's.
