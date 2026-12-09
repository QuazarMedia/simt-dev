# Plan 0020 — Templates carry the data the engine reads

Status: **closed** — 4 row(s): 4 Complete · 2026-12-09

## 1. Scope

- The scaffolded documents and the engine that reads them agree on one
  vocabulary: acceptance written as `**Accept.**` reaches the SLICE CONTRACT,
  every slice section prompts for the file scope and verify commands the
  engine consumes, and a review document scaffolds the front matter a verdict
  needs (Verdict, reviewed baseline, Priority, Observed/Change findings).
- `plan add` appends the section vocabulary of the table it extends:
  milestone rows get Kind/Condition/Accept, review findings get
  Observed/Change/Accept, slices get Accept/Files/Verify.
- Backward compatible: existing documents are untouched, templates without
  the new directory field compile unchanged, and `**Acceptance.**` keeps
  working everywhere it works today.

## 2. Decision basis

- ADR-303 — one acceptance vocabulary; skeletons carry the data the engine reads.
- ADR-013 — content is data: the review skeleton is a directory field in the
  template, not a kind hardcoded in the engine.
- ADR-302 — milestone rows are tracked rows; their sections carry Kind and
  Condition, and `plan add` must not flatten them into slice sections.
- ADR-002 — the brief parser, lint, and `slice verify` are the readers the
  scaffolds must satisfy; no parallel machinery.

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: vocabulary** | TP01 |
| **1: slice scaffolds** | TP02 |
| **2: review scaffold** | TP03 |
| **3: guidance** | TP04 |

## 4. Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| TP01 | brief parser reads the acceptance vocabulary lint and the skeletons write | — | M | — | Complete | f47690aa |
| TP02 | slice scaffolds prompt for Files and Verify; plan add keeps milestone sections | — | M | TP01 | Complete | 6cb82670 |
| TP03 | review directories scaffold verdict front matter via a skeleton field | — | M | TP02 | Complete | af3b2466 |
| TP04 | agent guidance and generated reference describe the scaffold data | — | S | TP03 | Complete | aeab74f5 |

### TP01 — brief parser reads the acceptance vocabulary lint and the skeletons write

`parseSliceSection` in src/plan/brief.mjs accepts `**Accept.**` and `Accept:`
alongside `**Acceptance.**` and `Acceptance:`, the same vocabulary lint's
`hasAcceptance` already reads. The SLICE CONTRACT acceptance line and
`slice verify` inherit the fix without changes of their own.

**Accept.** A section written `**Accept.** …` extracts its criteria into
`parsed.acceptance` and the contract's acceptance line; `**Acceptance.**`
still extracts; a section with neither extracts nothing; focused slice-brief
tests pass.

### TP02 — slice scaffolds prompt for Files and Verify; plan add keeps milestone sections

The plan skeleton gains a Files column and its section gains **Files.** and
**Verify.** prompts after **Accept.**; a Reviewer column appears when
`plans.slice.reviewGate` is true. `plan add` writes the same three prompts for
a slice table, and Kind/Condition/Accept for a table whose id header is
milestone. Placeholders are prose: no backticked example path or command that
extraction would mistake for real scope.

**Accept.** `plan new --kind plan` scaffolds the Files column and the three
section prompts and lints clean; `plan add` to a milestone table appends a
Kind/Condition/Accept section; `reviewGate: true` adds the Reviewer column;
the scaffold's placeholder text extracts no paths or commands; focused
author/brief tests pass.

### TP03 — review directories scaffold verdict front matter via a skeleton field

A new optional directory field `skeleton` (`plan` default, `review`) selects
the review scaffold: Verdict and Reviewed-baseline lines under the status,
a Priority column, and an initial finding section carrying **Observed.**,
**Change.**, **Accept.**, **Verify.**. The shipped template declares
`skeleton: "review"` for the reviews directory; `plan add` to a review
document appends the finding vocabulary.

**Accept.** `plan new --kind review` writes the verdict front matter and
Priority column and lints clean; a template without `skeleton` compiles and
scaffolds as before; an unknown skeleton value is a config error naming the
allowed values; `plan add` to a review appends Observed/Change; focused
template/config/author tests pass.

### TP04 — agent guidance and generated reference describe the scaffold data

agents/simt-agent.md and docs/guides/agent-playbook.md name the data a slice
section carries (acceptance, files, verify commands) and the review front
matter; the tracker template's $comment describes the skeleton field;
CHANGELOG carries the entry; derived docs regenerate without drift.

**Accept.** `node bin/simt.mjs docs commands --yes` regenerates without drift;
the rendered guidance names only commands that exist; doc checks pass.