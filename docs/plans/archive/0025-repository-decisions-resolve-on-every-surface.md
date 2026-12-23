# Plan 0025 — Repository decisions resolve on every surface

Status: **closed** — 8 row(s): 8 Complete · 2026-12-23

## 1. Scope

Lanes: decisions, rules, content, catalog, docs

- Every command that reads decisions answers about the repository it runs in.
  This holds from any subdirectory and with no `--root`, and `rules why`,
  `rules show`, `why`, `decide`, `conf`, `doctor` and MCP `rules_why` agree.
- A repository that keeps its records in the `simt`, `numbered`, adr-tools or
  MADR convention has them read without a `simt.json` declaration. A file the
  tool cannot read is a finding, never a silent zero.
- One unreadable record is a finding against that record. Lookups of the other
  records still answer, marked incomplete, and the gates still fail.
- A citation reaches the record its author meant, because it resolves in its
  context: a qualified `<source>:ADR-NNN` in its own source, and a bare id in
  the source of the text that holds it. Two sources holding the same number is
  not a conflict. Shipped text cites only shipped records, and its reading
  instruction names the package source.
- The repository's own rules and decisions come first. A local rule profile
  with a shipped profile's id replaces it (ADR-013). A bare decision lookup from
  the repository answers with the repository's record only.
- Content stays data (ADR-013). Detection chooses among the built-in profiles,
  and the new reading tolerance extends their closed vocabularies. No product
  branch, no expression language.

**What is broken today.** Each row was reproduced on 0.17.0 (`165c2e3f`)
against consumer repositories staged in a scratch directory, and against a
read-only copy of simt-social's `docs/adr/`.

