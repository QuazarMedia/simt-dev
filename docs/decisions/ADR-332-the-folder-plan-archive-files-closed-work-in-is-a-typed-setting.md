---
simt-affects: ["src/plan/config.mjs", "src/plan/documents.mjs", "src/plan/archive.mjs", "src/plan/state.mjs", "src/plan/list.mjs", "src/commands/conf.mjs", "src/commands/help.mjs", "src/commands/spec.mjs", "test/archive.test.mjs", "test/template.test.mjs", "test/conf.test.mjs"]
simt-supersedes: [{ adr: "ADR-140", ruling: 1, kind: "narrowed" }, { adr: "ADR-280", ruling: 1, kind: "narrowed" }]
---

# ADR-332 — the folder `plan archive` files closed work in is a typed setting

Status: accepted · 2026-12-13

## Context

ADR-140 fixed where a closed document goes: an `archive/` subdirectory of the directory it
lived in. The name was a literal in two places, the move in `src/plan/archive.mjs` and the
classification in `src/plan/documents.mjs`, which reads any document with an `archive` path
segment as closed.

A repository that already keeps its finished plans in `docs/plans/completed/` could not adopt
the command as it stood. Running it would create a second folder, `archive/`, beside the first,
and the tracker would read `archive/` as closed while `completed/` stayed live work: every plan
the repository had already finished would be offered by `plan next` and counted by `plan status`
as unfinished. Renaming the folder means rewriting links and history the repository chose to
keep, and the tool has no business deciding that.

The name is one setting read in two places, so it has to be one value with one reader. It is
also a path component joined under a directory the tool then writes into, so what it accepts is
a security boundary and not a style choice.

## Rulings

1. **`plans.archiveDirectory` names the folder.** It is a string and a configuration-only key
   (ADR-280 ruling 1): it never enters the template compiler, `simt conf show|set|unset|lint`
   speak for it with the dry-run, journal and undo they give every key, and the manifest schema
   validates it through the same key table. The default is `"archive"`, so a repository that
   declares nothing sees no change.
2. **A value is one directory name.** It must be text and non-empty, with no leading or trailing
   whitespace, no `/` or `\`, not `.` or `..` or any name made only of dots, no control, format
   or line-separator characters (which includes NUL and the bidirectional overrides that make a
   name render as another one), and at most 64 characters. A path is refused rather than
   normalised: `completed/2026` or `../completed` would let the setting address a directory
   other than the document's own. Anything else, including accented and non-Latin names and
   names with a leading dot or an inner space, is a name. The refusal is named by key, in the
   wording the other `plans` keys use, and `conf set` leaves the manifest unwritten.
3. **One setting drives the move and the classification.** `plan archive` moves a document to
   `<its directory>/<archiveDirectory>/<its file>`, and a document is archived when a directory
   segment of its repository-relative path equals the name. The file's own name is not a
   directory segment, so a plan called `completed.md` is not closed by the setting. Every message
   that said `archive/` now says the configured name, and `plan list`, `plan status`,
   `plan next`, `plan lint` and `plan graph` read the same flag, so no command can disagree about
   which documents are closed.
4. **Only the configured name is closed.** Declaring `completed` does not leave `archive/` as a
   second closed folder: documents under it become live work, and archiving one moves it to
   `archive/completed/`. A repository switching names moves its files itself. The tool makes no
   guess about a folder the setting does not name.
5. **The move stays inside the repository.** Before the destination is reported or created,
   the canonical path of `<directory>/<archiveDirectory>/<file>` is checked against the
   repository root through every link (ADR-205). A configured folder, or a directory above it,
   that is a link out of the repository is refused with the path and the command that chooses
   another name, in a dry run as well as in an apply, and nothing is created through the link.
   The journal's own containment check stays as the second line: it throws from inside the
   write lock and after `mkdir` has run, so on its own a dry run would have promised a move the
   apply could not make.
6. **The stale-reference scan is unchanged.** It reports tracked files that still name the old
   path and the path to use instead, and both paths come from the move, so the configured name
   appears in them without a second code path.

## Consequences

- A repository files closed work where it already does with one command,
  `simt conf set plans.archiveDirectory completed --yes`, and its existing closed plans are
  counted as closed from the next read.
- A repository that never sets the key is unaffected: the default is the name the code
  carried, and the classification differs only for a document whose own file name equals it,
  which no `.md` file can.
- A repository that sets the key while holding documents under `archive/` sees them become
  live work. `plan list --archived` and `plan status` show the change at once.
- ADR-140 ruling 1 now reads "an `archive/` subdirectory unless `plans.archiveDirectory` names
  another", and ADR-280 ruling 1's list of configuration-only keys gains this one.

## Rejected

- **Accept a path, so `docs/plans/completed` can sit beside rather than under each plan
  directory.** A path can leave the document's directory, and a repository with several plan
  directories would have one folder receive documents of several kinds. One segment under
  each directory keeps a document next to its peers, as ADR-140 ruled.
- **A list of names, with the first as the move target.** Two closed folders make "where did
  it go" depend on order, and a list is the shape a migration would want only until the
  migration is done.
- **Detect an existing `completed/` folder and use it.** The destination of a write would
  depend on what is on disk at the moment of the read, and ADR-304 ruling 2 already records
  that an untracked folder can change the answer on one machine: the declaration is the
  machine-independent record.
- **Treat `archive/` and the configured name as both closed.** The tracker would then have two
  definitions of closed, and a repository with a live folder of that name could not say so.
- **Sanitise the value at the join.** Stripping separators turns `a/b` into `ab` and `..` into
  an empty segment, which is a different directory from the one the author wrote. The value is
  refused where it is declared, naming the key.
