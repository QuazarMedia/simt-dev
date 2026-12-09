# Decisions

Architecture decision records for the SIMT development ecosystem. One canonical home per
decision; nothing here is duplicated into a repo's `AGENTS.md`.

A decision is superseded by writing a new ADR with a higher number and editing the old
record's status line — never by editing the ruling in place.

This table is generated from the records: `simt rules decisions --yes` writes it, and
`test/decisions-index.test.mjs` fails when it drifts. The history behind the numbers is
in [architecture/history.md](architecture/history.md).

| ADR | Decision | Status |
|---|---|---|
| [001](decisions/ADR-001-push-requires-approval.md) | Push requires explicit approval | accepted · 2026-10-05 · affects all repos |
| [002](decisions/ADR-002-refactor-blast-radius.md) | Blast radius bounds refactoring; a third copy is a defect | accepted · 2026-10-05 · affects all repos |
| [003](decisions/ADR-003-test-breadth.md) | Focused tests are the default; a full suite needs a named trigger | accepted · 2026-10-05 · affects all repos |
| [004](decisions/ADR-004-hook-owns-format.md) | The hook owns format and lint for staged files | accepted · 2026-10-05 · affects all repos |
| [005](decisions/ADR-005-file-length.md) | File length is two tiers: 400 review trigger, 1000 hard ceiling | superseded by ADR-300 · 2026-10-05 · affects all repos |
| [006](decisions/ADR-006-coverage-bar.md) | Evidence discipline is central; the numeric bar is per-repo | accepted · 2026-10-05 · affects all repos |
| [007](decisions/ADR-007-section-skeleton.md) | One canonical section skeleton | accepted · 2026-10-05 · affects all repos |
| [008](decisions/ADR-008-verdict-vocabulary.md) | One review verdict vocabulary: three values | accepted · 2026-10-05 · affects all repos |
| [009](decisions/ADR-009-skill-layout.md) | Skills are `<name>/SKILL.md` with mandatory frontmatter | accepted · 2026-10-05 · affects all repos · ruling 4 superseded by ADR-112 |
| [010](decisions/ADR-010-runner-invocation.md) | Invoke tools through the repo's own runner, never a package runner | accepted · 2026-10-05 · affects all repos |
| [011](decisions/ADR-011-windows-support.md) | Windows is supported from v1 | superseded by ADR-012 · 2026-10-05 |
| [012](decisions/ADR-012-drop-windows-support.md) | Windows support is dropped; POSIX only | accepted · 2026-10-05 · supersedes ADR-011 |
| [013](decisions/ADR-013-genericity-by-facts-and-local-profiles.md) | Genericity comes from emitted facts and repo-local profiles, not from a bigger hardcoded tag table | accepted · 2026-10-05 |
| [014](decisions/ADR-014-workspace-is-configuration.md) | The workspace is configuration, and a single repo is a first-class case | accepted · 2026-10-05 · ruling 1 superseded by ADR-119 |
| [015](decisions/ADR-015-a-source-is-content-not-a-location.md) | A source is identified by its content; the repository is a location, not a precondition | accepted · 2026-10-05 |
| [016](decisions/ADR-016-a-divergent-rule-is-retired-not-merged.md) | A divergent rule is retired, not merged | accepted · 2026-10-06 · one ruling narrowed by ADR-045 |
| [017](decisions/ADR-017-a-declared-gate-must-be-runnable.md) | A declared gate must be one the repo can actually run | accepted · 2026-10-06 |
| [018](decisions/ADR-018-an-unset-hooks-path-is-not-an-absent-hook.md) | An unset hooks path is not an absent hook | accepted · 2026-10-06 |
| [019](decisions/ADR-019-a-declared-command-is-the-runner.md) | A declared command is the runner; the remedy must be one the reader can take | accepted · 2026-10-07 |
| [020](decisions/ADR-020-a-rule-is-written-per-surface-and-pointed-not-copied.md) | A rule is written per surface, and pointed at — never copied | accepted · 2026-10-07 |
| [021](decisions/ADR-021-one-surface-per-repo.md) | One surface per repo, chosen or defaulted | accepted · 2026-10-07 · ruling 3 superseded by ADR-046 |
| [022](decisions/ADR-022-a-key-simt-dev-reads-is-prefixed.md) | A key simt-dev reads is prefixed `simt-` | accepted · 2026-10-08 |
| [023](decisions/ADR-023-the-gate-ships-as-a-file-the-repo-owns.md) | The gate ships as a file the repo owns | accepted · 2026-10-06 · ruling 2 superseded by ADR-024, which carves out this repository's own copy; rulings 3 and 4 narrowed by the same record to every repository except this one. The text below is left as it was accepted. |
| [024](decisions/ADR-024-simt-dev-overwrites-its-own-gate-file.md) | simt-dev overwrites its own gate file, and no repository else's | accepted · 2026-10-06 |
| [025](decisions/ADR-025-a-baseline-is-a-region-in-a-file-the-repo-owns.md) | a baseline is a region in a file the repo owns, and only a file that can hold one | accepted · 2026-10-06 · rulings 1 and 2 narrowed by ADR-026 · ruling 8 withdrawn by ADR-048 |
| [026](decisions/ADR-026-a-config-without-a-region-is-a-file-the-repo-owns.md) | a config whose grammar cannot hold a region is a file the repo owns | accepted · 2026-10-06 |
| [027](decisions/ADR-027-the-one-gitattributes-line-that-is-neither-dangerous-nor-empty.md) | the one gitattributes line that is neither dangerous nor empty | accepted · 2026-10-06 |
| [028](decisions/ADR-028-a-base-file-is-a-floor-so-the-disagreement-it-cannot-repair-becomes-a-check.md) | a base file is a floor, so the disagreement it cannot repair becomes a check | accepted · 2026-10-07 |
| [029](decisions/ADR-029-the-pins-a-repository-declares-are-its-own.md) | the pins a repository declares are its own, so a check reports them and never writes them | accepted · 2026-10-07 |
| [030](decisions/ADR-030-what-a-plan-does-not-ship-is-a-decision-with-a-record.md) | what a plan does not ship is a decision with a record, not a silence | accepted · 2026-10-07 |
| [031](decisions/ADR-031-the-suite-stages-the-environment-it-needs.md) | the suite stages the environment it needs, because a test that inherits the author's directory is not evidence | accepted · 2026-10-08 |
| [032](decisions/ADR-032-provenance-is-a-content-digest-not-a-commit.md) | provenance is a digest of the content that leaves this package, not a commit id | accepted · 2026-10-08 · ruling 1 narrowed by ADR-054 |
| [034](decisions/ADR-034-a-staged-tool-refuses-a-partially-staged-file.md) | A staged tool refuses a partially staged file rather than staging around it | accepted · 2026-10-08 · affects every repo with a pre-commit hook |
| [035](decisions/ADR-035-one-write-decision-and-one-json-document.md) | One place decides whether a run may write, and one document says whether it did | accepted · 2026-10-08 · affects every command that writes or reports · ruling 5 superseded by ADR-226 |
| [036](decisions/ADR-036-a-writer-that-writes-says-so-and-the-instructions-naming-it-move-with-it.md) | A command that writes says so, and every instruction that names it moves with it | accepted · 2026-10-08 · affects sync, every remedy naming it, and the generated-region note shipped into every consumer repository |
| [037](decisions/ADR-037-unchanged-means-writing-would-not-change-a-byte.md) | `unchanged` means writing would not change a byte, not that the body matches | accepted · 2026-10-08 · affects every generated region, in every file style |
| [038](decisions/ADR-038-the-gate-filter-belongs-to-every-manifest-writer.md) | The gate filter belongs to every writer of a manifest, not to `init` | accepted · 2026-10-08 · amends ADR-017 ruling 1 · affects every code path that calls buildManifest |
| [039](decisions/ADR-039-a-ci-step-runs-a-form-that-can-fail.md) | A gate a CI step runs must have a form that can fail, and a refusal is a failure | accepted · 2026-10-08 · affects ci, its own workflow copy, and any command a workflow runs |
| [040](decisions/ADR-040-the-last-writer-that-wrote-by-default-was-not-the-one-named.md) | The last writer that wrote by default was not the one named | accepted · 2026-10-08 · affects simt hooks install, every remedy naming it, and the shim it installs |
| [041](decisions/ADR-041-the-suite-installs-the-package-in-order-to-test-it.md) | The suite installs the package in order to test it | accepted · 2026-10-08 |
| [042](decisions/ADR-042-a-declared-glob-must-match-a-path-built-from-it.md) | A declared glob must match a path built from it | accepted · 2026-10-08 · ruling 1 superseded by ADR-053 |
| [043](decisions/ADR-043-a-keyword-is-a-phrase-and-two-letters-is-a-word.md) | A keyword is a phrase, and two letters is a word | accepted · 2026-10-08 |
| [044](decisions/ADR-044-compatibility-is-not-evidence.md) | Compatibility is not evidence, and a resolver nobody measured is merely felt | accepted · 2026-10-08 · affects what skills brief and skills find return |
| [045](decisions/ADR-045-a-dashboard-that-counts-a-defect.md) | A dashboard that counts a defect and will not name it is worse than one that does not count it | accepted · 2026-10-08 · amends ADR-016 · affects what compare reports and exits on |
| [046](decisions/ADR-046-one-rule-one-copy.md) | One rule, one copy: a reader that reads AGENTS.md must not also get the file | accepted · 2026-10-08 · supersedes ADR-021 ruling 3 · settles P7's context-budget question |
| [047](decisions/ADR-047-a-profile-selects-on-what-a-repository-runs-on.md) | A profile selects on what a repository runs on, not on what it is written in | accepted · 2026-10-09 · refines ADR-013 ruling 1 |
| [048](decisions/ADR-048-a-baseline-carries-only-keys-a-reader-honours.md) | a baseline carries only keys a reader honours | accepted · 2026-10-09 · amends ADR-025 (withdraws ruling 8, corrects its context) |
| [049](decisions/ADR-049-a-ruling-that-a-later-record-moved-says-so-where-it-is-printed.md) | a ruling that a later record moved says so where it is printed | accepted · 2026-10-09 |
| [050](decisions/ADR-050-a-byte-count-is-not-a-region-and-updated-is-not-a-change-of-rules.md) | a byte count is not a region, and `updated` is not a change of rules | accepted · 2026-10-09 |
| [051](decisions/ADR-051-a-pointer-is-the-readers-only-route-so-it-is-not-a-convenience.md) | a pointer is the reader's only route, so it is not a convenience | accepted · 2026-10-09 |
| [052](decisions/ADR-052-a-dependency-is-counted-against-the-budget-and-there-is-one-budget.md) | a dependency is counted against the budget, and there is one budget | superseded by ADR-226 · 2026-10-09 |
| [053](decisions/ADR-053-the-node-floor-is-22-20-0.md) | The Node floor is 22.20.0 | accepted · 2026-10-10 · ruling 1 superseded by ADR-271 |
| [054](decisions/ADR-054-the-digest-covers-every-byte-that-leaves-the-package.md) | The digest covers every byte that leaves the package, and a cause is read off the body | accepted · 2026-10-10 · amends ADR-032 |
| [055](decisions/ADR-055-a-status-line-travels-so-it-may-not-name-a-location.md) | A status line travels, so it may not name a location; prose is the record's own argument | accepted · 2026-10-10 · filed as S54 · affects a file in this tool |
| [056](decisions/ADR-056-three-names-one-of-which-is-cheap-to-move.md) | The command, the package and the project are three names, and only one of them is cheap to move | accepted · 2026-10-10 · filed as S18 · amends ADR-023 · affects a file in this tool, package.json, a file in this tool, a file in this tool |
| [057](decisions/ADR-057-an-identity-is-per-developer-and-a-repository-does-not-own-it.md) | An identity is per-developer, and a repository does not own it | accepted · 2026-10-11 |
| [058](decisions/ADR-058-one-tool-three-channels-and-the-order-is-forced.md) | One tool, three channels, and the order is forced | accepted · 2026-10-11 |
| [059](decisions/ADR-059-the-version-a-repository-runs-is-the-one-it-pinned.md) | The version a repository runs is the one it pinned, and the gate refuses otherwise | accepted · 2026-10-12 · affects all repos · ruling 3's no-npm install and remedy superseded by ADR-098 |
| [060](decisions/ADR-060-a-repository-with-nothing-to-run-is-adopted-and-says-so.md) | A repository with nothing to run is adopted and says so, and a gate is verified where it runs | accepted · 2026-10-12 · filed as S36 |
| [061](decisions/ADR-061-the-skill-registry-is-workspace-data.md) | The skill registry is workspace data, and the package ships none of it | accepted · 2026-10-12 · filed as S61 |
| [062](decisions/ADR-062-a-fresh-adoption-seeds-the-gates-it-can-run.md) | A fresh adoption seeds the canonical gates it can run, and never more | accepted · 2026-10-13 · filed as S40 |
| [063](decisions/ADR-063-the-adoption-escape-hatch-is-opt-in.md) | The adoption escape hatch is opt-in, and the default writes in place | accepted · 2026-10-13 · filed after a consumer asked why every adoption branched |
| [064](decisions/ADR-064-the-context-meter-counts-what-the-tool-wrote.md) | The context meter counts what the tool wrote, and says what it did not | accepted · 2026-10-13 · filed after review 0002 S38 |
| [065](decisions/ADR-065-a-pack-is-one-shared-rule-set-pinned-by-digest.md) | A pack is one shared rule set, vendored into the repository and pinned by digest | accepted · 2026-10-13 · filed as S39 |
| [066](decisions/ADR-066-a-monorepo-projects-once-per-package.md) | A monorepo projects once per package | accepted · 2026-10-13 · filed as S41 |
| [067](decisions/ADR-067-which-harnesses-read-agents-md-is-a-column.md) | Which harnesses read AGENTS.md is a column, and a row without a document gets none | accepted · 2026-10-13 · filed as S42 |
| [068](decisions/ADR-068-the-mcp-revision-list-cites-what-was-read.md) | The revision list is a claim about revisions that were read | accepted · 2026-10-13 · filed as S43 |
| [069](decisions/ADR-069-the-conformance-lint-checks-the-published-specification.md) | The conformance lint checks the published specification | accepted · 2026-10-13 · filed as S44 |
| [070](decisions/ADR-070-the-json-payload-carries-its-own-version.md) | The JSON payload carries its own version | accepted · 2026-10-13 · filed as S51 |
| [071](decisions/ADR-071-a-rule-that-can-be-narrowed-is-written-narrow.md) | A rule that can be narrowed is written narrow | accepted · 2026-10-14 · filed as S50 |
| [072](decisions/ADR-072-the-budget-is-a-declaration-beside-the-gates.md) | The budget is a declaration beside the gates, not a number inside the projection | accepted · 2026-10-14 · filed as S38 |
| [073](decisions/ADR-073-a-kernel-is-a-smaller-projection-the-repository-asks-for.md) | A kernel is a smaller projection the repository asks for, not one it is given | accepted · 2026-10-14 · filed as S38 (R07) · ruling 6 narrowed by ADR-084 |
| [074](decisions/ADR-074-a-rule-and-a-decision-are-readable-by-uri.md) | A rule and a decision are addressable, so they are readable by URI | accepted · 2026-10-14 · filed as S43 |
| [075](decisions/ADR-075-nothing-leaves-the-machine.md) | Nothing leaves the machine: no telemetry, local transcripts, loopback models by default | accepted · 2026-10-14 · filed as D7 (R06) |
| [076](decisions/ADR-076-a-change-to-what-agents-read-is-measured.md) | A change to what agents read is measured before it ships, or labelled unmeasured in its record | accepted · 2026-10-15 · filed as D1 (R01) |
| [077](decisions/ADR-077-the-command-card-leads-the-region-and-reads-committed-evidence.md) | The command card leads the region, and is derived from committed evidence only | accepted · 2026-10-16 · filed as R10 (plan 0003) · ruling 1 narrowed by ADR-086 |
| [078](decisions/ADR-078-a-line-the-repository-already-proves-does-not-ship.md) | A line the repository already proves does not ship, and the author says so | accepted · 2026-10-16 · filed as R09 (plan 0003) |
| [079](decisions/ADR-079-the-rules-are-enforced-at-the-tool-call-from-one-policy-table.md) | The rules are enforced at the tool call, from one policy table every harness renders | accepted · 2026-10-16 · filed as R15 (plan 0003) |
| [080](decisions/ADR-080-the-tools-own-names-are-not-repositories-and-neither-reader-decides-by-shape.md) | The tool's own names are not repositories, and neither reader decides by shape | accepted · 2026-10-16 · settles what rules why calls a repository |
| [081](decisions/ADR-081-a-tracker-is-read-through-the-repositorys-template.md) | A tracker is read through the repository's template | accepted · 2026-10-16 · rulings 1 and 2 superseded by ADR-082 |
| [082](decisions/ADR-082-the-tracker-override-is-a-manifest-key.md) | The tracker override is a manifest key, and init keeps what it did not write | accepted · 2026-10-16 · supersedes ADR-081 rulings 1 and 2 · ruling 1 superseded by ADR-128 |
| [083](decisions/ADR-083-a-budget-is-met-by-cutting-the-kernel-and-hard-is-the-floor.md) | A budget is met by cutting the kernel, and the hard constraints are the floor | accepted · 2026-10-17 · filed as R08 (plan 0003) · ruling 7 narrowed by ADR-084 |
| [084](decisions/ADR-084-a-workspace-carries-its-repeated-rules-once.md) | A workspace carries its repeated rules once, and the region does not read the reader's home | accepted · 2026-10-17 · filed as R11 (plan 0003) |
| [085](decisions/ADR-085-the-region-ends-with-the-names-it-kept-out.md) | The region ends with the names of what it kept out | accepted · 2026-10-18 · filed as R12 (plan 0003) |
| [086](decisions/ADR-086-the-stable-prefix-comes-first-and-the-lock-records-both-digests.md) | The stable prefix comes first, and the lock records both digests | accepted · 2026-10-18 · filed as R13 (plan 0003) · ruling 3's file name is superseded by ADR-110 |
| [087](decisions/ADR-087-a-run-is-evidence-for-one-tree.md) | A run is evidence for one tree | accepted · 2026-10-18 · filed as R17 (plan 0003) |
| [088](decisions/ADR-088-a-marked-line-is-enforced-by-a-checker.md) | A marked line is enforced by a checker | accepted · 2026-10-18 · filed as R19 (plan 0003) · ruling 3 narrowed by ADR-090 |
| [089](decisions/ADR-089-the-local-index-is-a-cache-of-git-blobs.md) | The local index is a cache of git blobs | accepted · 2026-10-18 · filed as R20 (plan 0003) · ruling 2 narrowed by ADR-201 (2026-11-21): an unchanged blob is still not re-read, but its edges are re-resolved when the tracked path set or the language table changes. |
| [090](decisions/ADR-090-an-optional-adapter-is-off-until-named.md) | An optional adapter is off until a repository names it | accepted · 2026-10-18 · filed as R21 (plan 0003) |
| [091](decisions/ADR-091-the-map-ranks-files-a-task-mentions.md) | The map ranks the files a task mentions, and the files next to them | accepted · 2026-10-18 · filed as R22 (plan 0003) · measurement updated by ADR-225 · ruling 1 narrowed by ADR-252 |
| [092](decisions/ADR-092-tests-are-imports-conventions-and-coverage.md) | A test is an import, a conventional neighbour, or a coverage record | accepted · 2026-10-18 · filed as R24 (plan 0003) |
| [093](decisions/ADR-093-why-names-what-governs-a-file.md) | why names what governs a file | accepted · 2026-10-18 · filed as R25 (plan 0003) |
| [094](decisions/ADR-094-a-change-runs-the-tests-that-import-it.md) | a change runs the tests that import it | accepted · 2026-10-18 · filed as R16 (plan 0003) · ruling 1 narrowed by ADR-252 |
| [095](decisions/ADR-095-gate-output-keeps-the-failures.md) | gate output keeps the failures | accepted · 2026-10-18 · filed as R18 (plan 0003) |
| [096](decisions/ADR-096-impact-names-who-a-change-reaches.md) | impact names who a change reaches | accepted · 2026-10-18 · filed as R23 (plan 0003) |
| [097](decisions/ADR-097-the-channels-publish-by-hand-and-the-version-rides-in-as-an-input.md) | the channels publish by hand, and the version rides in as an input | accepted · 2026-10-25 · ruling 3's Homebrew precondition is superseded by ADR-098, which also restates what each channel now waits on |
| [098](decisions/ADR-098-the-fourth-channel-is-one-file-and-it-needs-no-toolchain.md) | The fourth channel is one file, and it needs no toolchain | accepted · 2026-10-26 · supersedes ADR-058 ruling 5 · narrows ADR-058 ruling 7 and ADR-097 ruling 3 · supersedes ADR-059 ruling 3 · ruling 3's cross-host byte-identicality narrowed by ADR-099 |
| [099](decisions/ADR-099-the-release-verifies-served-bytes-and-the-formula-mirrors-them.md) | the release verifies served bytes, and the formula mirrors them | accepted · 2026-10-27 · narrows ADR-098 ruling 3 · ruling 1 superseded by ADR-117 |
| [100](decisions/ADR-100-a-staged-diff-is-the-last-gate-before-history-and-it-runs-inside-the-tool.md) | a staged diff is the last gate before history, and it runs inside the tool | accepted · 2026-10-27 |
| [101](decisions/ADR-101-a-file-lease-belongs-to-one-session-and-the-pre-edit-hook-refuses-another.md) | a file lease belongs to one session, and the pre-edit hook refuses another's edit | accepted · 2026-10-28 |
| [103](decisions/ADR-103-co-projected-duplicates-merge-down.md) | duplicates stand alone, fingerprints generalize, references spell out | accepted · 2026-10-28 |
| [104](decisions/ADR-104-the-pre-tool-use-policy-reads-the-command-the-way-a-shell-reads-it.md) | the pre-tool-use policy reads the command the way a shell reads it | accepted · 2026-10-28 |
| [105](decisions/ADR-105-the-json-ceiling-shrinks-arrays-and-never-cuts-bytes.md) | the JSON ceiling shrinks arrays and never cuts bytes | accepted · 2026-10-29 · filed as review 0003 Q10 |
| [106](decisions/ADR-106-the-harness-hook-runs-through-a-repo-shim.md) | the harness hook runs through a repo shim, and `failClosed` only with it | accepted · 2026-10-29 |
| [107](decisions/ADR-107-an-install-can-name-one-harness-and-the-skipped-ones-are-named.md) | an install can be narrowed to one harness, and the skipped ones are named | accepted · 2026-10-30 |
| [108](decisions/ADR-108-an-adoption-builds-the-index-and-a-command-refreshes-it-on-read.md) | an adoption builds the index, and a command that reads it refreshes it on read | accepted · 2026-10-30 · ruling 2 superseded by ADR-237 |
| [109](decisions/ADR-109-simt-dev-is-its-own-consumer-and-the-guards-that-kept-it-from-being-one-are-retired.md) | simt-dev is its own consumer, and the guards that kept it from being one are retired | accepted · 2026-10-30 |
| [110](decisions/ADR-110-the-lock-file-follows-the-manifest-name-and-the-old-name-is-read-until-the-next-write.md) | the lock is `simt.lock.json`, and the old name is read until the next write | accepted · 2026-10-30 · supersedes ADR-086 ruling 3's file name |
| [111](decisions/ADR-111-the-tool-ships-one-agent-rendered-per-harness-and-installs-it-with-init-and-a-command.md) | the tool ships one agent, rendered per harness, and installs it with init and a command | accepted · 2026-10-30 |
| [112](decisions/ADR-112-the-registry-is-what-simt-dev-ships-and-a-repo-owns-its-own-skills.md) | the registry is what simt-dev ships, and a repo owns its own skills | accepted · 2026-10-31 · filed as S4 (plan 0005) · supersedes ADR-009 ruling 4 |
| [113](decisions/ADR-113-a-pre-push-that-carries-only-documentation-skips-the-test-gate-and-says-so.md) | a pre-push that carries only documentation skips the test gate, and says so | superseded by ADR-147 · 2026-10-31 |
| [114](decisions/ADR-114-the-bench-pairs-at-the-task-level-a-missing-cost-is-not-zero-and-an-unasked-cross-group-compare-is-refused.md) | the bench pairs at the task level, a missing cost is not zero, and an unasked cross-group compare is refused | accepted · 2026-10-31 |
| [115](decisions/ADR-115-the-index-stamps-its-schema-version-migrates-older-databases-in-place-and-serves-newer-ones-from-a-sidecar.md) | the index stamps its schema version, migrates older databases in place, serves newer ones from a sidecar, and names a corrupt index | accepted · 2026-10-31 · filed as review 0003 Q44 · ruling 4 extended by ADR-229 |
| [116](decisions/ADR-116-rust-support-reaches-the-example-path-the-indent-and-the-bench-runner.md) | Rust support reaches the example path, the indent and the bench runner | accepted · 2026-10-31 |
| [117](decisions/ADR-117-the-darwin-release-builds-on-supported-macos-15-runners-and-a-re-run-is-idempotent.md) | the darwin release builds on supported macOS 15 runners, and a re-run is idempotent | accepted · 2026-10-31 · supersedes ADR-099 ruling 1 |
| [118](decisions/ADR-118-the-bench-corpus-is-keyed-on-history-is-append-only-and-is-portable-as-a-sealed-document.md) | the bench corpus is keyed on history, is append-only, and is portable as a sealed document | accepted · 2026-10-31 · filed as review 0003 Q48 |
| [119](decisions/ADR-119-the-environment-variable-points-into-a-workspace-the-repo-declared.md) | the environment variable points into a workspace the repo declared | accepted · 2026-10-31 · supersedes ADR-014 ruling 1 |
| [120](decisions/ADR-120-a-pre-push-whose-tree-is-already-proven-green-skips-the-test-gate-on-that-evidence.md) | a pre-push whose tree is already proven green skips the test gate on that evidence | accepted · 2026-10-31 · ruling 1 superseded by ADR-197 |
| [122](decisions/ADR-122-the-shims-move-into-the-state-directory-and-the-legacy-directory-removes-itself.md) | the shims move into the state directory, and the legacy directory removes itself | accepted · 2026-10-31 |
| [123](decisions/ADR-123-a-surplus-positional-is-not-refused-because-arity-is-not-in-the-source.md) | a surplus positional is not refused, because a command's arity is not in its source | accepted · 2026-10-31 |
| [124](decisions/ADR-124-the-manifest-has-a-schema-in-the-tool-and-its-unknown-keys-stay-the-repositorys.md) | the manifest has a schema in the tool, and its unknown keys stay the repository's | accepted · 2026-10-31 |
| [125](decisions/ADR-125-a-shared-context-belongs-to-a-read-and-a-writer-reads-directly.md) | a shared context belongs to a read, and a writer reads directly | accepted · 2026-10-31 |
| [126](decisions/ADR-126-the-mcp-surface-stays-a-reader-so-there-is-no-write-path-to-build.md) | the MCP surface stays a reader, so there is no write path to build | accepted · 2026-11-01 |
| [127](decisions/ADR-127-the-mcp-tool-list-is-written-by-hand-and-roots-is-not-asked-for.md) | the MCP tool list is written by hand and held to the spec, and roots is not asked for | accepted · 2026-11-01 |
| [128](decisions/ADR-128-a-research-plan-is-a-plan-and-the-tracker-reads-it.md) | A research plan is a plan, and the tracker reads it | accepted · 2026-11-01 · supersedes ADR-082 ruling 1 |
| [129](decisions/ADR-129-distill-is-documented-on-the-advanced-help-page-not-the-core-one.md) | Distill is documented on the advanced help page, not the core one | accepted · 2026-11-02 |
| [130](decisions/ADR-130-packs-are-experimental-and-frozen-until-a-repository-adopts-one.md) | Packs are experimental and frozen until a repository adopts one | accepted · 2026-11-02 |
| [131](decisions/ADR-131-the-vector-path-is-one-module-and-only-embed-loads-it.md) | The vector path is one module, and only `--embed` loads it | accepted · 2026-11-02 |
| [132](decisions/ADR-132-the-variant-experiment-runner-is-retired-and-the-marker-fold-stays.md) | The variant experiment runner is retired, and the marker fold stays | accepted · 2026-11-02 |
| [133](decisions/ADR-133-the-github-refresh-is-a-script-and-not-a-command.md) | the .github refresh is a script and not a command | accepted · 2026-11-02 |
| [134](decisions/ADR-134-baselines-are-carried-by-a-repository-not-assigned-by-adoption.md) | baselines are carried by a repository, not assigned by adoption | accepted · 2026-11-02 |
| [135](decisions/ADR-135-the-index-has-one-format-on-a-node-floor-that-carries-it.md) | the index has one format, on a Node floor that carries it | accepted · 2026-11-02 |
| [136](decisions/ADR-136-the-command-reference-is-generated-into-docs-and-the-front-page-is-bounded.md) | the command reference is generated into `docs/commands`, and the front page is a front page | accepted · 2026-11-02 |
| [137](decisions/ADR-137-the-suite-has-two-tiers-and-the-tier-is-a-property-of-the-file.md) | the suite has two tiers, and the tier is a property of the file | accepted · 2026-11-02 |
| [138](decisions/ADR-138-the-agent-hook-shim-records-the-interpreter-that-wrote-it.md) | the agent-hook shim records the interpreter that wrote it | accepted · 2026-11-02 |
| [139](decisions/ADR-139-a-benchmark-gain-is-reported-beside-its-cost-and-coverage.md) | a benchmark gain is reported beside its cost and its coverage | accepted · 2026-11-02 |
| [140](decisions/ADR-140-archiving-is-a-command-and-it-refuses-what-it-cannot-close.md) | archiving is a command, and it refuses what it cannot close | accepted · 2026-11-02 |
| [141](decisions/ADR-141-a-repository-selects-its-harness-once-and-the-agent-commands-follow-it.md) | a repository selects its harness once, and the agent commands follow it | accepted · 2026-11-02 |
| [142](decisions/ADR-142-assurance-is-a-level-with-a-subject-and-a-claim-cannot-raise-it.md) | assurance is a level with a subject, and a claim cannot raise it | accepted · 2026-11-02 |
| [143](decisions/ADR-143-facets-are-additive-to-stack-detection-and-ambiguity-is-reported.md) | facets are additive to stack detection, and ambiguity is reported | accepted · 2026-11-02 |
| [144](decisions/ADR-144-the-work-namespace-is-versioned-and-adoption-fabricates-no-runner.md) | the work namespace is versioned, and adoption fabricates no runner | accepted · 2026-11-02 · ruling 1 is superseded by ADR-199 |
| [145](decisions/ADR-145-artifact-identity-is-explicit-and-most-specific-scope-wins.md) | artifact identity is explicit, and the most specific scope wins | accepted · 2026-11-02 |
| [146](decisions/ADR-146-work-profiles-select-only-on-an-explicit-declaration.md) | work profiles select only on an explicit declaration | accepted · 2026-11-02 |
| [147](decisions/ADR-147-non-code-pushes-skip-the-test-gate-and-the-manifest-declares-the-set.md) | non-code pushes skip the test gate, and the manifest declares the set | accepted · 2026-11-03 |
| [148](decisions/ADR-148-a-capability-card-separates-declared-installed-and-authorized.md) | a capability card separates declared, installed and authorized, and reading a card is not an action | accepted · 2026-11-03 |
| [149](decisions/ADR-149-intent-is-a-vector-and-routing-grants-nothing.md) | intent is a vector with a version, a tie is a discovery, and routing grants nothing | accepted · 2026-11-03 |
| [150](decisions/ADR-150-a-claim-is-typed-an-edge-has-a-direction-and-a-proposal-is-not-authority.md) | a claim is a typed record, an edge has a direction, and a proposal is not authority | accepted · 2026-11-03 |
| [151](decisions/ADR-151-validity-is-bitemporal-and-authority-is-declared.md) | validity is bitemporal, authority is declared, and an unplaceable claim blocks the answer | accepted · 2026-11-03 |
| [152](decisions/ADR-152-an-observation-is-a-read-a-refresh-is-a-plan.md) | an observation is a record of a read, a refresh is a plan, and only a reviewed canonicalizer may ignore bytes | accepted · 2026-11-03 |
| [153](decisions/ADR-153-a-conflict-is-four-axes-and-no-finding-certifies-prose.md) | a conflict is a difference on four axes, uncertainty is a question, and no finding certifies prose | accepted · 2026-11-03 |
| [154](decisions/ADR-154-a-receipt-binds-a-derivation-and-regeneration-is-a-proposal.md) | a receipt binds a derivation, completeness is claimed, and regeneration is a proposal | accepted · 2026-11-03 |
| [155](decisions/ADR-155-a-working-tree-overlay-is-labelled-merged-and-never-cached.md) | a working-tree overlay is labelled, merged, and never written into the cache | accepted · 2026-11-03 |
| [156](decisions/ADR-156-ranking-filters-first-scores-in-parts-and-a-hub-cannot-win-by-being-linked.md) | ranking filters first, scores in named parts, and a linked page cannot win by being linked | accepted · 2026-11-03 |
| [157](decisions/ADR-157-impact-is-typed-and-proposed-edges-are-not-dependencies.md) | impact is typed, proposed edges are not dependencies, and a lesson carries its tenant | accepted · 2026-11-03 |
| [158](decisions/ADR-158-a-runner-success-is-not-an-outcome-and-a-waiver-is-not-a-pass.md) | a runner's success is not an outcome, and a waiver is not a pass | accepted · 2026-11-03 |
| [159](decisions/ADR-159-a-packet-spends-its-bytes-on-obligations-and-an-infeasible-ceiling-is-not-a-packet.md) | a packet's bytes are spent on obligations, and an infeasible ceiling is not a packet | accepted · 2026-11-03 |
| [160](decisions/ADR-160-the-next-question-is-ranked-by-what-it-would-settle-and-a-planner-stops.md) | the next question is ranked by what it would settle, and a planner stops | accepted · 2026-11-03 |
| [161](decisions/ADR-161-a-read-is-filtered-before-it-is-ranked-and-an-imported-bundle-is-data.md) | a read is filtered before it is ranked, and an imported bundle is data | accepted · 2026-11-03 |
| [162](decisions/ADR-162-document-checks-are-three-bases-and-a-model-name-is-not-a-second-opinion.md) | document checks are three bases, and a model name is not a second opinion | accepted · 2026-11-03 |
| [163](decisions/ADR-163-a-procedure-keeps-its-own-language-and-an-orchestration-is-not-a-function.md) | a procedure keeps its own language, and an orchestration is not a function | accepted · 2026-11-03 |
| [164](decisions/ADR-164-gate-selection-keeps-the-import-closure-and-an-empty-selection-is-not-a-pass.md) | gate selection keeps the import closure, and an empty selection is not a pass | accepted · 2026-11-03 |
| [165](decisions/ADR-165-evidence-is-current-only-for-the-subject-and-target-it-names.md) | evidence is current only for the subject and target it names, and a chain is not an attestation | accepted · 2026-11-03 |
| [166](decisions/ADR-166-completion-is-unanimous-and-its-semantics-are-part-of-the-output.md) | completion is unanimous, and its semantics are part of the output | accepted · 2026-11-03 |
| [167](decisions/ADR-167-a-target-is-identified-by-namespace-and-incarnation.md) | a target is identified by namespace and incarnation, and a session is a credential not an identity | accepted · 2026-11-03 |
| [168](decisions/ADR-168-a-semantic-delta-never-guesses-a-masked-field.md) | a semantic delta never guesses a masked field, and an unknown never justifies replacement | accepted · 2026-11-03 |
| [169](decisions/ADR-169-an-authorization-is-about-the-intent-not-its-rendering.md) | an authorization is about the intent, never about its rendering or its source text | accepted · 2026-11-03 |
| [170](decisions/ADR-170-the-journal-precedes-dispatch-and-cancellation-is-unknown.md) | the journal is written before dispatch, and a cancellation during dispatch is unknown | accepted · 2026-11-03 |
| [171](decisions/ADR-171-reconcile-before-retry-and-never-invent-idempotency.md) | reconcile before retry, and never invent an idempotency the target does not offer | accepted · 2026-11-03 |
| [172](decisions/ADR-172-a-pass-is-a-stable-read-back-that-names-its-target.md) | a pass is a stable read-back naming target, incarnation and revision | accepted · 2026-11-03 |
| [173](decisions/ADR-173-recovery-is-not-rollback-and-a-fallback-is-a-new-intent.md) | recovery is not rollback, and a fallback that changes the effect is a new intent | accepted · 2026-11-03 |
| [174](decisions/ADR-174-a-lease-is-worth-what-can-enforce-it.md) | a lease is worth exactly what can enforce it, and fencing is checked before every effect | accepted · 2026-11-03 |
| [175](decisions/ADR-175-readiness-needs-current-evidence-and-a-cycle-is-not-waiting.md) | readiness needs current evidence, a cycle is not waiting, and the graph proposes rather than spawns | accepted · 2026-11-03 |
| [176](decisions/ADR-176-a-capsule-is-rebuilt-from-ids-and-revalidated-before-reuse.md) | a capsule is rebuilt from ids, and every dimension is revalidated before it is reused | accepted · 2026-11-03 |
| [177](decisions/ADR-177-a-tool-call-is-named-by-effect-not-by-harness.md) | a tool call is named by its effect, and a boundary cannot mediate what it cannot name | accepted · 2026-11-03 |
| [178](decisions/ADR-178-retrieved-material-is-evidence-and-only-policy-changes-policy.md) | retrieved material is evidence, and only the repository's own policy changes policy | accepted · 2026-11-03 |
| [179](decisions/ADR-179-a-review-bundle-is-planned-applied-or-verified-and-promotion-is-a-new-intent.md) | a review bundle says which of three states it is in, and promotion is a new intent | accepted · 2026-11-03 |
| [180](decisions/ADR-180-authority-is-a-property-of-establishment-not-repetition.md) | authority is a property of how a candidate was established, never of how often it was repeated | accepted · 2026-11-03 |
| [181](decisions/ADR-181-graduation-needs-three-runs-and-semantic-equivalence-not-transport-parity.md) | graduation needs three validated independent runs, and equivalence is semantic rather than transport | accepted · 2026-11-03 |
| [182](decisions/ADR-182-a-metamorphic-relation-is-declared-by-the-contract-and-never-invented.md) | a metamorphic relation is declared by the contract, and an offline replay is not an acceptance run | accepted · 2026-11-03 |
| [183](decisions/ADR-183-a-bar-declared-after-the-numbers-is-not-a-bar.md) | a bar declared after the numbers is not a bar, and a hard constraint outranks an average | accepted · 2026-11-03 |
| [184](decisions/ADR-184-knowledge-debt-is-a-sum-of-named-components-and-no-invented-probability.md) | knowledge debt is a sum of named components, and a frequency nobody measured is not a probability | accepted · 2026-11-03 |
| [185](decisions/ADR-185-an-adapter-is-data-and-being-installed-is-not-being-enabled.md) | an adapter descriptor is data, and being installed is not being enabled | accepted · 2026-11-03 |
| [186](decisions/ADR-186-a-pilot-is-a-synthetic-fixture-and-its-live-half-stays-unrun.md) | a pilot is a synthetic fixture, and its live half stays unrun until someone authorises it | accepted · 2026-11-03 |
| [187](decisions/ADR-187-rollout-keeps-the-old-contracts-and-opens-no-socket.md) | the rollout keeps the old contracts intact and opens no socket | accepted · 2026-11-03 · ruling 5 narrowed by ADR-212 |
| [188](decisions/ADR-188-the-knowledge-pilot-is-a-synthetic-fixture-over-the-real-modules.md) | the knowledge pilot is a synthetic fixture over the real modules, and its live half is unrun | accepted · 2026-11-03 |
| [189](decisions/ADR-189-a-playbook-names-only-commands-that-exist.md) | a playbook names only commands that exist, and states what is not supported | accepted · 2026-11-03 |
| [190](decisions/ADR-190-an-explanation-reads-a-payload-through-the-hooks-own-adapter.md) | an explanation reads a payload through the hook's own adapter and policy table | accepted · 2026-11-03 |
| [191](decisions/ADR-191-a-release-states-what-its-surface-reaches.md) | a release states what its surface reaches, and a command is added for a consumer | accepted · 2026-11-03 |
| [192](decisions/ADR-192-an-audit-tightened-four-classifications-in-the-work-layer.md) | an audit tightened four classifications in the work layer | accepted · 2026-11-03 |
| [193](decisions/ADR-193-the-mcp-description-budget-is-per-tool-not-per-surface.md) | the MCP description budget is per tool, not per surface | accepted · 2026-11-03 |
| [194](decisions/ADR-194-a-slice-is-complete-when-its-acceptance-is-exercised.md) | a slice is complete when its acceptance sentence is exercised | accepted · 2026-11-03 |
| [195](decisions/ADR-195-the-hooks-disable-policy-reads-its-own-text-when-the-shell-cannot.md) | the hooks-disable policy reads its own text when the shell cannot | accepted · 2026-11-05 |
| [196](decisions/ADR-196-a-failed-alias-lookup-leaves-the-push-and-rewrite-rows-their-text.md) | a failed alias lookup leaves the push and rewrite rows their text | accepted · 2026-11-05 |
| [197](decisions/ADR-197-gate-evidence-names-the-tree-it-ran-on.md) | gate evidence names the tree it ran on, and nothing else stands in for it | accepted · 2026-11-19 |
| [198](decisions/ADR-198-the-strict-gate-verdict-is-opted-into.md) | the strict gate verdict is opted into, and the default keeps its answer | accepted · 2026-11-19 |
| [199](decisions/ADR-199-the-work-schema-carries-versions-and-a-validator-is-installed-only-when-its-file-is.md) | the work schema carries versions, and a validator is installed only when its file is | accepted · 2026-11-19 · supersedes ADR-144 ruling 1 |
| [200](decisions/ADR-200-a-repository-that-runs-a-source-checkout-has-no-release-to-pin.md) | a repository that runs a source checkout has no release to pin | accepted · 2026-11-20 · affects every repository that adopts simt-dev from a checkout |
| [201](decisions/ADR-201-the-index-records-its-inputs-and-unknown-freshness-is-a-state.md) | the index records the inputs it was built from, and unknown freshness is a state | accepted · 2026-11-21 · filed as review 0005 PR23 · narrows ADR-089 ruling 2 |
| [202](decisions/ADR-202-a-skill-source-is-identified-by-a-digest-and-a-repository-names-its-own-registry.md) | a skill source is identified by a digest, and a repository names its own registry | accepted · 2026-11-21 · filed as review 0005 PR24 |
| [203](decisions/ADR-203-a-release-is-resolved-once-and-promoted-from-its-descriptor.md) | a release is resolved once, and promotion verifies the source it resolved | accepted · 2026-11-21 · filed as review 0005 PR27 |
| [204](decisions/ADR-204-a-local-model-endpoint-is-one-bounded-destination.md) | a local model endpoint is one bounded destination | accepted · 2026-11-21 · filed as review 0005 PR25 |
| [205](decisions/ADR-205-containment-is-canonical-and-repository-code-is-opt-in.md) | containment is canonical, and a repository's code is opt-in twice | accepted · 2026-11-21 · filed as review 0005 PR26 |
| [206](decisions/ADR-206-support-is-one-inventory-and-the-binary-checks-its-platform.md) | support is one inventory, and the binary checks its platform | accepted · 2026-11-21 · filed as review 0005 PR28 |
| [207](decisions/ADR-207-the-surface-has-one-inventory-and-one-stability-statement-per-name.md) | the surface has one inventory, and one stability statement per name | accepted · 2026-11-21 · filed as review 0005 PR29 |
| [208](decisions/ADR-208-packs-stay-experimental-and-their-exit-is-a-migration.md) | packs stay experimental, and their exit is a migration, not a removal | accepted · 2026-11-21 · filed as review 0005 PR30 |
| [209](decisions/ADR-209-a-slice-finish-lands-the-slice-it-commits.md) | a slice finish lands the slice it commits | accepted · 2026-11-21 · filed while folding worktree cleanup into the slice commands · ruling 3's commit step is extended by ADR-210 |
| [210](decisions/ADR-210-a-slice-finish-lands-work-already-committed.md) | a slice finish lands work already committed | accepted · 2026-11-21 · filed with the clean-worktree finish |
| [211](decisions/ADR-211-the-bench-ships-as-an-optional-package-and-core-imports-none-of-it.md) | the bench ships as an optional package, and core imports none of it | accepted · 2026-11-21 · filed as PR31 (review 0005) |
| [212](decisions/ADR-212-the-studio-opens-one-loopback-socket-only-when-invoked.md) | the studio opens one loopback socket, only when invoked | accepted · 2026-11-21 |
| [213](decisions/ADR-213-legacy-readers-have-one-owner-and-only-recovery-value-keeps-them.md) | a legacy format has one owner, and only recovery value keeps it | accepted · 2026-11-21 |
| [214](decisions/ADR-214-the-acceptance-matrix-is-one-inventory-and-limits-are-declared-before-data.md) | the acceptance matrix is one inventory, and its limits are declared before data | accepted · 2026-11-21 · filed as review 0005 PR37 |
| [215](decisions/ADR-215-scoped-change-impact-reports-observed-dependencies.md) | Scoped change impact reports observed dependencies | accepted · 2026-11-21 |
| [216](decisions/ADR-216-scoped-verification-describes-admissible-checks-before-running-them.md) | Scoped verification describes admissible checks before running them | accepted · 2026-11-21 |
| [217](decisions/ADR-217-scoped-local-verification-records-evidence-for-observed-inputs.md) | Scoped local verification records evidence for observed inputs | accepted · 2026-11-21 |
| [218](decisions/ADR-218-a-scoped-brief-carries-committed-citations-and-current-local-verificatio.md) | A scoped brief carries committed citations and current local verification | accepted · 2026-11-21 |
| [219](decisions/ADR-219-local-scheduling-preserves-the-authority-of-the-configured-tracker.md) | Local scheduling preserves the authority of the configured tracker | accepted · 2026-11-21 |
| [220](decisions/ADR-220-local-handoffs-bind-task-evidence-to-a-git-worktree-family.md) | Local handoffs bind task evidence to a Git worktree family | accepted · 2026-11-21 |
| [221](decisions/ADR-221-offline-knowledge-exchange-checks-local-scope-and-provenance.md) | Offline knowledge exchange checks local scope and provenance | accepted · 2026-11-21 |
| [222](decisions/ADR-222-local-maintenance-derives-proposals-from-current-scoped-evidence.md) | Local maintenance derives proposals from current scoped evidence | accepted · 2026-11-21 |
| [223](decisions/ADR-223-scoped-retrieval-ranks-distinct-sources.md) | Scoped retrieval ranks distinct sources | accepted · 2026-11-21 |
| [224](decisions/ADR-224-the-embedding-recall-bar-is-a-precondition-not-a-switch.md) | The embedding recall bar is a precondition, not a switch | accepted · 2026-11-21 |
| [225](decisions/ADR-225-a-recall-figure-names-the-tree-it-measured.md) | A recall figure names the tree it measured | accepted · 2026-11-21 |
| [226](decisions/ADR-226-the-skills-brief-is-a-view-of-the-packet.md) | The skills brief is a view of the packet, not a second packet | accepted · 2026-11-21 |
| [227](decisions/ADR-227-control-is-the-writers-preview-confirmed-by-digest.md) | Control is the writer's preview, confirmed by digest | accepted · 2026-11-22 |
| [228](decisions/ADR-228-the-studio-is-qualified-from-a-packed-install.md) | the studio is qualified from a packed install | accepted · 2026-11-22 · the /api/check 200 ms value is superseded by ADR-254 (300 ms); the method stands |
| [229](decisions/ADR-229-a-read-waits-for-a-transient-index-write-and-then-names-it.md) | a read waits for a transient index write, then names it | accepted · 2026-11-22 |
| [230](decisions/ADR-230-a-commit-message-carries-what-the-diff-cannot.md) | a commit message carries what the diff cannot | accepted · 2026-11-22 · ruling 2 superseded by ADR-301 |
| [232](decisions/ADR-232-experimental-retrieval-shares-one-identifier-and-field-weight-policy.md) | Experimental retrieval shares one identifier and field-weight policy | accepted · 2026-11-22 |
| [233](decisions/ADR-233-lexical-coupling-measures-current-file-rarity.md) | Lexical coupling measures current file rarity | accepted · 2026-11-22 |
| [234](decisions/ADR-234-experimental-retrieval-expands-only-uncertain-queries.md) | Experimental retrieval expands only uncertain queries | accepted · 2026-11-22 |
| [235](decisions/ADR-235-fielded-knowledge-ranking-scores-only-eligible-sources.md) | Fielded knowledge ranking scores only eligible sources | accepted · 2026-11-22 |
| [236](decisions/ADR-236-the-symbol-graph-records-file-local-evidence.md) | The symbol graph records file-local evidence | accepted · 2026-11-22 |
| [237](decisions/ADR-237-live-graph-reads-leave-the-staged-cache-intact.md) | Live graph reads leave the staged cache intact | accepted · 2026-11-22 · supersedes ADR-108 ruling 2 |
| [238](decisions/ADR-238-experimental-graph-retrieval-follows-directional-evidence.md) | Experimental graph retrieval follows directional evidence | accepted · 2026-11-22 |
| [239](decisions/ADR-239-a-composite-prompt-preserves-clause-and-scope-evidence.md) | A composite prompt preserves clause and scope evidence | accepted · 2026-11-22 |
| [240](decisions/ADR-240-a-composite-packet-rewards-diminishing-evidence-returns.md) | A composite packet rewards diminishing evidence returns | accepted · 2026-11-22 |
| [241](decisions/ADR-241-deterministic-retrieval-benchmarks-keep-gold-separate-from-prompts.md) | Deterministic retrieval benchmarks keep gold separate from prompts | accepted · 2026-11-22 |
| [242](decisions/ADR-242-co-change-confidence-comes-from-bounded-untangled-history.md) | Co-change confidence comes from bounded untangled history | accepted · 2026-11-22 |
| [243](decisions/ADR-243-impact-follows-bound-symbols-and-ranks-direct-dependents-first.md) | Impact follows bound symbols and ranks direct dependents first | accepted · 2026-11-22 · supersedes ADR-096 ruling 1 · supersedes ADR-096 ruling 2 |
| [244](decisions/ADR-244-impact-combines-git-hunks-and-typed-dependency-evidence.md) | Impact combines Git hunks and typed dependency evidence | accepted · 2026-11-22 |
| [245](decisions/ADR-245-precise-test-selection-requires-bound-git-hunks.md) | Precise test selection requires bound Git hunks | accepted · 2026-11-22 |
| [246](decisions/ADR-246-code-and-knowledge-impact-join-by-exact-artifact-identity.md) | Code and knowledge impact join by exact artifact identity | accepted · 2026-11-22 |
| [247](decisions/ADR-247-governance-applies-only-with-current-path-and-stack-evidence.md) | Governance applies only with current path and stack evidence | accepted · 2026-11-22 · supersedes ADR-093 ruling 2 · supersedes ADR-093 ruling 3 |
| [248](decisions/ADR-248-governance-witnesses-carry-typed-paths-and-commit-citations.md) | Governance witnesses carry typed paths and commit citations | accepted · 2026-11-22 |
| [249](decisions/ADR-249-import-direction-is-repository-policy.md) | Import direction is repository policy | accepted · 2026-11-22 · D34 |
| [250](decisions/ADR-250-structural-checks-are-opt-in.md) | Structural checks are opt-in | accepted · 2026-11-22 · D35 |
| [251](decisions/ADR-251-check-reuses-staged-source-evidence.md) | Check reuses staged source evidence | accepted · 2026-11-22 · D36 |
| [252](decisions/ADR-252-retrieval-defaults-follow-paired-evidence.md) | Retrieval defaults follow paired evidence | accepted · 2026-11-22 · D39 |
| [253](decisions/ADR-253-the-commit-message-opens-with-what.md) | The commit message opens with What | accepted · 2026-11-22 |
| [254](decisions/ADR-254-the-gate-ceiling-sizes-to-the-slowest-runner.md) | the gate ceiling sizes to the slowest runner, not the authoring machine | accepted · 2026-11-22 |
| [255](decisions/ADR-255-wall-clock-bars-size-to-the-slowest-qualifying-host.md) | wall-clock bars size to the slowest qualifying host, not the authoring machine | accepted · 2026-11-23 |
| [256](decisions/ADR-256-retrieval-v2-is-the-default.md) | Retrieval v2 is the default | accepted · 2026-11-24 · V10 |
| [257](decisions/ADR-257-mcp-servers-are-declared-like-skills-and-installed-per-harness.md) | MCP servers are declared like skills and installed per harness | accepted · 2026-11-23 |
| [258](decisions/ADR-258-a-small-push-runs-the-tests-it-touches.md) | a small push runs the tests it touches, and a fix push re-runs the failures | accepted · 2026-11-24 |
| [259](decisions/ADR-259-the-prepush-gate-runs-every-test-except-benches-and-studio.md) | the pre-push gate runs every test except benches and studio | accepted · 2026-11-24 |
| [260](decisions/ADR-260-a-content-only-release-skips-the-binary-build.md) | a content-only release skips the binary build | accepted · 2026-11-23 |
| [261](decisions/ADR-261-projected-rules-name-the-mcp-surface-as-a-second-door-not-a-second-system.md) | projected rules name the MCP surface as a second door, not a second system | accepted · 2026-11-24 |
| [262](decisions/ADR-262-ecosystem-probes-and-root-aware-signal-vocabulary.md) | ecosystem probes and root-aware signal vocabulary | accepted · 2026-11-27 |
| [263](decisions/ADR-263-commit-history-ir-and-repo-mined-concept-map.md) | Commit-history IR and repo-mined bilingual concept map | accepted · 2026-11-27 |
| [264](decisions/ADR-264-qpp-adaptive-fusion-and-construct-sdm.md) | Post-retrieval QPP adaptive fusion and construct SDM | accepted · 2026-11-27 |
| [265](decisions/ADR-265-hits-authority-and-intent-walks.md) | Precomputed HITS hub and authority scores with intent walks | accepted · 2026-11-27 |
| [266](decisions/ADR-266-nash-fair-packing-and-symbol-scope-briefs.md) | Opt-in Nash packing, symbol-scope spans, and session anti-redundancy | accepted · 2026-11-27 |
| [267](decisions/ADR-267-retrieval-v3-opt-in-and-zero-rebuild-rollback.md) | Retrieval v3 opt-in and zero-rebuild rollback | accepted · 2026-11-27 |
| [268](decisions/ADR-268-retrieval-v3-is-the-default.md) | Retrieval v3 is the default | accepted · 2026-11-27 |
| [269](decisions/ADR-269-decision-authority-is-source-qualified-and-explicitly-superseded.md) | decision authority is source-qualified and explicitly superseded | accepted · 2026-11-28 |
| [270](decisions/ADR-270-repository-decision-configuration-is-typed-data.md) | repository decision configuration is typed data | accepted · 2026-11-28 |
| [271](decisions/ADR-271-the-node-floor-is-24-0-0.md) | The Node floor is 24.0.0 | accepted · 2026-11-29 |
| [272](decisions/ADR-272-retrieval-v4-additive-schema-and-csr-snapshot.md) | Index schema v8 adds retrieval v4 tables, FTS columns, and a graph.csr sidecar | accepted · 2026-11-29 |
| [273](decisions/ADR-273-retrieval-v4-non-inferiority-and-regression-ledger.md) | Retrieval promotion requires non-inferiority, multiplicity control and a regression ledger | accepted · 2026-11-29 |
| [274](decisions/ADR-274-retrieval-v4-opt-in-and-zero-rebuild-rollback.md) | Retrieval v4 opt-in, default-v3 retention, and zero-rebuild rollback | accepted · 2026-11-29 |
| [275](decisions/ADR-275-guarded-deterministic-per-repo-learning.md) | Per-repository history learning is deterministic, quantised, and adoption-guarded | accepted · 2026-11-29 |
| [276](decisions/ADR-276-calibrated-log-odds-fusion.md) | Retrieval v4 fusion is calibrated log-odds with QPP as a calibration covariate | accepted · 2026-11-29 |
| [277](decisions/ADR-277-conformal-sets-and-exact-leximin-packing.md) | Conformal retrieval sets, confidence reporting, and exact leximin brief packing | accepted · 2026-11-29 |
| [278](decisions/ADR-278-opt-in-local-dense-channel.md) | Dense embedding channel stays opt-in behind the named local adapter | accepted · 2026-11-29 |
| [279](decisions/ADR-279-a-slice-is-named-by-its-document-and-row-and-selection-is-deterministic.md) | A slice is named by its document and row, and selection is deterministic | accepted · 2026-11-30 |
| [280](decisions/ADR-280-plans-configuration-is-typed-templates-are-data-and-the-slice-lifecycle-is-declared.md) | Plans configuration is typed, templates are data, and the slice lifecycle is declared | accepted · 2026-11-30 |
| [281](decisions/ADR-281-phased-parallel-gate-execution-staged-file-filtering-and-pre-commit-ledg.md) | Phased parallel gate execution, staged-file filtering, and pre-commit ledger skips | accepted · 2026-11-30 |
| [282](decisions/ADR-282-configurable-agent-hook-policy-engine-and-fast-path-evaluation.md) | Configurable agent-hook policy engine and fast-path evaluation | accepted · 2026-11-30 |
| [283](decisions/ADR-283-opt-in-local-file-watcher-and-owner-only-unix-socket-daemon.md) | Opt-in local file watcher and owner-only Unix-socket daemon | accepted · 2026-11-30 |
| [284](decisions/ADR-284-agent-capability-catalog-and-generated-command-skill.md) | Declarative capability taxonomy and generated agent command reference | accepted · 2026-11-30 |
| [285](decisions/ADR-285-retrieval-v5-zero-copy-binary-sidecars-and-sqlite-fallback.md) | Retrieval v5 zero-copy binary sidecars, incremental overlays, and SQLite fallback | accepted · 2026-12-01 |
| [286](decisions/ADR-286-retrieval-v5-phasegraph-energy-fusion-and-cord-top1-calibration.md) | Retrieval v5 PhaseGraph energy fusion and CORD/ZAEC top-1 calibration | accepted · 2026-12-01 |
| [287](decisions/ADR-287-retrieval-v5-bounded-residual-monotone-gam-and-tiered-shrinkage.md) | Bounded residual monotone GAM (ResLambdaGAM) and tiered shrinkage adoption | accepted · 2026-12-01 |
| [288](decisions/ADR-288-retrieval-v5-anchor-first-leximin-packing-and-precision-gated-role-projection.md) | Anchor-first two-tier leximin brief packing and precision-gated role projection | accepted · 2026-12-01 |
| [289](decisions/ADR-289-retrieval-v5-opt-in-verdict-and-default-v3-retention.md) | Retrieval v5 opt-in verdict, default v3 retention, and zero-rebuild rollback | accepted · 2026-12-01 |
| [290](decisions/ADR-290-mode-isolated-training-margin-preserving-fusion-directed-hyperwalk-and-recency-cord.md) | Mode-isolated v4/v5 training, margin-preserving fusion, directed HyperCodeWalk, and recency-recalibrated CORD | accepted · 2026-12-02 · ruling 4 superseded by ADR-294 |
| [291](decisions/ADR-291-retrieval-v4-and-v5-post-fix-qualification-verdict-and-default-v3-retention.md) | Retrieval v4 and v5 post-fix qualification verdict and default v3 retention | accepted · 2026-12-02 |
| [292](decisions/ADR-292-builtin-embedding-is-a-bundled-model-channel.md) | builtin embedding is a bundled model channel, and the shipped build says when it is absent | accepted · 2026-12-03 |
| [293](decisions/ADR-293-v5-keeps-ccae-opt-in-pending-paired-evidence.md) | V5 keeps CCAE opt-in pending paired evidence | accepted · 2026-12-03 |
| [294](decisions/ADR-294-require-causal-learning-evidence-for-retrieval-confidence.md) | Require causal learning evidence for retrieval confidence | accepted · 2026-12-03 |
| [295](decisions/ADR-295-bind-dense-retrieval-vectors-to-a-validated-encoder-generation.md) | Bind dense retrieval vectors to a validated encoder generation | accepted · 2026-12-04 |
| [296](decisions/ADR-296-training-code-is-an-invoked-checkout-channel-artefact.md) | Training code is an invoked checkout-channel artefact, never a runtime dependency | accepted · 2026-12-06 · ruling 3 superseded by ADR-297, which ships the trainer with the published package and resolves the default through the installed copy; ruling 2 narrowed by the same record to its --python and reader-provisioned-environment clauses. Rulings 1 and 4 stand as accepted. The text below is left as it was accepted. |
| [297](decisions/ADR-297-the-trainer-ships-with-the-embed-package-and-resolves-through-the-installed-copy.md) | The trainer ships with the embed package and resolves through the installed copy | accepted · 2026-12-06 |
| [298](decisions/ADR-298-a-fine-tuned-model-is-declared-in-the-repository-and-served-from-its-own-store.md) | A fine-tuned model is declared in the repository and served from its own store | accepted · 2026-12-06 |
| [299](decisions/ADR-299-the-fine-tuned-bundle-keeps-int8.md) | The fine-tuned bundle keeps INT8; FP16 is runnable but not worth its cost | accepted · 2026-12-06 |
| [300](decisions/ADR-300-the-default-file-length-review-trigger-is-800.md) | The default file-length review trigger is 800; the hard ceiling stays at 1000 | accepted · 2026-12-08 · supersedes ADR-005 |
| [301](decisions/ADR-301-the-attribution-trailer-names-simt-dev-dev-simt-app.md) | The attribution trailer names SIMT Dev <dev@simt.app> | accepted · 2026-12-08 · supersedes ADR-230 ruling 2 |
| [302](decisions/ADR-302-research-milestones-are-tracked-rows-and-each-milestone-owns-a-plan.md) | Research milestones are tracked rows; each milestone owns a plan | accepted · 2026-12-09 |
| [303](decisions/ADR-303-one-acceptance-vocabulary-scaffolds-carry-the-data-the-engine-reads.md) | One acceptance vocabulary; scaffolds carry the data the engine reads | accepted · 2026-12-09 |
| [304](decisions/ADR-304-document-directories-default-to-simt-kind.md) | Document directories default to .simt/docs/<kind>; a repository files them where it declares | accepted · 2026-12-09 |
| [305](decisions/ADR-305-shipped-decisions-are-tool-contracts.md) | Shipped decisions are tool contracts; implementation records live in a declared repository source | accepted · 2026-12-10 |