| # | Defect | Reproduction | Consequence |
| --- | --- | --- | --- |
| F1 | `rules why` and `rules show` read the package, not the repository they run in. `whyCommand` and `showCommand` pass `flags.root ?? null`, and `loadDecisionsFor` falls back to the package root. MCP `rules_why` uses `implicitRoot()`, so the two doors disagree (ADR-126). | Consumer with `docs/decisions/ADR-001-*.md`: `rules decisions` lists `repo:ADR-001`, but `rules why repo:ADR-001` says `no decision record`, `rules why ADR-001` prints the package record, and `rules why <local-rule>` says `no rule with id`. All three answer correctly with `--root .`. | The reported defect. It cannot show in this checkout, whose working directory is the package root. `test/decision-mcp.test.mjs` passes `--root` to the CLI, so no test runs the command the way a consumer does (dev:ADR-031). |
| F2 | An undeclared source always reads with profile `simt`, and `readDecisionSource` drops every file that profile cannot identify, with no finding. | `docs/adr/001-*.md`, the `numbered` convention plan 0012 shipped a profile for: `conf show` resolves `repo docs/adr profile=simt`, no record is read, and `conf lint`, `decide lint` and `doctor` all report ok. | Every repository record is invisible, silently. simt-social reads 0 of 8. |
| F3 | `decide` scaffolds with the source's profile, so under F2 it uses the wrong convention. | Same fixture: `decide "x"` proposes `docs/adr/ADR-001-x.md` beside `001-*.md`. | A second ADR-001 in a second format. |
| F4 | Directory detection takes the first candidate that exists, and the candidates leave out `doc/adr`. | `doc/adr/0001-*.md` (adr-tools' default) resolves to `docs/decisions`. An empty `docs/decisions` beside a populated `docs/adr` wins the same way. | Records invisible. |
| F5 | Each built-in profile accepts one status form and one heading separator. | With `decisions.profile: numbered` declared, simt-social reads 6 of 8: one record has a `## Status` section, the other `# ADR 005 — …` with `**Status:** Accepted`. adr-tools and MADR records fail on status alone. | Real corpora drift, and under F6 each drift refuses the whole corpus. |
| F6 | One unreadable record refuses the corpus. `rules why` and `why` exit 3 for every id, and the remedy names no command. | Same copy: `rules why ADR-007 --root .` and `why repo:ADR-007` both exit 3 on `004-*.md`. | A repository can read none of its records until it repairs all of them. |
| F7 | Shipped rule text cites records the package does not ship. `rules/work/decisions.md` gives `repo:ADR-001` and a `simt:` citation of record 151 as examples, and `citations()` binds both as provenance. Record 151 is no longer shipped: it is dev:ADR-151 in this repository's own source (ADR-305). | Consumer with its own `repo:ADR-001`: `rules why repo:ADR-001` prints `restates work/decisions`, and `rules why work/decisions` lists that record as settling the rule and the record-151 citation as MISSING. | False provenance in every adopted repository, against ADR-269 ruling 6. The citation sweep in `test/rules.test.mjs` covers `docs/`, not rule bodies. |
| F8 | The projected instruction for reading a rule's citation drops its context. It is bare: `simt rules why ADR-NNN` in `rules/core.md`, `simt rules why <ADR-NNN>` in `agents/simt-agent.md`. Bare lookup is repository-first (ADR-269 ruling 6). | Once F1 and F2 are fixed, a repository with its own `ADR-001` follows `(ADR-001)` in its rules region to its own record. simt-social shares 7 of its 8 numbers with the package, and this checkout shares 17. Here `rules why ADR-305` prints `dev:ADR-305`, while `AGENTS.md` means the package record. | The reader of a shipped citation lands on a repository record that the citation never meant. |

**Not in this plan.**

- `rules list` without `--root` stays the package catalogue. Its documented
  contract is that `--root` turns the catalogue into the selection, so a
  repository's `.simt/profiles/` rules appear only with `--root`. Changing that
  is a separate contract question.
- `init` and `sync` do not write a detected profile into `simt.json`. Detection
  is deterministic from filenames, and `simt conf set decisions.profile` stays
  the one writer that pins a profile (ADR-270 ruling 2).
- No linter for bare citations in a repository's own prose. Whether `ADR-305` in
  hand-written text means the package or the repository is the author's intent,
  not a fact the tool can read. Naming the context is the author's job; RD07
  makes the shipped text name it, and RD08 does the same for this repository.
- No change to how authority resolves: supersession, digests, conflicts and
  ADR-310 stand.
- simt-social's records are not edited. After RD04 and RD05 it reads 8 of 8
  unchanged. RD08 measures that on a scratch copy and deletes the copy
  afterwards (dev:ADR-313).

## 2. Decision basis

- ADR-269: decisions are source-qualified. Bare lookup is repository-first only
  when exactly one repository source has the id, and shipped rule citations are
  bound to `simt` (ruling 6). One effective view drives every surface
  (ruling 7). F1 and F7 break these rulings; they need no new ones.
- ADR-270: configuration is typed data, profiles are closed vocabularies
  (ruling 3), and auto-detection never substitutes for an invalid declaration
  (ruling 5). RD04 detects only where nothing is declared.
- ADR-126: one logic, two doors. CLI and MCP must give the same answer to the
  same question (F1).
- ADR-013: a new convention arrives as data, not as an engine branch.
- ADR-304: a document kind adopts an existing `docs/<kind>` or `doc/<kind>`.
  Decision-directory detection follows the same reading (F4).
- ADR-305, ADR-310: this repository has two sources. The rulings below are
  package decisions, so they are filed by hand in `docs/decisions/`.
- ADR-317, ADR-318: the generated decision index follows the records. RD01
  regenerates the package index.
- ADR-333: every new finding is a row of the finding table, with a severity and
  a remedy.
- dev:ADR-031: the acceptance tests run the CLI from a staged consumer at a path
  with no siblings, with no `--root`.
- New package decision (RD01): states the contract in the table below. RD01
  files it by hand under the next shipped number. This plan does not reserve a
  number, because `test/rules.test.mjs` fails a plan that cites a number with no
  record.

**Owner's rulings (2026-12-15).** D1, D3 and D4 take the recommended option.
D2 is settled by the owner's context rule: `simt` decisions are cited as
`simt:ADR-NNN` and a repository's in its own source, so a shared number is not a
conflict when citations name their context. Within that rule the repository's
own rules and decisions come first: a bare lookup from the repository resolves
to the repository's record and shows only that one. A package decision is
replaced only through an explicit supersession edge (ADR-269 ruling 3), never by
a shared number. This checkout's 17 numbers shared between `dev` and `simt` need
no renumbering; RD08 qualifies the citations in this repository's own prose that
mean the package record.

| # | Question | Confirmed | Alternative, and why not |
| --- | --- | --- | --- |
| D1 | How does an undeclared source choose its profile? | The built-in profile whose filename style every record-shaped file matches: `ADR-NNN-*.md` gives `simt`, and `NNN-*.md` gives `numbered`. If styles are mixed, the source reads nothing until `decisions.profile` is declared, and a blocking `decision-profile-ambiguous` finding says so. A record-shaped file the active profile cannot identify gets a warning, `decision-file-unrecognized`. | Parse with every profile and keep whichever reads the most files. That is a score nobody declared, and once RD05 tolerates more forms, two profiles can read the same file. |
| D2 | What does a bare `ADR-NNN` lookup show when another source holds the same id? | Context decides. A bare lookup from the repository resolves to the repository's record and prints only that one; JSON `matches` still names every source that holds the id. A bare citation inside shipped text is in the package's context and binds to `simt` (ADR-269 ruling 6). The shipped reading instruction names the context: `simt rules why simt:ADR-NNN`. | Print an `also` line for each other source, or refuse bare lookups as ambiguous. Both treat a shared number as a conflict, which it is not when citations carry their context. |
| D3 | What does one unreadable record do to lookups? | It is a finding against that record. Lookups of other records answer, exit 0, and carry `incomplete`, which names the unread files and the remedy `simt decide lint`. A lookup of the unread record names its parse error. `decide lint`, `check`, the gates and the index writer still fail. A configuration that is invalid or escapes the repository still refuses repository authority (ADR-270 ruling 5). | Keep refusing the whole corpus, as today. It fails closed, but the repository can read none of its records until it repairs all of them, and the refusal hides which. |
| D4 | Which status and heading forms do the built-in profiles accept? | Status comes from a `Status:` line, a `**Status:**` line, the first paragraph under `## Status`, or a YAML frontmatter `status:`. Two forms that disagree are a finding. Both heading styles accept `:`, `—`, `–` and `-` as separators. A heading `N. Title` whose number is the file's reads as `Title`. `Decision Outcome` is a ruling-section alias of `numbered`. A filename id that disagrees with the heading id stays a finding. | A custom JSON profile per repository. The vocabulary cannot express these forms today, and these are the common conventions, not one repository's. |

## 3. Waves

| Wave | Slices |
| --- | --- |
| **0: contract, and defects under rulings already in force** | RD01, RD02, RD03 |
| **1: discovery** | RD04 |
| **2: reading** | RD05, RD06 |
| **3: citations** | RD07 |
| **4: guidance and acceptance** | RD08 |

## 4. Tracker

| ID | Slice | Lane | Tier | Files | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| RD01 | package decision: repository decisions are found, read and cited without configuration | decisions | S | `docs/decisions/`, `docs/decisions-index.md` | — | Complete | 5eaf6d363d74b22509f2574baec8ef5fedbf4fdb · test: node --test test/decisions-index.test.mjs test/shipped-decisions.test.mjs test/rules.test.mjs (33/33) |
| RD02 | rules why and rules show read the repository they run in | rules | M | `src/commands/rules.mjs`, `test/rules-why-root.test.mjs`, `test/decision-mcp.test.mjs` | — | Complete | 2ef554717ed19f30d2b92fc477cb84ff06931fbd · test: node --test test/rules-why-root.test.mjs test/decision-mcp.test.mjs test/rules-catalogue.test.mjs test/rules.test.mjs (47/47) |
| RD03 | shipped rule text cites only shipped records | content | S | `rules/work/decisions.md`, `test/shipped-decisions.test.mjs` | — | Complete | 7a50b71b479ec83ae944d0911e439029c31b28ea · test: node --test test/shipped-decisions.test.mjs test/rules.test.mjs (32/32) |
| RD04 | an undeclared source is found and read with the profile its files match | catalog | L | `src/decisions/records.mjs`, `src/decisions/source.mjs`, `src/decisions/config.mjs`, `src/decisions/catalog.mjs`, `src/index/decision-store.mjs`, `src/kernel/finding-rows/decisions.mjs`, `src/commands/conf.mjs`, `src/commands/doctor-decisions.mjs`, `test/decisions-detect.test.mjs` | RD01 | Complete | f59970f969a4685f210377591374f54e48c631c0 · test: node --test on every decision, decide, conf, doctor, finding, index, why, rules, mcp, prbody, docs and retrieval-baseline test file (771/771) |
| RD05 | built-in profiles read the status and heading forms real corpora use | catalog | M | `src/decisions/profile.mjs`, `src/decisions/index.mjs`, `test/decisions.test.mjs` | RD01, RD04 | Complete | c42a7b0734bb6aae45008407e3bbcd4045d4a514 · test: node --test on 113 decision, rules, why, index, brief, mcp, commit and template test files (820/820) |
| RD06 | an unreadable record is a finding against itself, not a refusal of the corpus | rules | M | `src/commands/rules.mjs`, `src/commands/why.mjs`, `src/commands/why-subjects.mjs`, `src/mcp/schemas.mjs`, `test/decision-incomplete.test.mjs` | RD01, RD02 | Complete | bdaedb9e83472d3e267cdc7937aa58421dcae83e · test: node --test on the 43 why, rules, decision, mcp, spec, docs and retrieval-baseline test files (452/452) |
| RD07 | a citation reaches the record its author meant | rules | M | `src/commands/rules.mjs`, `src/commands/why-subjects.mjs`, `rules/core.md`, `agents/simt-agent.md`, `AGENTS.md`, `test/decision-context.test.mjs` | RD01, RD03, RD06 | Complete | 60a54496fb40f912390133432ed926a48c018607 · test: simt gate --changed over 363 test files (3756 pass, 0 fail, 1 skipped) |
| RD08 | guidance, this repository's own citations, and consumer acceptance | docs | S | `CHANGELOG.md`, `AGENTS.md`, `docs/commands/`, `docs/reference/`, `skills/simt-commands/SKILL.md` | RD04, RD05, RD06, RD07 | Complete | 209bd0b88f7af667695756106a7258a582aec9f8 · test: node --test on the rules, docs, decide, detect and shipped-decisions test files (91/91); consumer acceptance, 8 of 8 records undeclared |

### RD01 — package decision: repository decisions are found, read and cited without configuration

The owner settled D1–D4 (section 2). Write the record by hand in
`docs/decisions/` under the next shipped number, with `Status: accepted`. Its
rulings:

1. An undeclared source chooses its built-in profile by filename style (D1).
   A declared profile is never replaced by detection.
2. Directory detection picks the candidate that holds record-shaped files. The
   candidates are the four existing paths plus their `doc/` spellings
   (doc/decisions, doc/adr, doc/adrs). If several candidates hold
   records, that is a blocking `decision-source-ambiguous` finding, never
   first-wins. If none does, the first existing candidate stays the default,
   because `decide` needs a directory to create in.
3. A record-shaped file is a `.md` whose name begins with a number, or with
   `ADR` and a number. A record numbered 0 is a template, not a record.
4. The status and heading forms in D4.
5. One unreadable record does not refuse the corpus (D3).
6. A citation resolves in its context (D2). A qualified id resolves in its
   source. A bare lookup from the repository resolves to the repository's
   record and shows only that one. A bare citation in shipped text binds to
   `simt`, and the shipped instruction for reading one names `simt`. A shared
   number is not a conflict, and replacing a package decision still takes an
   explicit edge.

Use ADR-269 and ADR-270 as its basis. Write it as a new record and leave both of
those unchanged: ruling 1 applies only where ADR-270 ruling 5 has nothing to
apply to, and ruling 6 keeps ADR-269 ruling 6's resolution order. Set
`simt-affects` to the files of RD02–RD07. Name no repository from this estate;
the shipped-decisions suite fails a shipped record that does. Regenerate
the package index with `node bin/simt.mjs rules decisions --yes`.

**Accept.** `simt rules why simt:ADR-NNN` (the new number) prints every ruling
with `--all`. The package index has the row. `simt check` reports no new
decision finding.

**Files.** `docs/decisions/`, `docs/decisions-index.md`

**Verify.** `node bin/simt.mjs rules why simt:ADR-NNN --all`, `node --test test/decisions-index.test.mjs test/shipped-decisions.test.mjs test/rules.test.mjs`

### RD02 — rules why and rules show read the repository they run in

This is the reported defect, and it needs no new ruling: ADR-269 ruling 7 and
ADR-126 already require it. `whyCommand` and `showCommand` resolve their root
with `commandRoot(flags)`, as `rules decisions` already does, so they read the
repository the working directory belongs to. `listCommand` keeps
`flags.root ?? null` (see Not in this plan). `rulesWhyFacts` keeps its
signature; MCP already passes `implicitRoot()`.

An unknown source prefix is answered with the repository's own sources. In this
checkout, `rules why repo:ADR-305` currently prints `no decision record`; it
should say `no decision source "repo"; this repository's sources are simt, dev`
and give the remedy `simt rules why dev:ADR-305` when that record exists.

**Accept.** A new test stages a consumer at a path with no siblings
(with test/fixture.mjs), holding docs/decisions/ADR-001-a.md and
.simt/profiles/a-rule.md citing `(ADR-001)`. It runs the CLI with `cwd` set to
that repository and no `--root`, and checks that:

- `rules why repo:ADR-001` prints the repository record;
- `rules why ADR-001` prints the repository record, and only that one;
- a local profile with the same id as a shipped one is the one `rules show`
  prints, with the shadow named (ADR-013);
- `rules why <rule>` and `rules show <rule>` find the local rule and bind its
  citation to `repo:ADR-001`;
- the same answers come from a subdirectory of the consumer;
- `rules why repo:ADR-001 --json` from the CLI and `rules_why` from MCP return
  the same `key`, `effective` and `matches`, both without `--root`;
- a `repo:` prefix in a repository whose only source is `dev` names the
  declared sources.

The existing `rules why` tests in this checkout still pass.
`test/decision-mcp.test.mjs` compares the CLI and MCP without `--root` as well
as with it.

**Files.** `src/commands/rules.mjs`, `test/rules-why-root.test.mjs`, `test/decision-mcp.test.mjs`

**Verify.** `node --test test/rules-why-root.test.mjs test/decision-mcp.test.mjs test/rules-catalogue.test.mjs`

### RD03 — shipped rule text cites only shipped records

This is a content defect against ADR-269 ruling 6 and needs no new ruling.
Rewrite the citation example in `rules/work/decisions.md` so that it cites
nothing that does not exist. Name the package source and point to the command
that lists the repository's own source id:

> Cite `<source>:ADR-NNN` when provenance matters: `simt` for a package
> decision, and the id `simt conf show decisions` lists for one of this
> repository's own.

Add a test to `test/shipped-decisions.test.mjs`. It requires every decision id
in a shipped rule body (every rule file under rules/, and
agents/simt-agent.md) to be either bare or `simt:`, and to name a shipped
package record. It must fail on the current text before the fix lands.

This changes shipped rule text, so every adopted region goes stale until
`simt sync --yes`. The commit states that no behaviour is invalidated: the
provenance a reader sees loses one false entry and one missing one.

**Accept.**

- The new test fails before the edit and passes after it.
- In a consumer with its own `repo:ADR-001`, `rules why work/decisions`
  lists only `simt:` records, and `rules why repo:ADR-001` reports that no
  rule restates it.
- Render the region for a fixture consumer and read it as that consumer's
  agent: the citation line names a command that exists there.

**Files.** `rules/work/decisions.md`, `test/shipped-decisions.test.mjs`

**Verify.** `node --test test/shipped-decisions.test.mjs test/rules.test.mjs`, `node bin/simt.mjs sync --yes`, `node bin/simt.mjs check`

### RD04 — an undeclared source is found and read with the profile its files match

Implements RD01 rulings 1–3. The record-file filter is written twice today: in
`readDecisionSource` (`src/decisions/catalog.mjs`) and in the source facts of
`src/index/decision-store.mjs`. Detection would be a third copy, so extract one
enumerator, `src/decisions/records.mjs`, and use it in all three places. It
returns the record-shaped files of a directory, each with the identity under a
given profile or the reason it has none.

- **Source resolution** (`src/decisions/source.mjs`,
  `src/decisions/config.mjs`). When `decisions` declares
  no `dir` and no `sources`, choose the directory by ruling 2. When it declares
  no `profile`, choose the profile by ruling 1. The resolved source carries
  `profileOrigin: "declared" | "detected" | "default"` and
  `dirOrigin` the same way. A declared value is used as written.
- **Findings.** Add `decision-profile-ambiguous` and
  `decision-source-ambiguous` (blocking) and `decision-file-unrecognized`
  (warning) to the finding table, with remedies a consumer can run:
  `simt conf set decisions.profile <id> --yes` and
  `simt conf set decisions.dir <path> --yes`. `conf lint`, `decide lint`,
  `check` and `doctor` report them.
- **Surfaces.** `conf show` prints `profile=numbered (detected)`. `doctor`
  prints the profile, its origin and the number of unrecognized files. `decide`
  needs no change, because it already scaffolds with `source.profile`; the
  tests assert it.
- **Basis.** The decision store's source digest already includes
  `source.profile`. Check that it also covers the enumerator's unrecognized
  files, so that adding one invalidates a warm cache rather than hiding the
  finding.

**Accept.** `test/decisions-detect.test.mjs` stages consumers with no
simt.json and runs the CLI from inside each:

- docs/adr/001-a.md and docs/adr/002-b.md (numbered): `rules decisions`
  lists `repo:ADR-001` and `repo:ADR-002`. `conf show` reports
  `profile=numbered (detected)`. A dry-run `decide "x"` proposes
  docs/adr/003-x.md with `# ADR 003: x`.
- doc/adr/0001-a.md is detected.
- An empty docs/decisions beside a populated docs/adr resolves to
  docs/adr. Two populated candidates give `decision-source-ambiguous` and no
  records.
- ADR-001-a.md beside 002-b.md gives `decision-profile-ambiguous`, no
  records, and the `conf set` remedy.
- README.md, index.md, adr-template.md and 0000-template.md are
  ignored.
- 12-x.md under `numbered` raises `decision-file-unrecognized`.
- A declared `decisions.profile: simt` over numbered files is not overridden:
  each file is reported as unrecognized.
- The existing decision suites pass, which shows that explicitly declared
  sources, this checkout's `dev` source among them, are unchanged.

**Files.** `src/decisions/records.mjs`, `src/decisions/source.mjs`, `src/decisions/config.mjs`, `src/decisions/catalog.mjs`, `src/index/decision-store.mjs`, `src/kernel/finding-rows/decisions.mjs`, `src/commands/conf.mjs`, `src/commands/doctor-decisions.mjs`, `test/decisions-detect.test.mjs`

**Verify.** `node --test test/decisions-detect.test.mjs test/decision-catalog.test.mjs test/decisions-config.test.mjs test/decision-diagnostics.test.mjs test/index-decisions.test.mjs test/conf.test.mjs`

### RD05 — built-in profiles read the status and heading forms real corpora use

Implements RD01 ruling 4 (D4) inside the closed vocabulary:

- `statusParagraph` reads the four status forms in a fixed order, and reports
  a finding when two present forms disagree.
- `decisionHeading` accepts the separator set for both heading styles, and
  strips a leading `N. ` that matches the file's number.
- `numbered` gains `Decision Outcome` as a ruling-section alias. This is a data
  change to `BUILTIN_DECISION_PROFILES`.

Package records must parse exactly as before. The proof is that the package
index regenerates with no diff.

**Accept.** Fixture records in `test/decisions.test.mjs`, which reproduce the
shapes F5 found:

- `## Status` / `Accepted`, `**Status:** Accepted (2026-08-07)`, frontmatter
  `status: accepted` and `Status: accepted` each read as accepted.
- `# ADR NNN — Title` reads under `numbered`, and `# ADR-NNN: Title` under
  `simt`.
- An adr-tools record (0001-record-architecture-decisions.md,
  `# 1. Record architecture decisions`, `## Status`) reads as `repo:ADR-001`
  titled `Record architecture decisions`.
- A MADR record (frontmatter `status:`, title-only heading,
  `## Decision Outcome`) reads as accepted, with a ruling.
- `Status: accepted` beside `## Status` / `Rejected` is a finding.
- A filename id that disagrees with the heading id is still a finding.
- `node bin/simt.mjs rules decisions --yes` leaves the package index
  (docs/decisions-index.md) unchanged.

**Files.** `src/decisions/profile.mjs`, `src/decisions/index.mjs`, `test/decisions.test.mjs`

**Verify.** `node --test test/decisions.test.mjs test/decision-catalog.test.mjs test/rules.test.mjs test/shipped-decisions.test.mjs`, `node bin/simt.mjs rules decisions --yes && git diff --exit-code docs/decisions-index.md`

### RD06 — an unreadable record is a finding against itself, not a refusal of the corpus

Implements RD01 ruling 5 (D3). `loadDecisionsFor` in
`src/commands/rules.mjs` and the decision lookups in `why` stop treating every read error in
`decisionReadErrors` as a refusal:

- `decision-config-invalid` and `decision-source-escape` still refuse
  repository authority, and the package baseline stays readable
  (ADR-270 ruling 5).
- Per-record read errors (`decision-profile-invalid`, `decision-id-mismatch`,
  and a per-record `decision-read-bound-exceeded`) become an `incomplete` list
  of `{ key, path, detail }`. The key comes from the filename, which the
  enumerator identified. A lookup of another record answers with that list; in
  text it is one `incomplete` line per file plus the remedy
  `run: simt decide lint`.
- A lookup of an unread record exits USAGE with its parse error, not
  `no decision record`.
- `refreshRepositoryIndex` keeps refusing a partial read, because writing the
  index over a full one would lose rows.
- `src/mcp/schemas.mjs` adds `incomplete` to the `rules_why` output schema.

**Accept.** `test/decision-incomplete.test.mjs` stages a consumer with
docs/adr/001-good.md and a malformed docs/adr/002-bad.md, and checks that:

- `rules why repo:ADR-001` and `why repo:ADR-001` exit 0, print the record, and
  name docs/adr/002-bad.md as incomplete with the remedy;
- `--json` and MCP `rules_why` carry the same `incomplete`;
- `rules why repo:ADR-002` exits 2 and names the parse error;
- `decide lint` and `check` still fail;
- an invalid `decisions.dir` still refuses repository records, and
  `rules why simt:ADR-001` still answers.

**Files.** `src/commands/rules.mjs`, `src/commands/why.mjs`, `src/commands/why-subjects.mjs`, `src/mcp/schemas.mjs`, `test/decision-incomplete.test.mjs`

**Verify.** `node --test test/decision-incomplete.test.mjs test/decision-mcp.test.mjs test/rules-catalogue.test.mjs test/decision-brief-impact.test.mjs test/decision-authority.test.mjs`

### RD07 — a citation reaches the record its author meant

Implements RD01 ruling 6 (D2), and holds the code to ADR-269 ruling 6:

- **Bare lookup.** `rules why ADR-NNN` and `why ADR-NNN` from the repository
  print the repository's record only, with no line for another source that
  holds the number. JSON keeps `matches`, so a tool can still see them.
- **Shipped provenance.** For a rule that is not `local`, `citations` keeps only
  `simt:` and bare ids. A qualified id from another source in shipped text is
  never provenance; RD03's test keeps such text out.
- **Shipped instruction.** Change the reading instruction in `rules/core.md` to
  `simt rules why simt:ADR-NNN`, and the one in `agents/simt-agent.md` to
  `simt rules why <source:ADR-NNN>`. Run `node bin/simt.mjs sync --yes` so this
  repository's own region follows.

The `rules/core.md` edit is projected into every repository. The commit states
which behaviour it invalidates: none. The instruction now leads to the record
the citation meant in a repository that has its own record with the same
number, and every adopted region reports stale until `simt sync --yes`.

**Accept.** `test/decision-context.test.mjs` stages a consumer with
docs/decisions/ADR-001-a.md, and checks that:

- `rules why ADR-001` prints the repository record and nothing about
  `simt:ADR-001`;
- `rules why simt:ADR-001` prints the package record;
- `rules why core` binds `ADR-001` to `simt:ADR-001`.

Render the region for that consumer and read it as its agent: following
`(ADR-001)` with the printed instruction reaches the package record.

**Files.** `src/commands/rules.mjs`, `src/commands/why-subjects.mjs`, `rules/core.md`, `agents/simt-agent.md`, `AGENTS.md`, `test/decision-context.test.mjs`

**Verify.** `node --test test/decision-context.test.mjs test/rules-catalogue.test.mjs test/rules.test.mjs`, `node bin/simt.mjs sync --yes`, `node bin/simt.mjs check`

### RD08 — guidance, this repository's own citations, and consumer acceptance

- Add a CHANGELOG entry that names no repository from this estate.
- Regenerate the command reference and the `simt-commands` skill with
  `node scripts/docs-commands.mjs --yes`, if any help text changed.
- In `AGENTS.md`'s hand-written part, qualify the citations that share a number with
  this repository's `dev` source, and that therefore resolve to the wrong record
  under bare lookup: `ADR-305` becomes `simt:ADR-305`, and `ADR-310` becomes
  `simt:ADR-310`.

End-to-end acceptance, run as a consumer runs the tool, from outside this
checkout:

- Stage a consumer at a path with no siblings, holding a numbered corpus with
  F5's shapes, a local rule, and a number the package also holds.
- From its root and from a subdirectory, with no `--root`, run `rules why`,
  `rules show`, `why`, `decide` (dry run), `conf show`, `conf lint`, `doctor`
  and MCP `rules_why`.
- Copy simt-social's docs/adr directory into a scratch repository with no
  simt.json. Confirm that `rules decisions` lists all 8 records and that
  `decide lint` is clean.
- Delete the scratch copies afterwards (dev:ADR-313).

**Accept.** Every command above answers about the consumer and agrees with the
others. The scratch copy reads 8 of 8 with no declaration. `simt check` is
clean here after `simt sync --yes`.

**Files.** `CHANGELOG.md`, `AGENTS.md`, `docs/commands/`, `docs/reference/`, `skills/simt-commands/SKILL.md`

**Verify.** `node scripts/docs-commands.mjs --check`, `node --test test/rules.test.mjs test/shipped-decisions.test.mjs`, `npm run lint`, `node bin/simt.mjs check`
