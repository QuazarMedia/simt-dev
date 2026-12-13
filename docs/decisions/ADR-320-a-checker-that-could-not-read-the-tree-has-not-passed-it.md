---
simt-affects: ["src/kernel/checks.mjs", "src/kernel/change-set.mjs", "src/kernel/check-sources.mjs", "src/kernel/graph-invariants.mjs", "src/kernel/graph-checks.mjs", "src/index/extract.mjs", "src/limits/file-lines.mjs", "src/index/live.mjs", "src/index/source-lines.mjs", "src/sys/git.mjs", "src/agenthooks/post.mjs", "src/projection/manifest.mjs", "src/commands/init-render.mjs", "src/manifest/schema.mjs", "src/text/fences.mjs", "src/text/paths.mjs", "src/explain.mjs", "docs/reference/manifest.md", "test/checks.test.mjs", "test/check-incremental.test.mjs", "test/manifest-schema.test.mjs", "test/agenthooks-delivery.test.mjs", "test/check-change-set.test.mjs", "test/file-lines-policy.test.mjs"]
simt-supersedes: []
---

# ADR-320 — A checker that could not read the tree has not passed it

Status: accepted · 2026-12-13

## Context

Review 0007 ran `simt check` against fixtures that had findings and got `CURRENT` and exit 0
from five of them: git missing from `PATH`, a corrupt git index, a `diff.noprefix` setting, a
working diff over 8 MiB, and a marker whose argument contains `>`. Each had the same shape.
A checker that needs the tracked tree or the uncommitted diff asked git, git failed or
answered in a shape the parser did not expect, and the checker read the failure as "nothing
to report". ADR-088 makes a marked line the thing a checker enforces and the projected rule
says `Enforced:`, so a checker that cannot run is a rule nobody enforces while the region says
somebody does.

The same review found the file-length policy written three times with three answers: `check`
reads `limits.fileLines.warn` and `.error`, the post-edit hook reads `.warn`, `.review` and
`.max` (the last two are not in the manifest schema), and the schema requires both tiers
although ADR-300 says a tier the manifest has not named falls back to the default.

## Rulings

1. **Git is read, or its failure is reported.** The only git answer that is a fact about the
   directory is "this is not a repository". It is reported as a non-blocking `check-unbuilt`
   finding that names the checkers that did not run (ADR-088 ruling 4 stands: a directory
   with no tracked tree is not a failed repository). Every other failure, whether git is
   absent from `PATH`, the index is corrupt or git refuses the directory, is a blocking
   `git-unreadable` finding whose detail carries git's own error and whose remedy names the
   repair. Graph and non-graph runs use the same rule. This changes a verdict: a repository
   whose git state cannot be read fails where it passed.

2. **The change set is read once, from git's raw output, and an unreadable diff is a finding.**
   `forbid-regex` and `forbidden-path-edit` read one change set built from
   `git diff --raw --numstat -z` against `HEAD` (the empty tree when there is no commit), with
   explicit path prefixes and no external or text conversion. A rename is an edit of both
   paths. A file whose added lines exceed the read bound is a blocking `diff-overflow`
   finding naming the file; it is never an empty diff.

3. **A marker is read to its closing `-->` and means something only on a list item.** The
   argument is kept byte for byte. Leftover `simt-check:` text, a marker outside a list item
   and an unclosed code fence are rule defects, which fail the gate through the same field as
   any other broken rule instead of leaving an inert marker in the projection.

4. **A `forbidden-path-edit` or `required-file` argument is a path, not a pattern.** A leading
   `./` and a trailing `/` are removed; an argument with a glob character is a defect.

5. **The line counter counts every tracked file its exemptions do not name.** Its path policy
   is its own: `.simt/` is counted and `node_modules` is not. A file is generated, and so
   exempt, when it carries the generated-region header on a line of its own, outside a code
   fence; a comment that mentions the marker exempts nothing (ADR-088 ruling 2).
   `limits.fileLines.excludeTextFiles` applies by extension only, so a `.py` under `docs/` is
   counted. Paths are named from the directory `check` runs in, so `--root` below the
   repository top level and a standalone copy of that directory agree. An index may hold a
   `generated` flag written under an older, looser reading; the flag is a hint, and a file
   it claims is read again before it is exempted.

6. **File length has one policy.** `src/limits/file-lines.mjs` holds the defaults from ADR-300
   (800 and 1000), reads `limits.fileLines` and answers `{warn, error, exempt(path, facts)}`
   and a `verdict(lines)`. `check`, the post-edit hook, `init` and the manifest schema all
   call it. The block may be partial: a tier it does not name is the default, and the pair
   that results must be ordered, or the manifest is invalid and says which key to name:
   `{ "warn": 1200 }` leaves the default ceiling of 1000 below its trigger, and
   `{ "error": 600 }` leaves the default trigger of 800 above its ceiling. An unknown nested
   key is invalid, because a misspelt `excludeTextFile` used to be accepted and ignored. An
   `exclude` entry is a path, written with or without `./` or a trailing `/`, and one that
   matches no tracked path is reported as an advisory `file-lines-warn` on the manifest (not
   in a changed-files run, which sees only part of the tree). The hook stops reading `.review`
   and `.max`, uses the same exemptions as `check`, and crosses a tier by exceeding it, as
   `check` does. This changes a verdict: a manifest with a misspelt nested key becomes
   invalid, one with a partial block becomes valid, and a file of exactly the trigger's length
   is no longer nagged by the hook.

7. **A graph check says what it could not see.** When any graph policy is on, each tracked
   source language with no import extractor (`IMPORT_LANGUAGES` in `src/index/extract.mjs` is
   the set it has) is reported as an advisory `graph-coverage-warn` naming the language, its
   files and the languages that are read; a changed-files run names only the languages it
   touched. A graph that cannot be read carries the index error in the finding and names the
   index file: for a corrupt one the remedy is to delete that cache file and run
   `index`, because `index` alone does not replace it. One import is one finding however many
   layer rules, forbid rules and transitive witnesses it breaks: the finding keeps the
   shortest witness and lists every reason. Each graph remedy names the manifest key it edits
   and the manifest file, and `explain` carries the same keys.

## Consequences

- Invalidates the answer `check` gave for any repository that is not at a readable git state:
  it was `CURRENT`, it is now `git-unreadable` (blocking) or `check-unbuilt` (not blocking).
- Invalidates the answer for a repository with an unclosed fence or an inert marker in a rule
  it carries: its rule is now a defect.
- A repository that kept a tracked file under `.simt/` over the ceiling, or a long `.py` under
  `docs/`, now has a `file-lines` finding it did not have.
- `limits.fileLines.exclude` entries are directory or file paths, matched by prefix. A glob
  entry exempts nothing, as before; it is now reported.
- ADR-300's consequence that the post-edit hook keeps three tiers no longer holds: the hook
  has the two tiers `check` has. Its rulings (800, 1000, the exemptions, the repository's own
  numbers) stand.
- The projected region is unchanged by this record: no shipped rule text moves.

## Rejected

- **A status of its own for the skipped checkers.** The non-blocking sets live beside
  `syncCommand`, and a new status is blocking until they name it. `check-unbuilt` already
  means a marked line has nothing to run against, and it does not fail the gate.
- **Failing `check` outside a git repository.** ADR-088 rejected it and nothing here changes
  that: a missing repository is not a long file. The change is that it is no longer silent.
- **Salvaging the part of an oversized diff git did print.** A truncated diff would pass a
  forbidden pattern that sits after the cut.
- **Glob support in `forbidden-path-edit`.** One path matcher is enough for the two keys that
  take a path, and a glob dialect is a decision of its own.
