# Plan 0019 — Milestone research template

Status: **closed** — 3 row(s): 3 Complete · 2026-12-09

## 1. Scope

- Research documents get a milestone shape: the research names the big milestones
  (feature, benchmark, test, probe, or conditional further research), and each
  milestone gets its own plan document that breaks it into slices.
- The shipped tracker template declares `shape: "milestones"` for the research
  directory, recognizes `Milestone` as an ID header, and carries an optional
  `Plan` column linking a milestone to the plan that implements it.
- `plan new --kind research` scaffolds the milestone shape by default;
  `--slices` keeps the current slice tracker for small research, and
  `--milestones` forces the milestone shape in any directory. Existing
  documents are untouched: a slice table in a research doc still parses,
  lints, and selects exactly as before.

## 2. Decision basis

- ADR-128 — a research plan is a plan and the tracker reads it.
- ADR-302 — research milestones are tracked rows; each milestone owns a plan.
- ADR-013 — content is data: the shape is a directory field in the template,
  not a kind hardcoded in the engine.
- ADR-002 — the milestone table reuses the existing tracker engine (states,
  dependencies, `plan next`, lint, archive); no parallel machinery.

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: foundation** | S01 |
| **1: authoring** | S02 |
| **2: guidance** | S03 |

## 4. Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | tracker engine reads milestone rows: directory shape, Plan column, Milestone id header | — | M | — | Complete | 0e72521c |
| S02 | plan new scaffolds milestone research by default, --slices opts out | — | M | S01 | Complete | a301d5c1 |
| S03 | agent guidance and generated reference describe the milestone workflow | — | M | S02 | Complete | aa5510c6 |

### S01 — tracker engine reads milestone rows

The template data and engine wiring: `directories[].shape` (`slices` default,
`milestones`), `milestone` added to `id.headers`, an optional `plan` column
compiled, parsed, and surfaced like `reviewer`/`files`/`priority`. ADR-302
records the ruling.

**Accept.** A research doc with a `| Milestone | … | Plan | … | State |` table
parses into tracked rows with a `plan` field; `plan labels` matches the Plan
column; `plan lint` passes; a template without `shape` or `plan` still
compiles; focused template/parser/labels tests pass.

### S02 — plan new scaffolds milestone research by default, --slices opts out

`renderMilestoneSkeleton` in author.mjs: Question, Decision basis, Milestones
table (Milestone/Title/Tier/Plan/Depends on/State/Evidence) and a per-milestone
section carrying Kind, Condition, and Accept. `planNew` picks the shape from
the directory unless `--milestones`/`--slices` overrides; the CLI and spec
carry both flags.

**Accept.** `plan new "X" --kind research` writes the milestone skeleton and
lints clean; `--slices` writes today's skeleton; `--milestones` works in any
kind; `plan add <research> M2 "…"` appends a milestone row; the two flags
together are a usage error; focused author tests pass.

### S03 — agent guidance and generated reference describe the milestone workflow

agents/simt-agent.md and docs/guides/agent-playbook.md describe
research → milestones → plans → slices, including conditional milestones and
the small-research slice path; docs/commands and the simt-commands skill are
regenerated from the spec; CHANGELOG carries the entry.

**Accept.** `node bin/simt.mjs docs commands --yes` regenerates without drift;
the rendered guidance names only commands that exist; doc checks pass.