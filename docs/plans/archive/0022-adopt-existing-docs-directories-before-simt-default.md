# Plan 0022 — Undeclared directories adopt existing docs/<kind> before the .simt default

Status: **closed** — 2 row(s): 2 Complete · 2026-12-09

## 1. Scope

- When a directory entry omits `path` and `simt.json` declares no path for
  it, the compiler adopts an existing `docs/<kind>` directory, then
  `doc/<kind>`, and only then derives `.simt/docs/<kind>`.
- A declared path wins over adoption, unchanged. This repository declares
  its `docs/plans`, `docs/research`, `docs/reviews` paths, so its behavior
  is unchanged.
- The runtime/content boundary (ADR-304 rulings 3–4) is untouched.

## 2. Decision basis

- ADR-304 rulings 1–2 (amended 2026-12-10) — an omitted path adopts an
  existing docs/<kind> or doc/<kind> before deriving .simt/docs/<kind>;
  a declared path wins; the content namespace and boundary stand.
- ADR-013 — content is data: adoption is a resolution step over the
  template's kinds, not a hardcoded directory list.

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: adoption** | AD01 |
| **1: guidance** | AD02 |

## 4. Tracker

| ID | Slice | Lane | Tier | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| AD01 | omitted path adopts existing docs/<kind> or doc/<kind>, then derives the default; tests | — | M | — | Complete | d029f16f · test: node --test test/template.test.mjs test/config.test.mjs test/plan-author.test.mjs test/plan.test.mjs |
| AD02 | guidance, conf text, and changelog describe adoption and the override | — | S | AD01 | Complete | b3db3080 · test: node --test test/agent-references.test.mjs test/shipped.test.mjs test/mdc.test.mjs test/docs.test.mjs test/agents.test.mjs |

### AD01 — omitted path adopts existing docs/<kind> or doc/<kind>, then derives the default; tests

One resolution step beside `defaultDirectoryPath` checks the repository
root for `docs/<kind>`, then `doc/<kind>`, as directories; the first that
exists wins, otherwise the derived `.simt/docs/<kind>` applies. The check
is per kind and applies wherever a path is omitted — delivered template,
overlay, or external template. `DEFAULT_DIRECTORIES` keeps exporting the
pure derived default.

**Accept.** A repository with `docs/plans` and no declaration reads and
scaffolds plans there while other kinds derive the default; `doc/<kind>`
is adopted when `docs/<kind>` is absent; a file named `docs/<kind>` is not
adopted; a declared path beats adoption; template tests cover each branch;
the gate suite passes except the three known baseline failures.

### AD02 — guidance, conf text, and changelog describe adoption and the override

The manifest key description, the tracker template's $comment, agent
guidance, and the playbook name the adoption order and the
`plans.directories` override; CHANGELOG carries the entry; derived docs
regenerate without drift.

**Accept.** `node bin/simt.mjs docs commands --yes` regenerates without
drift; the rendered guidance names only commands that exist; doc checks pass.