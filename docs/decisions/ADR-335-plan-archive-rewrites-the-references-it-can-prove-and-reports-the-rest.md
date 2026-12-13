---
simt-affects: ["src/plan/relink.mjs", "src/plan/archive.mjs", "src/commands/plan.mjs", "src/commands/help.mjs", "src/commands/spec.mjs", "test/relink.test.mjs", "test/archive.test.mjs"]
simt-supersedes: []
---

# ADR-335 — `plan archive` rewrites the references it can prove and reports the rest

Status: accepted · 2026-12-13

## Context

`plan archive` moves a document one folder deeper, and until now left every reference to it
broken: after the move it listed the files that still named the old path and asked the reader to
fix them. The move also broke the document's own relative links, which were written for the
folder it left, and nothing reported those at all.

Fixing references automatically has a worse failure than leaving them: a rewrite that guesses
edits a file the move had no business touching. A path that is a suffix of a longer path, a
name written inside a command, a link that was already broken, an example in a code block, a
generated region whose bytes are stamped, a source file whose string is a test fixture: each is
a string that contains the old path and is not a reference to the moved document.

## Rulings

1. **A reference is rewritten only when the tool can prove what it points at.** Two kinds
   qualify. A Markdown link target (inline, with a title or `<...>`, or a reference definition)
   is rewritten when it resolves, from the folder of the file that holds it, to the moved
   document; a link inside a code span is not a link. An exact repository-relative path written
   anywhere in the text is rewritten as a whole path: not when it is the tail of a longer path,
   not when it continues into `.bak` or `-draft`, and never inside a link target, which is
   judged by where it resolves. A document's name alone, as in `simt plan archive <name>`, is
   not a path and is never rewritten.
2. **The moved document's own links are re-based, and only the ones that work.** A relative
   link in the document is re-expressed from the folder it lands in when its target exists;
   a link to something that does not exist is not repaired into something else. Absolute and
   root-relative links, other schemes and bare `#fragment` links are left as written. A link to
   the document itself keeps naming it.
3. **The style of what was written survives.** A leading `./`, a trailing `/`, `<...>`, a
   `#fragment` or `?query`, a title and percent-escapes are kept, and the file's line endings
   and every byte outside an edit are untouched.
4. **Only Markdown is rewritten, and only outside fenced code and generated regions.** Every
   other tracked file read by the old stale-reference scan (the extensions the repository's
   stacks declare), every fenced block and every generated region (ADR-004's markers) is read
   but never written. A reference found there is reported with its file, line and the reason it
   was left, so the reader decides.
5. **The plan is a pure function of the repository.** Files are the git-tracked ones, read in
   path order; the same tree gives the same list in the same order, in a preview and in the
   apply. A repository with no git index has no list of files to read, so the move proceeds and
   the report says the links were not checked.
6. **The preview and the apply report the same structure.** Before `--yes`, `plan archive`
   lists each file with its changed lines (`link` or `path`, the text before and after) and each
   reference it will leave; after it, the same list as done. `--json` carries it as `links`
   (`checked`, `scanned`, `changes`, `files`, `left`) in place of the old `references`.
7. **One write, one undo.** The rewritten files, the new document and the removal of the old one
   are written in one journaled set under the repository write lock. The files are read again
   inside the lock and rewritten from what they hold then, not from what the preview saw, so
   `simt undo` restores all of it and an edit made between the preview and the apply is kept.

## Consequences

- ADR-334 said archiving breaks every link to the file; for a link the rules above can prove,
  that is no longer so, and it is still true of what ruling 4 leaves alone. Its ruling stands:
  finishing a slice never archives as a side effect.
- A repository that referenced a plan by a path form this does not recognise (`./docs/...`,
  a path in a source comment) keeps a stale reference, and the report names it.
