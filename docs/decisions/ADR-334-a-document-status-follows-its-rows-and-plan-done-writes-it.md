---
simt-affects: ["src/plan/doc-status.mjs", "src/plan/writer.mjs", "src/plan/archive.mjs", "src/plan/index.mjs", "src/commands/plan.mjs", "src/commands/slice-start.mjs", "src/commands/slice-ops.mjs", "src/commands/slice-finish.mjs", "src/commands/slice-abandon.mjs", "src/mcp/tools-facts.mjs", "test/doc-status.test.mjs"]
simt-supersedes: []
---

# ADR-334 — a document's status follows its rows, and `plan done` writes it

Status: accepted · 2026-12-13

## Context

A plan or review carries a `Status:` line under its title, and the tracker beneath it holds
the state of every slice. Nothing tied the two together. The last slice landed and the document
still read `queued`; a slice was blocked under a document that claimed to be in progress. The
line was kept by hand, so it was wrong exactly when someone had just finished the work and was
least likely to look.

Every slice command (`slice start`, `block`, `abandon`, `finish`) and `plan done` already
change a row through one writer, `planDone`. That is the only place a row's state moves, so it
is the only place a document's status can be kept honest without a second write that could be
skipped or fail alone.

## Rulings

1. **The status is derived, never chosen.** From the states of a document's rows, in this order:
   any row in the state carrying the template's `blocked` role makes it blocked; every row in a
   satisfying state makes it complete; any row past the template's ready state (started, in
   review, or complete beside rows still to do) makes it in progress; otherwise it is the ready
   state. The words are the tracker template's own states, written in lower case as `plan new`
   writes them, so a repository that renames its states gets its own words. A template that
   claims no `started` or `blocked` role never derives that status.
2. **Blocked is sticky by construction.** Because blocked outranks every other status, the
   document cannot leave it while one row is still blocked, whatever else moves. When the last
   blocked row leaves that state the status is derived again from what is left, which may be
   in progress, complete or the ready state.
3. **The row and the status are one write.** `plan done` recomputes the status from the text
   it is about to write, inside the same write lock and the same journal entry as the row, so
   an undo restores both and a concurrent edit cannot separate them. A preview reports the
   status it would write and writes neither.
4. **Only a status the template names is managed.** The line must sit above the first `##`
   heading and begin with a word the template reads as a state (`**queued**`, `queued (held)`,
   `**queued** · drafted 2026-12-01`); markup and the note after the word are kept. `closed`,
   `reference`, prose, a missing line and a `Status:` further down the document are the
   author's, and are left byte for byte. The status is written only when a row changes, so a
   repeated `plan done` is a no-op.
5. **Completing a document points at its archive, and stops.** When a change makes every row
   complete and the document's kind may be archived, the result carries `docStatus.hint`: where
   `plan archive` would move the file, the command, and the instruction to tell the user and
   wait for their approval first. The destination comes from the same function `plan archive`
   uses, so the hint cannot name a path the move does not use. Archiving renames the file and
   breaks every link to it, so the tool never does it as a side effect of finishing a slice.
   A preview carries no hint.
6. **Every surface reports it.** The result of `planDone` has `docStatus: {from, to, changed,
   hint}`, or `null` when the document has no managed status line. `plan done`, `slice start`,
   `slice block`, `slice finish` and `slice abandon` print a `document` line when it moved and a
   `next` line for the hint, and carry the object in their JSON; the MCP `plan_done` preview
   returns it.

## Consequences

- A repository that kept its status by hand sees it change under it. A hand-written status that
  disagrees with the rows is overwritten the next time a row moves; one the template does not
  name is not.
- A document whose rows are all queued is `queued` again if its only started row is put back, so
  the status never remembers work the rows no longer show.
- Rows with an unknown state never count as complete, so a document with a misspelt row cannot
  be declared finished.
