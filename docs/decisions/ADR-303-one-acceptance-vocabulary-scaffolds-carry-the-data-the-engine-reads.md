---
simt-affects: ["src/plan/brief.mjs", "src/plan/author.mjs", "src/plan/config.mjs", "src/plan/template.mjs", "templates/plan/tracker.json", "test/slice-brief.test.mjs", "test/plan-author.test.mjs", "test/template.test.mjs", "agents/simt-agent.md", "docs/guides/agent-playbook.md"]
---

# ADR-303 — One acceptance vocabulary; scaffolds carry the data the engine reads

Status: accepted · 2026-12-09

## Context

The tool scaffolds documents and then reads them back through three readers: the
slice-brief parser that builds the SLICE CONTRACT, the lint that enforces
`requireAcceptance`, and `slice verify`, which runs the commands a section names.
The readers and the scaffolds had drifted apart. Every skeleton and every real
document writes acceptance as `**Accept.**`, and lint reads that spelling — but the
brief parser only matched `**Acceptance.**`, so the acceptance line of the contract
was empty for nearly every slice the tool itself scaffolded. `slice verify` executes
the backticked commands in a section, yet no scaffold asked for them; leases and
overlap exclusion read a slice's file scope, yet the plan scaffold carried no Files
column and no prompt for paths. A review document scaffolded as a generic plan: no
verdict, no reviewed baseline, no priority, although the review that shipped
(review 0005) showed all three are the data a verdict needs. And `plan add` appended
a slice section to every table, flattening the Kind/Condition vocabulary a milestone
row carries (ADR-302).

## Ruling

1. **One acceptance vocabulary.** The brief parser accepts the spellings lint
   already accepts: `**Accept.**`, `**Acceptance.**`, `Accept:`, `Acceptance:`.
   A reader that cannot read what the writer writes is a defect in the reader;
   existing documents are not edited to match a parser.
2. **A slice section prompts for the data the engine consumes.** After
   **Accept.** come **Files.** (the paths the slice owns, each in backticks) and
   **Verify.** (the focused commands that prove it, in backticks). The plan
   scaffold carries a Files column, and a Reviewer column when
   `plans.slice.reviewGate` is true. Placeholders are prose: a scaffold never
   contains a backticked example path or command, because extraction would
   mistake it for real scope and `slice verify` would run it.
3. **A review scaffold is template data.** A directory may declare
   `skeleton: "review"` (default `plan`); the reviews directory ships it. The
   review scaffold writes Verdict and Reviewed-baseline lines under the status,
   a Priority column, and finding sections carrying **Observed.**, **Change.**,
   **Accept.**, **Verify.**. The engine selects a scaffold from the directory
   field, never from a hardcoded kind name (ADR-013).
4. **`plan add` extends the vocabulary of the table it writes into.** A table
   whose id header is milestone gets a Kind/Condition/Accept section; a review
   document gets Observed/Change/Accept/Verify; a slice table gets
   Accept/Files/Verify. The row and its section agree on what the work is.

## Consequences

- The SLICE CONTRACT acceptance line and `slice verify` inherit the vocabulary
  fix without changes of their own; documents written before this record gain
  their acceptance lines unedited.
- A template that never heard of `skeleton` compiles and scaffolds exactly as
  before; the field is optional and repository-overridable like `shape`.
- The milestone scaffold's Kind/Condition/Accept sections are unchanged; the
  vocabulary fix makes their Accept lines readable too.
- Moving a prompt's spelling is a new record, not an edit to this one: the
  readers named here are the contract the scaffolds must satisfy.