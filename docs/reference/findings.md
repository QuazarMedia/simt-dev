# Finding codes

Rendered from the finding table behind `simt explain` (`src/kernel/finding-rows/`, `src/explain.mjs`) by `node scripts/docs-commands.mjs --yes`; do not edit by hand.
`simt explain <CODE>` prints the full record for each: the defect, the ruling behind it,
the command that fixes it, and what a reader sees.

| Code | What it means |
| --- | --- |
| `ABSENT` | The file the gate reads does not exist: no AGENTS.md at the repository root, so there is no region to compare. |
| `ALIAS-INVALID` | An alias points at a skill that does not exist, at another alias, or at a skill that requires it back. |
| `BEYOND-READ-LIMIT` | The generated region ends past a reader’s documented read limit, so that reader stops mid-region and never sees the rules below the cut. |
| `BROKEN-RELATIVE-IMPORT` | An observed relative import resolves to no tracked or working-tree file. |
| `BUDGET` | The always-on projection carries more bytes than this repository agreed to carry in budget.bytes — and nothing was cut. |
| `BUDGET-CUT` | The projection was cut to fit budget.bytes: kernel mode packed least-valuable-first and named every cut rule under "Deferred rules". |
| `CAPABILITY-INVALID` | A capability is missing its `id` or `summary`, or two capabilities share an id. |
| `CAPABILITY-ORPHAN` | A declared capability has no skill covering it. |
| `CAPABILITY-UNDECLARED` | A skill, or a sibling group, names a capability the registry does not declare. |
| `CHECK-UNBUILT` | A marked rule line names a checker that has nothing to run against here. Either an import-direction marker has no architecture policy in simt.json, or the directory is not a git repository, so the checkers that read the tracked files or the uncommitted diff did not run. The detail names which. |
| `CONTRADICTION` | The `.nvmrc` pins a node version that the declared `engines.node` range does not allow, so the version a developer gets locally is one the project says it does not support. |
| `CURRENT` | Not a defect: the file on disk is byte-for-byte what the tool would write. This is the gate’s passing state for that file. |
| `DEAD-EXPORT` | A declared export outside the public entrypoints has no observed cross-file binding. |
| `DECISION-AUTHORITY-AMBIGUOUS-TARGET` | A supersession edge resolves to more than one target. |
| `DECISION-AUTHORITY-CONFLICT` | Two or more authority declarations conflict without an ordering edge. |
| `DECISION-AUTHORITY-CYCLE` | Supersession edges form a cycle. |
| `DECISION-AUTHORITY-DIGEST-DRIFT` | A pinned `simt-supersedes` target’s bytes changed since the edge was recorded. |
| `DECISION-AUTHORITY-LEGACY-UNPINNED` | A structured supersession edge inside one source names its target without a digest. The edge is valid and counts; the finding is the migration note. |
| `DECISION-AUTHORITY-MISSING-PIN` | A cross-source supersession edge does not pin the target’s raw-byte `sha256` digest. |
| `DECISION-AUTHORITY-MISSING-RULING` | A ruling-level `simt-supersedes` edge names a ruling number absent from the target record. |
| `DECISION-AUTHORITY-MISSING-TARGET` | A `simt-supersedes` edge points to a decision key that does not exist, or a status line states that a ruling was superseded, narrowed or withdrawn and names no record. Both are blocking in every source. |
| `DECISION-AUTHORITY-PACKAGE-OVER-REPOSITORY` | A package decision claims to supersede a repository decision, so the edge is invalid and the repository decision stands. |
| `DECISION-AUTHORITY-PROSE-ONLY` | A record states a supersession in prose that no structured `simt-supersedes` entry declares, or names a record in prose where the source’s historical cutoff says prose no longer establishes authority. The prose is not read as authority. |
| `DECISION-AUTHORITY-WARNING` | An advisory decision-authority finding (such as an unpinned legacy edge, proposal, or stale generated index). |
| `DECISION-CONFIG-INVALID` | The repository `decisions` configuration in `simt.json` is malformed or names an unknown key. |
| `DECISION-DUPLICATE-KEY` | Multiple files in one source claim the same `<source>:ADR-NNN` key. |
| `DECISION-FILE-UNRECOGNIZED` | A file named like a decision record does not match the active profile’s filename form, so it is not read. |
| `DECISION-ID-MISMATCH` | A decision record’s filename ID and heading ID disagree. |
| `DECISION-INACTIVE-EDGE` | A record that is not accepted carries a supersession edge. Only an accepted record asserts one, so the edge is ignored. |
| `DECISION-INCOMPARABLE-REPLACEMENTS` | Multiple accepted records supersede the same target or ruling without an ordering edge between them. |
| `DECISION-INDEX-STALE` | The generated repository decision index, the file configured under decisions in the manifest, no longer matches the records it lists. |
| `DECISION-PROFILE-AMBIGUOUS` | A decision directory with no declared profile holds both `ADR-NNN-*.md` and `NNN-*.md` files, so none of its records are read. |
| `DECISION-PROFILE-INVALID` | A decision parser profile is missing, malformed, or uses an unsupported vocabulary. |
| `DECISION-PROPOSAL-EDGE` | A proposed record names a supersession. The edge is held until the record is accepted and selects no authority meanwhile. |
| `DECISION-READ-BOUND-EXCEEDED` | A decision record or corpus exceeds the configured byte or record count limit. |
| `DECISION-SOURCE-AMBIGUOUS` | More than one conventional decision directory holds records and none is declared, so no repository record is read. |
| `DECISION-SOURCE-ESCAPE` | A configured decision directory, profile, template, or index resolves outside the repository root. |
| `DECISION-TARGET-DRIFT` | A decision record declares a `digest` in its frontmatter and its raw bytes hash to a different value: the record changed after the digest was written. |
| `DECISION-TEMPLATE-INVALID` | A decision scaffold template is missing, unreadable, or contains unknown placeholders. |
| `DIFF-OVERFLOW` | A file adds more text than check reads for one file, so a forbid-regex marker could not be checked against it. |
| `DRIFT` | The file on disk differs from what the tool would write: someone edited the generated region, or the rules changed underneath it. |
| `DUPLICATE-DECISION-ID` | Two decision records claim one number: the index only sees the first, so the second is a record no provenance answer can reach. |
| `ECOSYSTEM-RECORD-INVALID` | A record under .simt/ecosystems/ did not validate, so it was quarantined and the shipped record with its id (if any) is in force. |
| `FILE-LINES` | A file is longer than the hard ceiling, limits.fileLines.error: it fails the gate. |
| `FILE-LINES-WARN` | A file is longer than the review trigger, limits.fileLines.warn, but not the ceiling; or a limits.fileLines.exclude entry names no tracked path. Reported, and the gate stays green. |
| `FINGERPRINT` | The root named could not be read as a repository: it is not a directory, or its files could not be listed. Nothing else can be said about it, so nothing else is reported. |
| `FORBID-REGEX` | A rule forbids a pattern and the pattern occurs: the file contains text the repository’s own rules refuse. |
| `FORBIDDEN-PATH` | A path the repository forbids was touched: the change reaches a file the rules say is out of bounds. |
| `GATE-CWD-MISSING` | gates.cwd names a directory that is not a directory in this repository: the gate would run somewhere that does not exist. |
| `GATE-CWD-OUTSIDE` | gates.cwd resolves outside the repository: the gate would run outside the tree it is supposed to guard. |
| `GENERATED` | The path carries bytes this tool generates, so a write there is discarded by the next sync instead of applied. |
| `GIT-UNREADABLE` | git could not be run or could not read this repository, so the checkers that need the tracked files or the uncommitted diff did not run. The finding names git’s own error and the checkers. |
| `GRAPH-COVERAGE-WARN` | A graph check could not see part of the repository: the dead-export review skipped a language or lacked a declared public entrypoint, or tracked files are in a language whose imports this tool does not read. |
| `HOOKS-DISABLE` | The command removes or reroutes the git hooks the gates run in: core.hooksPath is unset or repointed, or the hooks directory is deleted. |
| `HOOKS-INCOMPLETE` | The hooks this repository declares gates for are not all installed, or an installed shim is out of date: a declared gate has no hook running it, or a hook is routed that enforces nothing. |
| `HOOKS-TAKEOVER` | Git runs hooks this tool did not write, or routes hooks somewhere other than its own hooks directory. Installing the shims would replace what runs today. |
| `HUB-FANIN-WARN` | The module has more internal importers than limits.graph.maxFanIn allows. |
| `HUB-FANOUT-WARN` | The module imports more internal modules than limits.graph.maxFanOut allows. |
| `IMPORT-CYCLE` | The live import graph contains a dependency cycle. |
| `IMPORT-DIRECTION-VIOLATION` | An import or import chain violates the architecture policy in simt.json. |
| `INCONSISTENT` | The project’s tsconfig spells `moduleResolution` in a form the TypeScript parser accepts but the documentation does not, so it compiles and quietly disagrees with every repository that spells it the documented way. |
| `INERT` | The TypeScript base config is present but inert: nothing in the repository reads it, so it constrains no file. |
| `INVALID` | A file the tool reads declares something it cannot use: a rule with unparseable frontmatter, a manifest surface no editor documents, or a checker error the compiler reports. |
| `INVALID-DECISION-FRONTMATTER` | An ADR’s structured frontmatter does not parse: simt-supersedes names a record or ruling that does not exist, or the shape is not [{ adr, ruling }]. |
| `JOURNAL-UNIGNORED` | The write journal that `undo` reads is on disk and .gitignore does not ignore .simt/local/, so the next commit would share local undo state. |
| `KEYWORD-UNREACHABLE` | A keyword is made only of words the tokenizer drops, so no task description can produce it. |
| `LEASE` | The path is leased by another session, so a write here collides with work happening right now. |
| `LOCK-ABSENT` | No lock is recorded: the projection was never locked, so there is nothing `--frozen` can compare against. |
| `LOCK-STALE` | The inputs changed and the lock was not rewritten: something the projection is computed from moved without re-locking. |
| `LOCK-UNEXPLAINED` | The projection changed and the inputs did not: the outputs moved with no input change to explain them. |
| `LOCK-UNREADABLE` | The lock file cannot be used: it is a directory or will not open, is not valid JSON, is not a JSON object with `inputs` and `outputs`, or records a format version this build does not read. |
| `MALFORMED` | The generated region’s markers do not parse: the begin/end lines are damaged, duplicated, or in the wrong order. |
| `MANIFEST-ABSENT` | The repository has no simt.json: it was never adopted, so there is nothing to check the rest of it against. |
| `MANIFEST-INVALID` | The manifest itself is not usable: it does not parse, or a value in it has a shape the gate cannot run (a `gates.preCommit` written as a string, a `limits` that is not an object). |
| `MANIFEST-STALE` | Fields of the manifest that this tool writes (the projection pin, the stack, the generated comment) do not match what it would write now. doctor names the fields and offers the repair as a safe fix; `check` reports the same defect as stale-generated-field. |
| `MANIFEST-UNKNOWN-KEY` | The manifest carries a key this build does not read. |
| `MANIFEST-UNREADABLE` | simt.json exists and cannot be read or parsed as JSON. doctor lists it and leaves the file alone; `check` reports the same file as manifest-invalid and fails. |
| `MISMATCHED` | The repository commits more than one lockfile, or its `packageManager` field names a manager other than the one whose lockfile is committed. Either way the package manager is not a single answer. |
| `MISPLACED` | The region is intact but not at the top of the file, so it overrides the settings below it — and in this format the last matching definition wins, so the repository’s own settings silently stop applying. |
| `OPTIONAL` | The repo runs GitHub Actions but lacks one of the two .github files `init` writes at adoption (“simt-dev-check.yml”, “dependabot.yml”): the file is offered, not present. |
| `ORPHANED` | A managed rule file this run would not write: narrowing a surface’s output left a file the tool once generated and now ignores. |
| `PACK-DECLARED-TWICE` | The manifest declares the same pack twice: the second declaration is read as the first, so one of them is dead text. |
| `PACK-DIGEST-MISMATCH` | The pack’s bytes no longer match the digest the manifest pins: someone edited the vendored copy, or vendored different bytes than the pin records. |
| `PACK-MIGRATE-REFUSED` | A pinned pack could not be moved onto local profiles: the manifest is unreadable, the pack is undeclared or missing, its bytes no longer digest to the pin, a rule has no id, two rules collide, or a profile already holds different bytes. |
| `PACK-MISSING` | The manifest declares a pack with no directory: every rule the pack carries is missing from this repository’s projection. |
| `PACK-NAME-INVALID` | The manifest names a pack that cannot be a directory name: it escapes the pack directory or uses characters a path cannot hold. |
| `PACK-UNPINNED` | The pack has no digest: nothing records which bytes it was declared at. Its rules still render, and the gate stays green. |
| `PATH-GLOB-DEAD` | A declared path glob matches no path, including the paths built from itself. |
| `PIN-BYTES-DRIFT` | The size of the copy of a skill this repository holds is not the size its `localSkills` record in the manifest declares. |
| `PIN-DIGEST-DRIFT` | The digest of SKILL.md in the installed copy is not the one the `localSkills` record declares, which is what a changed body of the same size looks like. |
| `PIN-UNMEASURED` | A `localSkills` record declares a size or a digest, and the repository holds no installed copy to measure it against. |
| `PIN-UNREADABLE` | The installed copy a `localSkills` record names exists and could not be read: a permission, a loop, or a directory with no SKILL.md. |
| `PLAN-CONFIG-INVALID` | The plans configuration or configured tracker template in simt.json is malformed or resolves outside the repository. |
| `PLAN-DEPENDENCY-CYCLE` | Two or more slices in a plan tracker form a circular dependency chain. |
| `PLAN-DUPLICATE-ID` | Two rows share the same slice ID: either in the same plan tracker document, or across two live (non-archived) documents. |
| `PLAN-MALFORMED-ROW` | A tracker table row does not have enough cells to parse its required columns. |
| `POINTER-BLOCKED` | The pointer file cannot be written where it belongs: something the tool does not own blocks the path. |
| `POINTER-UNREAD` | The pointer aims at a file the reader will not read: it names a path no adopted surface documents. |
| `PROSE-PARTIAL-SUPERSESSION` | An ADR states a partial supersession only in prose: "ruling N superseded by ADR-MMM" with no matching simt-supersedes frontmatter entry, so tooling cannot see the move. |
| `PUSH` | The command pushes: a remote mutation, which needs explicit approval before it runs. |
| `REFORMATTED` | The manifest’s content is what simt-dev would write, but the bytes differ: another formatter owns this file’s shape. |
| `REGISTRY-AMBIGUOUS` | More than one member of the workspace holds a `graph/skills.graph.json`, and nothing says which one to lint. |
| `REGISTRY-EMPTY` | The registry declares no capabilities or no skills. |
| `REGISTRY-NOT-FOUND` | No skill registry exists where the lint looked: the repository has none, the package ships none, and the workspace holds none. |
| `REGISTRY-SHAPE` | The registry file parses as JSON but is not shaped like a registry: `skills` or `capabilities` is not a list of objects, or a list field holds something other than strings. |
| `REGISTRY-THRESHOLD` | `deferredThreshold` is present and is not a number of bytes. |
| `REGISTRY-UNREADABLE` | The registry file could not be read as JSON: it is a directory, it does not parse, or the operating system refused it. |
| `REGISTRY-VERSION` | The registry’s `version` is missing or is not the one this lint reads. |
| `REQUIRED-FILE` | A rule requires a file the repository does not have: the project is missing something its own rules demand. |
| `REQUIRES-INVALID` | A skill requires a skill that does not exist, requires itself, or is part of a requires cycle. |
| `REWRITE` | The command amends, rebases, resets --hard, force-pushes or passes --no-verify: each one rewrites history or skips a declared gate. |
| `SHARED-COPY` | This repository declares shared rules in its manifest, and the copy they were moved into at user level is stale, absent, unreadable or not a target here. A reader without that copy loses the rules the region leaves out. |
| `SIBLING-GROUP-INVALID` | A sibling group is malformed: a duplicate name, an unknown capability or member, a discriminator other than `stack`, members that do not declare it, or members no stack can tell apart; or a skill names a `variantOf` with no group. |
| `SKILL-BYTES-MISMATCH` | A skill’s `bytes` is not its only canonical source’s byte count, and it has no variants to account for the difference. |
| `SKILL-DEFERRED-MISSING` | A skill is over `deferredThreshold` bytes and is not marked `deferred`. |
| `SKILL-DEFERRED-SURPLUS` | A skill is marked `deferred` and is under `deferredThreshold` bytes. |
| `SKILL-FIELD-MISSING` | A skill lacks a field the resolver needs: a summary, at least one capability, a stack, keywords, or a source. |
| `SKILL-NAME-INVALID` | A skill has no name, a name no client can address, or a name another skill already has. |
| `SKILL-PATHS-MISSING` | A skill declares no `paths`, so it can only be found by keyword or capability. |
| `SKILL-UNREGISTERED` | A directory under a registered skills directory holds a SKILL.md that no registry source names. |
| `SLICE-LEASE-EXPIRED` | The lease store, .simt/local/leases.json, still holds slice leases whose time has passed. Nothing treats an expired lease as held; they only hide which sessions are live. |
| `SLICE-LEASE-UNREADABLE` | The lease store, .simt/local/leases.json (or the legacy .simt/leases.json), is not valid JSON, cannot be opened, or holds no leases array. Every command that reads claims reads none from it, so `slice status` and the hooks cannot tell which slices are leased. |
| `SLICE-ORPHANED-WORKTREE` | A slice worktree has no active slice and no prompt record: work nothing tracks. A clean one is removed by --fix; one with uncommitted, untracked or unmerged work is listed with its counts. |
| `SLICE-STATE-DRIFT` | The tracker and the local slice state disagree: a row is in progress with no worktree, or a worktree is missing for a slice the tracker says is started. |
| `SLICE-STATUS-UNREADABLE` | The slice status, the collection of worktrees, prompt records, briefs and leases that `slice status` prints, failed with an error. doctor reports the failure instead of a list of slices it could not read. |
| `SOURCE-BYTES-DRIFT` | The bytes of a source on disk are not the bytes the registry declares. |
| `SOURCE-DIGEST-DRIFT` | The sha256 of a source on disk is not the digest the registry declares. |
| `SOURCE-DUPLICATE` | A skill declares the same source path twice. |
| `SOURCE-INVALID` | A source is malformed: a repo that is a path, a path that climbs out of its repository, an unknown role, a missing field, a `sha256` that is not 64 hex characters, or the wrong number of canonical sources. |
| `SOURCE-LINK` | A source body contains a symbolic link. |
| `SOURCE-NAME-MISMATCH` | The skill’s name in the registry is not the name its SKILL.md declares. |
| `SOURCE-UNMEASURED` | With `--strict`, a declared source was not measured, so the gate cannot say its byte count is right. |
| `SOURCE-UNREADABLE` | A declared source exists in the workspace and the lint could not read it: a permission, a loop, a dangling link, or the path is missing. |
| `SOURCES-NO-DIGEST` | Some declared sources carry no `sha256`, so their identity is a byte count a same-size body could satisfy. |
| `SOURCES-UNMEASURED` | Some declared sources were not measured because their repository is not in the workspace; their byte counts are unchecked. |
| `SPEC-FRONTMATTER` | A skill file breaks a rule the Agent Skills specification states as a requirement: the file is not named SKILL.md, the `name` or `description` is missing, mistyped or too long, or `compatibility` is empty or too long. |
| `SPEC-RECOMMENDATION` | A skill file departs from something the Agent Skills specification recommends rather than requires: a short description, a field it does not define, a non-string metadata value, or a body past the suggested size. |
| `SPEC-UNCHECKED` | The conformance pass could not check a skill: its canonical source is not on this machine, it could not be read, or it has no SKILL.md; or there was no registry to name the skills. |
| `STACK-TAG-INVALID` | A skill’s `stack` carries a tag the detector cannot emit, or repeats a tag. |
| `STALE-GENERATED-FIELD` | Generated manifest fields do not match what simt-dev writes: the projection SHA, the stack, or the version pin drifted without a re-run. A repository that declared `projection.follows: "source"` carries no pin, so only a leftover pin can be stale there. |
| `UNDECLARED` | The repository commits a lockfile and declares no `packageManager`, so the manager is whoever installed it last and corepack is free to pick another. |
| `UNFLOORED` | The repository commits a lockfile and declares no `engines.node`, so the node floor is a comment and the version is whatever CI happens to run. |
| `UNKNOWN-GATE-CWD` | gates.cwd names a gate the manifest never declares: the working-directory override points at nothing. |
| `UNMANAGED` | The file exists but carries no generated region: the repository was never adopted, or the region was deleted by hand. |
| `UNREADABLE` | The gate could not read a file it must verify: permissions, a broken symlink, or an I/O error — anything but a clean absence. |
| `UNRESOLVABLE` | The checked-in gate workflow cannot resolve simt-dev from anything the repository declares: no pinned devDependency, no release binary kept in the repository, and, with no package.json, no install step for it in the workflow. |
| `UNRUNNABLE` | A declared gate cannot run here: the command it needs is not on PATH, or its runner is missing. |
| `VARIANT-INVALID` | A skill’s variants are malformed: a missing or duplicate id, a stack tag the parent does not admit, a missing or oversize byte count, or two variants no stack can tell apart. |
| `VERSION-MISMATCH` | The binary running the gate is not the version the manifest pins: the gate that runs is not the gate CI runs. A repository that declared `projection.follows: "source"` has no release pin, so this finding never applies to it. |
| `WORKSPACE-CONFIG` | The workspace configuration file exists and does not parse, so doctor cannot say which workspace the tool would act on. |
| `WORKSPACE-CONFIG-INVALID` | A workspace configuration file exists and does not parse, or names a workspace the tool cannot resolve. |
| `WORKSPACE-UNCONFIGURED` | No workspace is configured, so the byte counts of workspace-member sources were not verified. |
| `WORKSPACE-UNUSABLE` | A workspace is configured, and it is missing or holds none of the repositories the registry names. |
