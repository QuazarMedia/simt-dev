# Finding codes

Rendered from `src/explain.mjs` by `node scripts/docs-commands.mjs --yes`; do not edit by hand.
`simt explain <CODE>` prints the full record for each: the defect, the ruling behind it,
the command that fixes it, and what a reader sees.

| Code | What it means |
| --- | --- |
| `ABSENT` | The file the gate reads does not exist: no AGENTS.md at the repository root, so there is no region to compare. |
| `BEYOND-READ-LIMIT` | The generated region ends past a reader’s documented read limit, so that reader stops mid-region and never sees the rules below the cut. |
| `BROKEN-RELATIVE-IMPORT` | An observed relative import resolves to no tracked or working-tree file. |
| `BUDGET` | The always-on projection carries more bytes than this repository agreed to carry in budget.bytes — and nothing was cut. |
| `BUDGET-CUT` | The projection was cut to fit budget.bytes: kernel mode packed least-valuable-first and named every cut rule under "Deferred rules". |
| `CHECK-UNBUILT` | A marked rule line names a checker that has nothing to run against here. Either an import-direction marker has no architecture policy in simt.json, or the directory is not a git repository, so the checkers that read the tracked files or the uncommitted diff did not run. The detail names which. |
| `CURRENT` | Not a defect: the file on disk is byte-for-byte what the tool would write. This is the gate’s passing state for that file. |
| `DEAD-EXPORT` | A declared export outside the public entrypoints has no observed cross-file binding. |
| `DECISION-AUTHORITY-AMBIGUOUS-TARGET` | A supersession edge resolves to more than one target. |
| `DECISION-AUTHORITY-CONFLICT` | Two or more authority declarations conflict without an ordering edge. |
| `DECISION-AUTHORITY-CYCLE` | Supersession edges form a cycle. |
| `DECISION-AUTHORITY-DIGEST-DRIFT` | A pinned `simt-supersedes` target’s bytes changed since the edge was recorded. |
| `DECISION-AUTHORITY-MISSING-PIN` | A cross-source supersession edge does not pin the target’s raw-byte `sha256` digest. |
| `DECISION-AUTHORITY-MISSING-RULING` | A ruling-level `simt-supersedes` edge names a ruling number absent from the target record. |
| `DECISION-AUTHORITY-MISSING-TARGET` | A `simt-supersedes` edge points to a decision key that does not exist, or a status line states that a ruling was superseded, narrowed or withdrawn and names no record. Both are blocking in every source. |
| `DECISION-AUTHORITY-WARNING` | An advisory decision-authority finding (such as an unpinned legacy edge, proposal, or stale generated index). |
| `DECISION-CONFIG-INVALID` | The repository `decisions` configuration in `simt.json` is malformed or names an unknown key. |
| `DECISION-DUPLICATE-KEY` | Multiple files in one source claim the same `<source>:ADR-NNN` key. |
| `DECISION-ID-MISMATCH` | A decision record’s filename ID and heading ID disagree. |
| `DECISION-INCOMPARABLE-REPLACEMENTS` | Multiple accepted records supersede the same target or ruling without an ordering edge between them. |
| `DECISION-PROFILE-INVALID` | A decision parser profile is missing, malformed, or uses an unsupported vocabulary. |
| `DECISION-READ-BOUND-EXCEEDED` | A decision record or corpus exceeds the configured byte or record count limit. |
| `DECISION-SOURCE-ESCAPE` | A configured decision directory, profile, template, or index resolves outside the repository root. |
| `DECISION-TEMPLATE-INVALID` | A decision scaffold template is missing, unreadable, or contains unknown placeholders. |
| `DIFF-OVERFLOW` | A file adds more text than check reads for one file, so a forbid-regex marker could not be checked against it. |
| `DRIFT` | The file on disk differs from what the tool would write: someone edited the generated region, or the rules changed underneath it. |
| `DUPLICATE-DECISION-ID` | Two decision records claim one number: the index only sees the first, so the second is a record no provenance answer can reach. |
| `ECOSYSTEM-RECORD-INVALID` | A record under .simt/ecosystems/ did not validate, so it was quarantined and the shipped record with its id (if any) is in force. |
| `FILE-LINES` | A file is longer than the hard ceiling, limits.fileLines.error: it fails the gate. |
| `FILE-LINES-WARN` | A file is longer than the review trigger, limits.fileLines.warn, but not the ceiling; or a limits.fileLines.exclude entry names no tracked path. Reported, and the gate stays green. |
| `FORBID-REGEX` | A rule forbids a pattern and the pattern occurs: the file contains text the repository’s own rules refuse. |
| `FORBIDDEN-PATH` | A path the repository forbids was touched: the change reaches a file the rules say is out of bounds. |
| `GATE-CWD-MISSING` | gates.cwd names a directory that is not a directory in this repository: the gate would run somewhere that does not exist. |
| `GATE-CWD-OUTSIDE` | gates.cwd resolves outside the repository: the gate would run outside the tree it is supposed to guard. |
| `GENERATED` | The path carries bytes this tool generates, so a write there is discarded by the next sync instead of applied. |
| `GIT-UNREADABLE` | git could not be run or could not read this repository, so the checkers that need the tracked files or the uncommitted diff did not run. The finding names git’s own error and the checkers. |
| `GRAPH-COVERAGE-WARN` | A graph check could not see part of the repository: the dead-export review skipped a language or lacked a declared public entrypoint, or tracked files are in a language whose imports this tool does not read. |
| `HOOKS-DISABLE` | The command removes or reroutes the git hooks the gates run in: core.hooksPath is unset or repointed, or the hooks directory is deleted. |
| `HUB-FANIN-WARN` | The module has more internal importers than limits.graph.maxFanIn allows. |
| `HUB-FANOUT-WARN` | The module imports more internal modules than limits.graph.maxFanOut allows. |
| `IMPORT-CYCLE` | The live import graph contains a dependency cycle. |
| `IMPORT-DIRECTION-VIOLATION` | An import or import chain violates the architecture policy in simt.json. |
| `INCONSISTENT` | The project’s tsconfig spells `moduleResolution` in a form the TypeScript parser accepts but the documentation does not, so it compiles and quietly disagrees with every repository that spells it the documented way. |
| `INERT` | The TypeScript base config is present but inert: nothing in the repository reads it, so it constrains no file. |
| `INVALID` | A file the tool reads declares something it cannot use: a rule with unparseable frontmatter, a manifest surface no editor documents, or a checker error the compiler reports. |
| `INVALID-DECISION-FRONTMATTER` | An ADR’s structured frontmatter does not parse: simt-supersedes names a record or ruling that does not exist, or the shape is not [{ adr, ruling }]. |
| `LEASE` | The path is leased by another session, so a write here collides with work happening right now. |
| `LOCK-ABSENT` | No lock is recorded: the projection was never locked, so there is nothing `--frozen` can compare against. |
| `LOCK-STALE` | The inputs changed and the lock was not rewritten: something the projection is computed from moved without re-locking. |
| `LOCK-UNEXPLAINED` | The projection changed and the inputs did not: the outputs moved with no input change to explain them. |
| `LOCK-UNREADABLE` | The lock file cannot be used: it is a directory or will not open, is not valid JSON, is not a JSON object with `inputs` and `outputs`, or records a format version this build does not read. |
| `MALFORMED` | The generated region’s markers do not parse: the begin/end lines are damaged, duplicated, or in the wrong order. |
| `MANIFEST-INVALID` | The manifest itself is not usable: it does not parse, or a value in it has a shape the gate cannot run (a `gates.preCommit` written as a string, a `limits` that is not an object). |
| `MANIFEST-UNKNOWN-KEY` | The manifest carries a key this build does not read. |
| `MISPLACED` | The region is intact but not at the top of the file, so it overrides the settings below it — and in this format the last matching definition wins, so the repository’s own settings silently stop applying. |
| `OPTIONAL` | The repo runs GitHub Actions but lacks one of the two .github files `init` writes at adoption (“simt-dev-check.yml”, “dependabot.yml”): the file is offered, not present. |
| `ORPHANED` | A managed rule file this run would not write: narrowing a surface’s output left a file the tool once generated and now ignores. |
| `PACK-DECLARED-TWICE` | The manifest declares the same pack twice: the second declaration is read as the first, so one of them is dead text. |
| `PACK-DIGEST-MISMATCH` | The pack’s bytes no longer match the digest the manifest pins: someone edited the vendored copy, or vendored different bytes than the pin records. |
| `PACK-MIGRATE-REFUSED` | A pinned pack could not be moved onto local profiles: the manifest is unreadable, the pack is undeclared or missing, its bytes no longer digest to the pin, a rule has no id, two rules collide, or a profile already holds different bytes. |
| `PACK-MISSING` | The manifest declares a pack with no directory: every rule the pack carries is missing from this repository’s projection. |
| `PACK-NAME-INVALID` | The manifest names a pack that cannot be a directory name: it escapes the pack directory or uses characters a path cannot hold. |
| `PACK-UNPINNED` | The pack has no digest: nothing records which bytes it was declared at. Its rules still render, and the gate stays green. |
| `PLAN-CONFIG-INVALID` | The plans configuration or configured tracker template in simt.json is malformed or resolves outside the repository. |
| `PLAN-DEPENDENCY-CYCLE` | Two or more slices in a plan tracker form a circular dependency chain. |
| `PLAN-DUPLICATE-ID` | Two rows share the same slice ID: either in the same plan tracker document, or across two live (non-archived) documents. |
| `PLAN-MALFORMED-ROW` | A tracker table row does not have enough cells to parse its required columns. |
| `POINTER-BLOCKED` | The pointer file cannot be written where it belongs: something the tool does not own blocks the path. |
| `POINTER-UNREAD` | The pointer aims at a file the reader will not read: it names a path no adopted surface documents. |
| `PROSE-PARTIAL-SUPERSESSION` | An ADR states a partial supersession only in prose: "ruling N superseded by ADR-MMM" with no matching simt-supersedes frontmatter entry, so tooling cannot see the move. |
| `PUSH` | The command pushes: a remote mutation, which needs explicit approval before it runs. |
| `REFORMATTED` | The manifest’s content is what simt-dev would write, but the bytes differ: another formatter owns this file’s shape. |
| `REQUIRED-FILE` | A rule requires a file the repository does not have: the project is missing something its own rules demand. |
| `REWRITE` | The command amends, rebases, resets --hard, force-pushes or passes --no-verify: each one rewrites history or skips a declared gate. |
| `STALE-GENERATED-FIELD` | Generated manifest fields do not match what simt-dev writes: the projection SHA, the stack, or the version pin drifted without a re-run. A repository that declared `projection.follows: "source"` carries no pin, so only a leftover pin can be stale there. |
| `UNKNOWN-GATE-CWD` | gates.cwd names a gate the manifest never declares: the working-directory override points at nothing. |
| `UNMANAGED` | The file exists but carries no generated region: the repository was never adopted, or the region was deleted by hand. |
| `UNREADABLE` | The gate could not read a file it must verify: permissions, a broken symlink, or an I/O error — anything but a clean absence. |
| `UNRESOLVABLE` | The checked-in gate workflow cannot resolve simt-dev from anything the repository declares: no pinned devDependency, no release binary kept in the repository, and, with no package.json, no install step for it in the workflow. |
| `UNRUNNABLE` | A declared gate cannot run here: the command it needs is not on PATH, or its runner is missing. |
| `VERSION-MISMATCH` | The binary running the gate is not the version the manifest pins: the gate that runs is not the gate CI runs. A repository that declared `projection.follows: "source"` has no release pin, so this finding never applies to it. |
