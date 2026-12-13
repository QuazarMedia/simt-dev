---
simt-affects: ["src/projection/markers.mjs", "src/projection/project.mjs", "src/commands/sync.mjs", "test/markers.test.mjs", "test/project.test.mjs"]
simt-supersedes: []
---

# ADR-321 — The gate answers from the repository, and a recorded answer says when it went stale

Status: accepted · 2026-12-13

## Context

Review 0007 found three places where `check` gave an answer the repository's state did not
support, each in a different layer and each the same mistake: the gate read something other
than the repository, or recorded an answer and forgot to say what it was an answer about.

- A region marker is anchored to the end of its line. A file checked out with CRLF endings
  leaves a carriage return there, so the marker was not read, `check` said `UNMANAGED`, and
  the remedy it printed (`sync --yes`) appended a second region. The same remedy appended
  another one on every run when a code fence earlier in the file never closed, because the
  parser ignores markers inside a fence and so could never see what it had just written.
- A profile key of the wrong type loaded as if it were absent (a scalar `simt-applies`
  selected nothing, a scalar `simt-scope` loaded on every file), and the workflow check
  counted a `simt` on the PATH of the machine running it, which the CI runner does not share.
- `check` records its verdict for `status --line`, `pr-body` and the agent prompt, and
  nothing recorded which tree the verdict was about.

This record settles the first group at the layer that owns it. The others are added to it by
the commits that fix them, so each commit is read against the ruling it implements.

## Rulings

1. **A marker is recognised whatever line ending the file uses, and a region is written in
   the ending the file uses.** The test for a marker ignores one trailing carriage return,
   and the parser returns slices of the original lines, carriage returns included. A
   document whose line endings are mostly CRLF takes a region written in CRLF; an LF
   document is unaffected. A region that is already current is not rewritten, so a
   repository adopted with LF and checked out with CRLF is `CURRENT` without a `sync`.
2. **A region the document cannot hold is refused, not appended.** Before `inject` reports a
   region as added it parses what it is about to write, and a result `parse` cannot read
   back is `malformed`, naming the line of the code fence that never closes. A document with
   markers hidden inside such a fence is `malformed` for the same reason, where it was
   `absent`. `check` and `sync` agree: both report `MALFORMED` with the line, and `sync`
   leaves the file as it found it.
3. **A `MALFORMED` or `UNREADABLE` finding carries a remedy, and a finding that points at a
   line prints `file:line` in the text report.** The remedy is a command the reader can run
   after fixing the file.
4. **Two regions are reported as two regions.** The nested-marker checks ran first and
   called a begin, end, begin, end sequence a nested end marker; the check that names it
   correctly was unreachable and now runs first.

## Consequences

- A CRLF `AGENTS.md` that `check` called `UNMANAGED` is `CURRENT` when its region matches.
  A repository that ran `sync --yes` against one has two regions and must delete the second
  by hand; the tool cannot know which is the older.
- A document with an unclosed code fence and no region was `UNMANAGED` and is `MALFORMED`.
  Both fail the gate; only the second says why `sync --yes` will not help.
- `check --json` findings of status `malformed` and `unreadable` gain `remedy`, and
  `malformed` carries `line` as it already did in the writer's output.
- A file with mixed line endings is read correctly. When its region changes the whole file is
  written in the ending most of its lines use, so a stray line of the other kind is
  normalised then and not before; a file whose region is current is never rewritten.

## Rejected

- **Normalise every managed file to LF.** It rewrites bytes outside the markers, which the
  engine promises never to touch, and a Windows checkout would show every file modified.
- **Treat an unclosed fence as closed at the end of the file.** The document would then mean
  something different from what its author wrote, and a region would land inside a code
  example for every renderer that is not this parser.
- **Make the parser strip every carriage return.** The text it returns is the text a
  formatter reads back; a region comparison is the only place the ending is irrelevant.
