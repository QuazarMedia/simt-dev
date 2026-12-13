// The finding-code table behind `simt explain <CODE>`.
//
// Every status `simt check` can emit, one row each: what the reader is looking
// at, which decision settled that it is a finding (the `why` an agent needs
// before it "fixes" something that is working as designed), how to fix it, and
// a concrete trigger. The acceptance is coverage, not prose: `test/explain.test.mjs`
// scans the check pipeline for `status:` literals and fails when one has no row
// here, so a new finding that ships without documentation is a red gate.
//
// Keys are the canonical lowercase codes. `check` prints them uppercased; the
// command folds case before lookup, so DRIFT and drift are the same question.

import { CLI, MANIFEST_FILE } from './name.mjs';

/**
 * @typedef {{what: string, why: string, fix: string, example: string}} CodeRow
 * @type {Record<string, CodeRow>}
 */
export const EXPLAIN_CODES = {

  absent: {
    what: 'The file the gate reads does not exist: no AGENTS.md at the repository root, so there is no region to compare.',
    why: 'ADR-025: the region is the baseline in a file the repository owns. Absence is the pre-adoption state — there is nothing to verify against yet, which is why the gate reports it instead of passing a repository it never inspected.',
    fix: 'Run: simt sync --yes to adopt the repository and write the region.',
    example: 'A fresh clone before `simt init`: `check` reports ABSENT AGENTS.md.',
  },
  'beyond-read-limit': {
    what: 'The generated region ends past a reader\u2019s documented read limit, so that reader stops mid-region and never sees the rules below the cut.',
    why: 'ADR-020: rules are projected per surface, and each surface declares what its reader actually loads. A region longer than the limit is a rule the reader was promised and cannot see.',
    fix: 'Set projection.place to "top" in simt.json and run: simt sync --yes, or raise the reader\u2019s project_doc_max_bytes.',
    example: 'A 40 KB region with a Cursor-side 20 KB read: BEYOND-READ-LIMIT names the reader, the limit and the overrun in bytes.',
  },
  budget: {
    what: 'The always-on projection carries more bytes than this repository agreed to carry in budget.bytes — and nothing was cut.',
    why: 'ADR-072: the budget is a number the repository declares, and the gate reports the overrun without enforcing it by deletion. Nothing is cut in full mode, so a reader told only "over budget" must not go looking for a removed rule.',
    fix: 'Raise budget.bytes if the projection is meant to be this size, switch mode to kernel to defer convention and style rules, or narrow the rules that carry it.',
    example: 'budget.bytes 12000 with a 18400-byte projection: BUDGET names the bytes and the ceiling.',
  },
  'budget-cut': {
    what: 'The projection was cut to fit budget.bytes: kernel mode packed least-valuable-first and named every cut rule under "Deferred rules".',
    why: 'ADR-083: the cut is the tool doing what the repository was told — a repository that declared a budget asked for exactly this. Failing the gate for it would fail the tool for obeying.',
    fix: 'No fix needed: this is reported, not failed. Read the Deferred rules section (simt rules show <id> restores any cut rule), or raise budget.bytes.',
    example: 'A kernel-mode repo 3 KB over budget: BUDGET-CUT lists the deferred rule ids.',
  },
  'broken-relative-import': {
    what: 'An observed relative import resolves to no tracked or working-tree file.',
    why: 'ADR-250 requires configured relative import checks to follow the live tree, including renames and deletions.',
    fix: 'Correct the specifier at the reported line or restore the target, then run simt check.',
    example: 'A module still imports "./rates.mjs" after that file was renamed.',
  },
  'check-unbuilt': {
    what: 'A marked rule line names a checker that has nothing to run against here. Either an import-direction marker has no architecture policy in simt.json, or the directory is not a git repository, so the checkers that read the tracked files or the uncommitted diff did not run. The detail names which.',
    why: 'ADR-249 requires the receiving repository to declare the directions it wants to enforce. ADR-088 ruling 4 and ADR-320: a directory with no git has no tracked tree to count and no diff to read, which is not a failure, but the projected rule says the checker is enforced, so a repository that is not enforcing it is told.',
    fix: `For import-direction, declare architecture.layers or architecture.forbid in simt.json. For a directory that is not a repository, run \`${CLI} check\` inside a git repository (\`git init\` makes the directory one).`,
    example: 'A rule names import-direction in a repository that has yet to declare layers, or a copy of a repository without its .git directory: CHECK-UNBUILT names max-file-lines and forbid-regex.',
  },
  current: {
    what: 'Not a defect: the file on disk is byte-for-byte what the tool would write. This is the gate\u2019s passing state for that file.',
    why: 'ADR-036: a check that finds no drift exits 0, and the per-file CURRENT lines are the receipt — the answer to "which files did the gate actually look at".',
    fix: 'No fix needed. If every file is current, the gate is green.',
    example: 'AGENTS.md after `simt sync --yes`: CURRENT, with no remedy line.',
  },
  'dead-export': {
    what: 'A declared export outside the public entrypoints has no observed cross-file binding.',
    why: 'ADR-250 treats this as advisory and requires entrypoints and sufficient language binding coverage.',
    fix: 'Remove the export if it is unused or declare the public path in limits.graph.entrypoints in simt.json.',
    example: 'An internal module still exports a helper after its last caller was removed.',
  },
  'diff-overflow': {
    what: 'A file adds more text than check reads for one file, so a forbid-regex marker could not be checked against it.',
    why: 'ADR-320: a change that cannot be read in full has not passed the pattern it was meant to be checked against. An empty answer for it was the defect: a large append to one file removed the findings for every other file with it.',
    fix: `Commit this file's change on its own: \`${CLI} check\` reads only uncommitted changes, so a committed file leaves the diff. Then re-run \`${CLI} check\`.`,
    example: 'A generated 10 MB data file appended to in the working tree: DIFF-OVERFLOW names the file, and the other files are still checked.',
  },
  drift: {
    what: 'The file on disk differs from what the tool would write: someone edited the generated region, or the rules changed underneath it.',
    why: 'ADR-036: a bare sync is a check that prints the plan, and a check that finds drift exits non-zero. The region is generated text; hand edits to it are overwritten by the next sync, so the gate fails rather than silently blessing them.',
    fix: 'Run: simt sync --yes to regenerate, or move the hand edit outside the region markers.',
    example: 'A hand-added paragraph inside the simt region of AGENTS.md.',
  },
  'file-lines': {
    what: 'A file is longer than the hard ceiling, limits.fileLines.error: it fails the gate.',
    why: 'ADR-300 and ADR-319: the rule has two tiers, a review trigger and a hard ceiling, and excluded files are exempt. The tool ships defaults for both; a repository sets its own in simt.json, and the ceiling is never a number an agent negotiates at write time.',
    fix: 'Split the file, or name it in limits.fileLines.exclude — not by editing the generated line.',
    example: 'A module longer than limits.fileLines.error with no exemption: FILE-LINES names the file, its line count and the ceiling.',
  },
  'file-lines-warn': {
    what: 'A file is longer than the review trigger, limits.fileLines.warn, but not the ceiling; or a limits.fileLines.exclude entry names no tracked path. Reported, and the gate stays green.',
    why: 'ADR-300: the trigger exists to start a review, not to fail a gate. A warning that failed would turn every growing file into a red repository months before the ceiling mattered.',
    fix: 'No fix needed unless the growth continues: review the file, say why it stays whole, or split it early. For an exclude entry, name a tracked file or directory as a path (a pattern matches nothing), or remove the entry.',
    example: 'A file between the two thresholds: FILE-LINES-WARN names it and the trigger, and the exit is still 0. An exclude entry of gen/** names nothing, so FILE-LINES-WARN names the entry on the manifest.',
  },
  'forbid-regex': {
    what: 'A rule forbids a pattern and the pattern occurs: the file contains text the repository\u2019s own rules refuse.',
    why: 'ADR-088: declared checkers read the rule source, not the folded region, so a line that left the prompt is still the line that runs. The rule is the decision; this finding is its enforcement.',
    fix: 'Remove the matching text, or amend the rule if the pattern is now legitimate.',
    example: 'A rule forbidding `console.log` in a file that logs to the console.',
  },
  'forbidden-path': {
    what: 'A path the repository forbids was touched: the change reaches a file the rules say is out of bounds.',
    why: 'ADR-088: path checkers are declared beside the rules they protect, and a gate that watched content but not location would guard the words while the layout rotted.',
    fix: 'Revert the touch, move the work to an allowed path, or amend the rule.',
    example: 'A commit editing generated output the rules declare read-only.',
  },
  'gate-cwd-missing': {
    what: 'gates.cwd names a directory that is not a directory in this repository: the gate would run somewhere that does not exist.',
    why: 'ADR-017: a declared gate must be runnable, and a gate whose working directory is missing fails closed on every commit — after the commit was written, which is the wrong order. Reported here so the reader finds out before committing.',
    fix: 'Point gates.cwd at a directory in this repository, or remove it to run the gate at the root.',
    example: 'gates.cwd.test set to "frontend" after the directory was renamed to "web".',
  },
  'gate-cwd-outside': {
    what: 'gates.cwd resolves outside the repository: the gate would run outside the tree it is supposed to guard.',
    why: 'ADR-017: the dispatcher fails closed on a cwd outside the repository, because a gate running elsewhere enforces nothing here while reporting green. The finding names the gate and the path, since "no such directory" and "outside the repository" are repaired by different edits.',
    fix: 'Point gates.cwd at a directory inside this repository, or remove it.',
    example: 'gates.cwd.test set to "../shared" in a monorepo member.',
  },
  generated: {
    what: 'The path carries bytes this tool generates, so a write there is discarded by the next sync instead of applied.',
    why: 'ADR-036: the region is generated text and the repository owns the prose around it. An edit inside the markers is an edit the next writer overwrites, which is why the hook refuses the write and names the source rather than letting the work disappear quietly.',
    fix: 'Edit the source the region comes from - the rule body, or this repository manifest - then run: simt sync --yes.',
    example: 'A hand edit inside the simt region of AGENTS.md: the write is refused with this code.',
  },
  'git-unreadable': {
    what: 'git could not be run or could not read this repository, so the checkers that need the tracked files or the uncommitted diff did not run. The finding names git\u2019s own error and the checkers.',
    why: 'ADR-320: a checker that did not read the tree has not passed it. Reporting such a repository as current was the defect, and it was a quiet one: a CI image with no git, or a corrupt index, turned every file-length, forbidden-path and forbidden-pattern finding into silence.',
    fix: `Read the detail. If git is missing, install it and put it on PATH. If the repository is damaged, run \`git status\`; a corrupt index is rebuilt by deleting the file \`git rev-parse --git-path index\` names and running \`git reset\`. Then re-run \`${CLI} check\`.`,
    example: 'git absent from PATH in a minimal CI image, or a .git/index overwritten by a crashed editor: GIT-UNREADABLE with the checkers that did not run.',
  },
  'graph-coverage-warn': {
    what: 'A graph check could not see part of the repository: the dead-export review skipped a language or lacked a declared public entrypoint, or tracked files are in a language whose imports this tool does not read.',
    why: 'ADR-250 requires evidence about both the public surface and language binding coverage.',
    fix: `Follow the finding detail. Declare public paths in limits.graph.entrypoints in ${MANIFEST_FILE} or resolve unsupported and unresolved imports before relying on export coverage. For a language with no import reader, check its imports with that language's own tooling.`,
    example: 'A language has only 70 percent binding coverage, so the tool skips its dead-export review; a C include cycle is invisible to limits.graph.cycles, and the finding says so.',
  },
  'hub-fanin-warn': {
    what: 'The module has more internal importers than limits.graph.maxFanIn allows.',
    why: 'ADR-250 reports high internal fan-in as a repository-owned advisory threshold.',
    fix: 'Review the shared interface or adjust limits.graph.maxFanIn in simt.json if the coupling is intentional.',
    example: 'Six internal modules import one module with maxFanIn set to five.',
  },
  'hub-fanout-warn': {
    what: 'The module imports more internal modules than limits.graph.maxFanOut allows.',
    why: 'ADR-250 reports high internal fan-out as a repository-owned advisory threshold.',
    fix: 'Narrow the module dependencies or adjust limits.graph.maxFanOut in simt.json if the coupling is intentional.',
    example: 'A module imports six internal modules with maxFanOut set to five.',
  },
  'import-cycle': {
    what: 'The live import graph contains a dependency cycle.',
    why: 'ADR-250 reports a canonical cycle witness when limits.graph.cycles is enabled.',
    fix: 'Remove or redirect an import on the displayed cycle. Declare legacy exclusions in limits.graph.cycles.exclude when adopting the check incrementally.',
    example: 'Two modules import each other and the finding shows both paths.',
  },
  'import-direction-violation': {
    what: 'An import or import chain violates the architecture policy in simt.json.',
    why: 'ADR-249 uses the selected import-direction marker and the repository declaration to check observed dependencies.',
    fix: `Remove the import in the displayed witness, or change architecture.layers or architecture.forbid in ${MANIFEST_FILE} if that direction is intentional.`,
    example: 'A library imports its application entry module against a declared layer direction.',
  },
  'hooks-disable': {
    what: 'The command removes or reroutes the git hooks the gates run in: core.hooksPath is unset or repointed, or the hooks directory is deleted.',
    why: 'ADR-104: the gates run from the hooks, so a quiet reroute turns every declared gate into a suggestion while check still reports the repository as adopted. The policy reports it before the command runs, not after the gates have stopped.',
    fix: 'If the reroute is deliberate, run: simt hooks install --yes afterwards, so the gates keep running.',
    example: 'git config core.hooksPath .git/hooks: refused, naming the config key that matched.',
  },
  inconsistent: {
    what: 'The project\u2019s tsconfig spells `moduleResolution` in a form the TypeScript parser accepts but the documentation does not, so it compiles and quietly disagrees with every repository that spells it the documented way.',
    why: 'The parser is case-insensitive, which is the whole reason a workspace drifts on this key: both spellings work, so nothing ever said the other one did not. Consistency with the documentation is the only spelling checkable in one repository at a time \u2014 consistency with the other repositories would need a workspace, and `check` runs in a repository on its own.',
    fix: 'Use the documented spelling the finding names; it compiles identically.',
    example: '"moduleResolution": "Bundler" where the documentation writes "bundler".',
  },
  inert: {
    what: 'The TypeScript base config is present but inert: nothing in the repository reads it, so it constrains no file.',
    why: 'ADR-026: a config nobody reads is decoration that misdescribes the artefact — the same defect as a rule no surface projects. Reported so the dead file is either wired up or deleted.',
    fix: 'Point the project tsconfig at the base, or delete the base file.',
    example: 'A tsconfig.base.json no project tsconfig extends.',
  },
  invalid: {
    what: 'A file the tool reads declares something it cannot use: a rule with unparseable frontmatter, a manifest surface no editor documents, or a checker error the compiler reports.',
    why: 'The tool reads strictly and fails loudly (ADR-088 for rules and checkers, ADR-020 for surfaces): a profile that silently skipped the broken half would project a region nobody can account for, and `rules why` could not resolve it.',
    fix: `Read the detail: it names the file and the reason. Repair the frontmatter key, the surface id, or the checker declaration it cites. When the import graph cannot be read, the detail carries the index error: delete the index file the remedy names, which is a cache, and run \`${CLI} index\`.`,
    example: 'A rule whose frontmatter has `simt-applies: [node` — the detail names the line.',
  },
  'invalid-decision-frontmatter': {
    what: 'An ADR\u2019s structured frontmatter does not parse: simt-supersedes names a record or ruling that does not exist, or the shape is not [{ adr, ruling }].',
    why: 'Plan 0003 R34: supersession is data the tooling reads (`rules why`, `why`), and frontmatter that almost parses is a claim no reader can verify. Failing here is what keeps a typo from rewriting history silently.',
    fix: 'Fix the simt-supersedes entry to [{ adr: "ADR-NNN", ruling: N }], with a real record and ruling number.',
    example: 'simt-supersedes: [{ adr: "ADR-999", ruling: 1 }] when no ADR-999 exists.',
  },
  'duplicate-decision-id': {
    what: 'Two decision records claim one number: the index only sees the first, so the second is a record no provenance answer can reach.',
    why: 'Review 0003 Q55: byId keeps one silently, and a reader of the other gets a decision the tooling cannot resolve. Failing names both files while the collision is still a rename, not a rewrite of history.',
    fix: 'Renumber the newer record to a free number, then rerun the check.',
    example: 'ADR-002-first.md and ADR-002-second.md: DUPLICATE-DECISION-ID names both.',
  },
  'decision-config-invalid': {
    what: 'The repository `decisions` configuration in `simt.json` is malformed or names an unknown key.',
    why: 'ADR-270: authority configuration fails closed; an invalid declaration never falls back to auto-detection.',
    fix: 'Run `simt conf lint` and repair `decisions` with `simt conf set` or `simt conf unset`.',
    example: '`decisions: { dir: "docs/decisions", sources: [] }` mixes shorthand and registry forms.',
  },
  'decision-source-escape': {
    what: 'A configured decision directory, profile, template, or index resolves outside the repository root.',
    why: 'ADR-205 and ADR-270: configured paths require canonical realpath containment inside the repository.',
    fix: 'Point the `decisions` path to a relative path inside the repository.',
    example: '`decisions.dir: "../shared-adr"` escapes the repository root.',
  },
  'decision-profile-invalid': {
    what: 'A decision parser profile is missing, malformed, or uses an unsupported vocabulary.',
    why: 'ADR-013 and ADR-270: parser profiles are bounded JSON data with closed filename, heading, and section vocabularies.',
    fix: 'Fix the profile JSON or select a built-in profile (`simt` or `numbered`).',
    example: '`decisions.profile: "docs/profile.json"` with an unknown heading style.',
  },
  'decision-template-invalid': {
    what: 'A decision scaffold template is missing, unreadable, or contains unknown placeholders.',
    why: 'ADR-270: templates are bounded Markdown data with fixed placeholders and cannot execute code.',
    fix: 'Update the template to use only `{{frontmatter}}`, `{{id}}`, `{{title}}`, `{{status}}`, `{{date}}`, and `{{source}}`.',
    example: 'A custom template containing `{{unknown_var}}`.',
  },
  'decision-id-mismatch': {
    what: 'A decision record’s filename ID and heading ID disagree.',
    why: 'ADR-269: identity comes from canonical `<source>:ADR-NNN`, and filename/heading disagreement is a blocking ambiguity.',
    fix: 'Align the filename prefix and the `# ADR-NNN` heading.',
    example: '`ADR-002-foo.md` whose heading says `# ADR-003 — Foo`.',
  },
  'decision-duplicate-key': {
    what: 'Multiple files in one source claim the same `<source>:ADR-NNN` key.',
    why: 'ADR-269: duplicate keys are blocking findings, never resolved by first-file or last-file order.',
    fix: 'Assign a free ADR number to the newer record.',
    example: '`ADR-002-first.md` and `ADR-002-second.md` in the same source.',
  },
  'decision-authority-missing-target': {
    what: 'A `simt-supersedes` edge points to a decision key that does not exist, or a status line states that a ruling was superseded, narrowed or withdrawn and names no record. Both are blocking in every source.',
    why: 'ADR-269, ADR-307: an explicit supersession edge must resolve to an existing target, and a stated claim must name a record the reader can resolve, whatever the source.',
    fix: 'Correct the target `adr` and `source` in `simt-supersedes`, or name the record after "by" in the status line.',
    example: '`simt-supersedes: [{ adr: "ADR-999", kind: "superseded" }]` when no `ADR-999` exists; `Status: accepted · 2026-12-10 · ruling 2 superseded` with no record named.',
  },
  'decision-authority-ambiguous-target': {
    what: 'A supersession edge resolves to more than one target.',
    why: 'ADR-269: an ambiguous target cannot establish a partial order.',
    fix: 'Qualify the target with `source` and an exact `ADR-NNN` ID.',
    example: 'Two sources both define `ADR-001` and an edge omits `source`.',
  },
  'decision-authority-missing-pin': {
    what: 'A cross-source supersession edge does not pin the target’s raw-byte `sha256` digest.',
    why: 'ADR-269: cross-source overrides must pin the target digest so package upgrades cannot silently shift meaning.',
    fix: 'Add `digest: "sha256:..."` to the `simt-supersedes` entry (or scaffold with `simt decide`).',
    example: 'A repository ADR superseding `simt:ADR-151` without a `digest` field.',
  },
  'decision-authority-digest-drift': {
    what: 'A pinned `simt-supersedes` target’s bytes changed since the edge was recorded.',
    why: 'ADR-269: stale digest pins withhold the override and report a conflict instead of guessing.',
    fix: 'Review the updated target and record a new decision or update the pin.',
    example: 'A package upgrade edits `ADR-151`, invalidating a repository `digest` pin.',
  },
  'decision-authority-missing-ruling': {
    what: 'A ruling-level `simt-supersedes` edge names a ruling number absent from the target record.',
    why: 'ADR-269: partial supersession must target a real numbered ruling.',
    fix: 'Update `ruling` in `simt-supersedes` to a ruling number present in the target.',
    example: '`simt-supersedes: [{ adr: "ADR-001", ruling: 9, kind: "narrowed" }]` when `ADR-001` has 3 rulings.',
  },
  'decision-authority-cycle': {
    what: 'Supersession edges form a cycle.',
    why: 'ADR-151 and ADR-269: authority is a strict partial order; cycles are blocking conflicts.',
    fix: 'Break the cycle in `simt-supersedes`.',
    example: '`ADR-001` supersedes `ADR-002` and `ADR-002` supersedes `ADR-001`.',
  },
  'decision-authority-conflict': {
    what: 'Two or more authority declarations conflict without an ordering edge.',
    why: 'ADR-151 and ADR-269: conflicts are results, never resolved by recency or ranking.',
    fix: 'Declare an explicit supersession edge ordering the conflicting records.',
    example: 'Simultaneous whole-record and partial supersession on the same target without ordering.',
  },
  'decision-incomparable-replacements': {
    what: 'Multiple accepted records supersede the same target or ruling without an ordering edge between them.',
    why: 'ADR-151 and ADR-269: incomparable replacements produce a conflict set rather than picking a winner.',
    fix: 'Add an explicit `simt-supersedes` edge ordering the replacements.',
    example: '`ADR-002` and `ADR-003` both supersede `ADR-001` with no edge between `ADR-002` and `ADR-003`.',
  },
  'decision-read-bound-exceeded': {
    what: 'A decision record or corpus exceeds the configured byte or record count limit.',
    why: 'ADR-270: decision reads and total corpus size are bounded.',
    fix: 'Reduce oversized decision files or adjust `decisions.maxRecordBytes` within 1 KiB–1 MiB.',
    example: 'A 2 MiB Markdown file inside `docs/decisions/`.',
  },
  'decision-authority-warning': {
    what: 'An advisory decision-authority finding (such as an unpinned legacy edge, proposal, or stale generated index).',
    why: 'ADR-269 and ADR-270: advisories surface migration or maintenance work without blocking.',
    fix: 'Inspect with `simt decide lint` or `simt doctor`, and regenerate any stale index with `simt rules decisions --yes`.',
    example: 'A pre-existing same-source `simt-supersedes` edge without a `digest` pin.',
  },
  lease: {
    what: 'The path is leased by another session, so a write here collides with work happening right now.',
    why: 'ADR-101: two sessions editing one file is the conflict no merge repairs. The lease makes the collision visible before the edit, and the report names the holder and the expiry so a wait is a number rather than a guess.',
    fix: 'Wait for the lease TTL, edit a different file, or ask the holder to release the claim.',
    example: 'A write to a file another session holds until 12:04: the message names the holder and the time.',
  },
  'lock-absent': {
    what: 'No lock is recorded: the projection was never locked, so there is nothing `--frozen` can compare against.',
    why: 'ADR-086: the lock is the byte-identical contract across machines, and `--frozen` without one would compare the projection against nothing and call it current. Reported only under --frozen, because a repository that never locked is not drift.',
    fix: 'Run: simt sync --yes to write the lock.',
    example: '`simt check --frozen` on a repo adopted before the lock existed.',
  },
  'lock-stale': {
    what: 'The inputs changed and the lock was not rewritten: something the projection is computed from moved without re-locking.',
    why: 'ADR-086: a stale lock is a lock describing another tree. Failing here is what makes the lock a contract rather than a souvenir — the wording says which of the two failures it was.',
    fix: 'Run: simt sync --yes to rewrite the lock from the current inputs.',
    example: 'A rule edited after the last sync, then `check --frozen`.',
  },
  'lock-unexplained': {
    what: 'The projection changed and the inputs did not: the outputs moved with no input change to explain them.',
    why: 'ADR-086: this is the failure the lock exists to catch — an output no input explains is either a tool bug or a hand edit inside the region, and both must be loud rather than absorbed.',
    fix: 'Run: simt sync --yes if the change is intended; if it recurs with no edits, file it as a tool defect with the lock diff.',
    example: 'Hand-edited generated text with untouched rules, then `check --frozen`.',
  },
  'lock-unreadable': {
    what: 'The lock file cannot be used: it is a directory or will not open, is not valid JSON, is not a JSON object with `inputs` and `outputs`, or records a format version this build does not read.',
    why: 'ADR-086: an unreadable lock is not an absent one — deleting the distinction would let a corrupted lock pass as "not yet locked". ADR-325: every check reports it, not only `--frozen`, because a lock that cannot be read is damage whether or not the comparison was asked for. The detail names the file and what is wrong with it, because the repair depends on what broke.',
    fix: 'A document that reads but is wrong is rewritten by: simt sync --yes. A directory or a file that will not open is removed first: rm -r simt.lock.json (rm -f for a file), then simt sync --yes.',
    example: 'A lock file truncated by a crashed write: LOCK-UNREADABLE says it is not valid JSON and names the parse error.',
  },
  'manifest-invalid': {
    what: 'The manifest itself is not usable: it does not parse, or a value in it has a shape the gate cannot run (a `gates.preCommit` written as a string, a `limits` that is not an object).',
    why: 'A manifest that parses but cannot be read still looks configured, and every consumer used to interpret the bad value differently — check reported nothing, the hooks reported zero gates. Reporting the value and its expected shape is what makes the repository fixable.',
    fix: 'Fix the named key in simt.json by hand, then run: simt sync --yes. `simt init --yes` keeps every key it does not write and will not replace the file silently.',
    example: 'gates.preCommit: "lint" instead of ["lint"]: MANIFEST-INVALID names the key and the shape it needs.',
  },
  'manifest-unknown-key': {
    what: 'The manifest carries a key this build does not read.',
    why: 'The manifest is the repository\u2019s file, so a key the tool does not know says the repository and the tool are at different versions — a fact to report, not a gate to fail. It is named with its remedy in both `check` and `sync`.',
    fix: 'Rename it to `x-<key>` to keep it as an extension key, or remove it.',
    example: 'A key written by a newer release, read by an older one: MANIFEST-UNKNOWN-KEY names the key.',
  },
  'ecosystem-record-invalid': {
    what: 'A record under .simt/ecosystems/ did not validate, so it was quarantined and the shipped record with its id (if any) is in force.',
    why: 'A local record is configuration written by the reader, and applying the fields that happened to parse is how one typo silently changes what a repository\u2019s gates do. The whole record is dropped, and the finding names the file and the field.',
    fix: 'Fix the named field, or delete the file to keep the shipped record.',
    example: 'A record with `manifestOrder` and no `facts`: ECOSYSTEM-RECORD-INVALID names the field and why it is required.',
  },
  malformed: {
    what: 'The generated region\u2019s markers do not parse: the begin/end lines are damaged, duplicated, or in the wrong order.',
    why: 'The markers are the machine-readable boundary between owned prose and generated text. A region the parser cannot bound cannot be diffed, so the gate reports the damage (with the line) instead of guessing which half is yours.',
    fix: 'Restore the marker lines, or delete the whole region and run: simt sync --yes to rewrite it cleanly.',
    example: 'Two BEGIN lines after a bad merge: MALFORMED names the line.',
  },
  misplaced: {
    what: 'The region is intact but not at the top of the file, so it overrides the settings below it — and in this format the last matching definition wins, so the repository\u2019s own settings silently stop applying.',
    why: 'ADR-025: the baseline belongs where it cannot change meaning by position. The bytes are right and the meaning is wrong, which is the hardest kind of drift to notice, so it gets its own finding rather than a note.',
    fix: 'Move the region markers above your own settings, or delete the region and set what you need.',
    example: 'A project header prepended above the generated region in AGENTS.md.',
  },
  orphaned: {
    what: 'A managed rule file this run would not write: narrowing a surface\u2019s output left a file the tool once generated and now ignores.',
    why: 'ADR-021 ruling 6: sync does not delete a file it once wrote, and the gate must not fail on one either — a finding sync cannot repair and would never write again is a note with a remedy, not a problem (ADR-051 draws the same line for pointers).',
    fix: 'Delete it by hand if it is truly stale, or leave it: the gate reports and passes.',
    example: 'A .mcc rule dropped from the surface set, still on disk.',
  },
  optional: {
    what: 'The repo runs GitHub Actions but lacks one of the two .github files `init` writes at adoption (\u201csimt-dev-check.yml\u201d, \u201cdependabot.yml\u201d): the file is offered, not present.',
    why: 'ADR-023: the file is written once at adoption and is the repository\u2019s file after that \u2014 a repo without it declined the offer. A decision is not a defect, so both commands report the absence with its remedy and leave the verdict green.',
    fix: 'Run: simt init --yes to accept the offer, or leave it: the gate reports and passes.',
    example: 'An Actions repo with no simt-dev-check.yml: OPTIONAL names the file and the remedy.',
  },
  'pack-declared-twice': {
    what: 'The manifest declares the same pack twice: the second declaration is read as the first, so one of them is dead text.',
    why: 'ADR-065: a pack declaration is a pin, and two pins for one name cannot both be true. The resolver reads the first and reports the second rather than merging them and guessing.',
    fix: 'Remove the duplicate entry, then: simt sync --yes.',
    example: 'Two { name: "house" } entries after a bad merge of simt.json.',
  },
  'pack-digest-mismatch': {
    what: 'The pack\u2019s bytes no longer match the digest the manifest pins: someone edited the vendored copy, or vendored different bytes than the pin records.',
    why: 'ADR-065: the digest is the per-repo answer to "which bytes were these". The pack still projects — dropping it would let the remedy delete the rules it carries, which is the opposite of what the reader meant — but the gate stays red until the pin is re-recorded, and both digests are printed.',
    fix: 'Restore the pinned bytes with: git checkout -- .simt/packs/<name> (or record the new digest, then: simt sync --yes).',
    example: 'A hand edit inside .simt/packs/house/rules/: PACK-DIGEST-MISMATCH prints both digests.',
  },
  'pack-missing': {
    what: 'The manifest declares a pack with no directory: every rule the pack carries is missing from this repository\u2019s projection.',
    why: 'ADR-065: a region rendered without half its rules tells the reader something false, and the next sync would overwrite the truth on disk with the shorter region. The remedy restores the bytes git has — sync cannot help, because it would render the region without the pack and call it current.',
    fix: 'Restore it with: git checkout -- .simt/packs/<name> (or remove the declaration, then: simt sync --yes).',
    example: 'A fresh clone with .simt/packs untracked: PACK-MISSING names the directory.',
  },
  'pack-migrate-refused': {
    what: 'A pinned pack could not be moved onto local profiles: the manifest is unreadable, the pack is undeclared or missing, its bytes no longer digest to the pin, a rule has no id, two rules collide, or a profile already holds different bytes.',
    why: 'ADR-208: the migration copies the pack byte for byte, so every refusal is a case where copying would change the effective rules, launder an edit nobody reviewed, or overwrite a rule the repository wrote. Guessing in any of them is worse than the pack staying where it is.',
    fix: 'Read the remedy on the finding: restore the pinned bytes, declare the pack, add the missing id, rename a colliding rule, or move the existing profile aside; then run: simt pack migrate <name> --yes.',
    example: 'A pack edited after it was pinned: PACK-MIGRATE-REFUSED names the pin and the digest, and writes nothing.',
  },
  'pack-name-invalid': {
    what: 'The manifest names a pack that cannot be a directory name: it escapes the pack directory or uses characters a path cannot hold.',
    why: 'ADR-065: a pack name is built into a path the renderer reads, so a hand-edited manifest pointing outside the repository would make the region depend on bytes the reader does not have — the one failure this tool exists to prevent.',
    fix: 'Correct or remove the entry, then: simt sync --yes.',
    example: '{ name: "../escape" }: PACK-NAME-INVALID, and the entry is not resolved as a pack.',
  },
  'pack-unpinned': {
    what: 'The pack has no digest: nothing records which bytes it was declared at. Its rules still render, and the gate stays green.',
    why: 'ADR-065: an absent pin is a missing record, not a mismatch — refusing to project would punish a repository for a field the tool treats as optional. Reported with the digest to record, so pinning is one copy-paste.',
    fix: 'Record the printed digest as its digest, then: simt sync --yes.',
    example: 'A freshly vendored pack before the first pin: PACK-UNPINNED prints the digest.',
  },
  'plan-config-invalid': {
    what: 'The plans configuration or configured tracker template in simt.json is malformed or resolves outside the repository.',
    why: 'ADR-082 / ADR-205: plan configuration fails closed so tracker commands and gates never guess a layout or read outside the repo.',
    fix: 'Fix the `plans` section in simt.json (or restore the configured template file), then run: simt conf lint and simt check.',
    example: 'plans.template pointing at a missing file: PLAN-CONFIG-INVALID simt.json.',
  },
  'plan-dependency-cycle': {
    what: 'Two or more slices in a plan tracker form a circular dependency chain.',
    why: 'A dependency cycle prevents any slice in the cycle from ever becoming ready and breaks topological scheduling.',
    fix: 'Edit the tracker table to break the cycle, then verify with: simt plan lint.',
    example: 'S01 depends on S02 and S02 depends on S01: PLAN-DEPENDENCY-CYCLE.',
  },
  'plan-duplicate-id': {
    what: 'Two rows share the same slice ID: either in the same plan tracker document, or across two live (non-archived) documents.',
    why: 'ADR-279: a bare slice ID is accepted only while it names exactly one row across the active documents. A duplicate makes `plan done`, `slice start`, and dependency links ambiguous — within a document, or across documents. An archived row is a frozen scope: a collision with one is resolved by qualifying <doc>:<id>, not by rewriting a closed record.',
    fix: 'Rename or remove the duplicate row in the tracker file, then verify with: simt plan lint.',
    example: 'Two rows both declaring ID S04 in one plan file, or ID S01 in two live plan files: PLAN-DUPLICATE-ID.',
  },
  'plan-malformed-row': {
    what: 'A tracker table row does not have enough cells to parse its required columns.',
    why: 'Malformed rows silently drop slices or corrupt column alignment during tracker writes.',
    fix: 'Repair the pipe-delimited row in the plan document, then verify with: simt plan lint.',
    example: 'A tracker row missing trailing cells: PLAN-MALFORMED-ROW.',
  },
  'pointer-blocked': {
    what: 'The pointer file cannot be written where it belongs: something the tool does not own blocks the path.',
    why: 'ADR-051: the pointer is the reader\u2019s only route to the rules, so a blocked pointer is not a convenience failing — it is the rules going unread. The gate fails rather than leaving a reader with a pointer at a file that is not the rules.',
    fix: 'Remove or relocate the blocking file, then: simt sync --yes.',
    example: 'A hand-written CLAUDE.md where the pointer belongs: POINTER-BLOCKED.',
  },
  'pointer-unread': {
    what: 'The pointer aims at a file the reader will not read: it names a path no adopted surface documents.',
    why: 'ADR-051: a pointer the reader never follows is a rule nobody is held to. Sync refuses to write it (a gate whose remedy is the command being run is worse than a noisy gate); check is where it blocks.',
    fix: 'Point the surface at a path the reader loads, or drop the surface.',
    example: 'A surface aimed at docs/notes.md: POINTER-UNREAD names the path.',
  },
  'prose-partial-supersession': {
    what: 'An ADR states a partial supersession only in prose: "ruling N superseded by ADR-MMM" with no matching simt-supersedes frontmatter entry, so tooling cannot see the move.',
    why: 'Plan 0003 R34 with ADR-049: a supersession the parser cannot see is a ruling that `rules why` reports as still standing. Stating it twice — prose for the reader, frontmatter for the tool — is what keeps history from being rewritten by a typo.',
    fix: 'Declare simt-supersedes: [{ adr: "ADR-MMM", ruling: N }] in the record\u2019s frontmatter.',
    example: 'A status line "ruling 2 narrowed by ADR-024" with empty frontmatter: the lint names the raw clause.',
  },
  push: {
    what: 'The command pushes: a remote mutation, which needs explicit approval before it runs.',
    why: 'ADR-001: a push can deploy, migrate, or rewrite a branch the remote treats as production, and the agent that ran the tests is not the one who decides to publish them.',
    fix: 'Ask for approval first; commit locally and report the SHA in the meantime.',
    example: 'git push origin main: refused before it runs, with the approval line to ask for.',
  },
  reformatted: {
    what: 'The manifest\u2019s content is what simt-dev would write, but the bytes differ: another formatter owns this file\u2019s shape.',
    why: 'ADR-050: a formatter that rewrites the file on every run and a tool that rewrites it back would fight forever, with init as the only repair — which re-runs adoption to change one file\u2019s formatting. Comparing content-to-content isolates the real question: does another tool own this file.',
    fix: 'Add simt.json to .prettierignore (a generated file is not prose), then: simt sync --yes.',
    example: 'Prettier collapsing the manifest to one line: REFORMATTED, content identical.',
  },
  'required-file': {
    what: 'A rule requires a file the repository does not have: the project is missing something its own rules demand.',
    why: 'ADR-088: required-file is a declared checker, and a declaration nobody verifies is a wish. The gate fails because the rule\u2019s author already decided this file is load-bearing.',
    fix: 'Add the file, or amend the rule if the requirement moved on.',
    example: 'A rule requiring SECURITY.md in a repo without one.',
  },
  rewrite: {
    what: 'The command amends, rebases, resets --hard, force-pushes or passes --no-verify: each one rewrites history or skips a declared gate.',
    why: 'ADR-017: the gates are the contract, and every one of these forms is the escape that turns them into a suggestion. A skipped gate leaves no trace for the next reader, which is why the policy refuses rather than warns.',
    fix: 'Commit a new commit instead, or ask for approval before rewriting history.',
    example: 'git commit --amend, git reset --hard, git push --force: each reports this code and the flag that matched.',
  },
  'stale-generated-field': {
    what: 'Generated manifest fields do not match what simt-dev writes: the projection SHA, the stack, or the version pin drifted without a re-run. A repository that declared `projection.follows: "source"` carries no pin, so only a leftover pin can be stale there.',
    why: 'ADR-050: sync repairs exactly this field set and nothing else, so init\u2019s re-adoption is never the repair for a stale field. check names the fields; sync rewrites them. ADR-200: a follows-source repository writes the declaration in place of the pin pair, and a pin left beside it is exactly the stale field this names.',
    fix: 'Run: simt sync --yes.',
    example: 'A hand-bumped version pin with the old projection SHA still recorded.',
  },
  unmanaged: {
    what: 'The file exists but carries no generated region: the repository was never adopted, or the region was deleted by hand.',
    why: 'ADR-025: with no region there is no baseline to verify against. Unmanaged is the normal mid-migration state, and the gate says so with the command that moves it forward rather than failing mysteriously.',
    fix: 'Run: simt sync --yes to write the region (or simt init for a first adoption).',
    example: 'AGENTS.md present, hand-written, no simt region: UNMANAGED.',
  },
  'unknown-gate-cwd': {
    what: 'gates.cwd names a gate the manifest never declares: the working-directory override points at nothing.',
    why: 'ADR-017: an override for a gate that does not exist cannot run, and a gate that cannot run fails closed on every commit. Reported here so the typo surfaces before the first commit, not after.',
    fix: 'Correct the gate name in gates.cwd, or declare the gate it was meant for.',
    example: 'gates.cwd.test set while the manifest declares no test gate.',
  },
  unreadable: {
    what: 'The gate could not read a file it must verify: permissions, a broken symlink, or an I/O error — anything but a clean absence.',
    why: 'A check that is wrong about existence is worse than one that crashes: only ENOENT is absence, and every other failure is reported with its own code rather than folded into "missing". The gate refuses rather than passing a repository it never inspected.',
    fix: 'Read the detail (it carries the OS error): fix permissions, remove the broken link, then re-run.',
    example: 'AGENTS.md unreadable (EACCES): UNREADABLE with the errno, not ABSENT.',
  },
  unresolvable: {
    what: 'The checked-in gate workflow cannot resolve simt-dev from anything the repository declares: no pinned devDependency, no release binary kept in the repository, and, with no package.json, no install step for it in the workflow.',
    why: 'Review 0003 Q31: a green tick from a check that never ran is the one outcome worse than a red one. The workflow installs whatever the repo pins, so a repo that pins nothing gates nothing — reported here instead of failing open in CI. A simt installed on the machine running check is not counted: the workflow runs on a machine that does not have it.',
    fix: 'Run the install the finding names (the repo manager\u2019s add-dev command) so CI restores the pinned dependency.',
    example: 'A pnpm repo whose workflow says npm ci with no simt-dev dependency: UNRESOLVABLE names pnpm add -D.',
  },
  unrunnable: {
    what: 'A declared gate cannot run here: the command it needs is not on PATH, or its runner is missing.',
    why: 'ADR-017: a gate that cannot run fails closed on every commit once hooks are installed — after the reader committed, which is the wrong order. check reports it before anyone installs anything, with the probe result that proved it.',
    fix: 'Install the missing program, declare the gate\u2019s command in gates.commands, or drop the gate from the manifest.',
    example: 'A lint gate naming eslint with no eslint on PATH: UNRUNNABLE names the probe.',
  },
  'version-mismatch': {
    what: 'The binary running the gate is not the version the manifest pins: the gate that runs is not the gate CI runs. A repository that declared `projection.follows: "source"` has no release pin, so this finding never applies to it.',
    why: 'ADR-059: the version a repository runs is the one it pinned, and a stale binary would run a different gate than the one the pin promises. The mismatch fails the gate rather than warning, because a warning is a gate that passes while disagreeing with CI. ADR-200: a repository that runs from a source checkout declares `projection.follows: "source"` and pins no release, so there is no version to mismatch.',
    fix: 'Run: simt upgrade --yes to move the pin (and the binary) forward.',
    example: 'Pin simt-dev 0.5.0 with 0.6.2 installed: VERSION-MISMATCH names both.',
  },
};
