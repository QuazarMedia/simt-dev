// The finding rows for the statuses a declared checker, a graph limit or the runner emits.
//
// None of these rows states a weight. The checker table and the graph policy table each
// declare, beside the code that emits a status, whether it blocks, and the registry
// composes that in; a row here that restated it would be a second place to disagree, so the
// registry refuses one.

import { CLI, MANIFEST_FILE, cmd } from '../../name.mjs';

export const CHECKER_ROWS = {
  'broken-relative-import': {
    explain: {
      what: 'An observed relative import resolves to no tracked or working-tree file.',
      why: 'ADR-250 requires configured relative import checks to follow the live tree, including renames and deletions.',
      fix: `Correct the specifier at the reported line or restore the target, then run ${CLI} check.`,
      example: 'A module still imports "./rates.mjs" after that file was renamed.',
    },
  },
  'check-unbuilt': {
    explain: {
      what: 'A marked rule line names a checker that has nothing to run against here. Either an import-direction marker has no architecture policy in simt.json, or the directory is not a git repository, so the checkers that read the tracked files or the uncommitted diff did not run. The detail names which.',
      why: 'ADR-249 requires the receiving repository to declare the directions it wants to enforce. ADR-088 ruling 4 and ADR-320: a directory with no git has no tracked tree to count and no diff to read, which is not a failure, but the projected rule says the checker is enforced, so a repository that is not enforcing it is told.',
      fix: `For import-direction, declare architecture.layers or architecture.forbid in simt.json. For a directory that is not a repository, run \`${CLI} check\` inside a git repository (\`git init\` makes the directory one).`,
      example: 'A rule names import-direction in a repository that has yet to declare layers, or a copy of a repository without its .git directory: CHECK-UNBUILT names max-file-lines and forbid-regex.',
    },
  },
  'dead-export': {
    explain: {
      what: 'A declared export outside the public entrypoints has no observed cross-file binding.',
      why: 'ADR-250 treats this as advisory and requires entrypoints and sufficient language binding coverage.',
      fix: 'Remove the export if it is unused or declare the public path in limits.graph.entrypoints in simt.json.',
      example: 'An internal module still exports a helper after its last caller was removed.',
    },
  },
  'diff-overflow': {
    remedy: () => `commit this file's change on its own: \`${cmd('check')}\` reads only uncommitted changes, so a committed file leaves the diff`,
    explain: {
      what: 'A file adds more text than check reads for one file, so a forbid-regex marker could not be checked against it.',
      why: 'ADR-320: a change that cannot be read in full has not passed the pattern it was meant to be checked against. An empty answer for it was the defect: a large append to one file removed the findings for every other file with it.',
      fix: (remedy, sentence) => `${sentence(remedy())}. Then re-run \`${CLI} check\`.`,
      example: 'A generated 10 MB data file appended to in the working tree: DIFF-OVERFLOW names the file, and the other files are still checked.',
    },
  },
  'file-lines': {
    remedy: () => 'split the file, or name it in limits.fileLines.exclude',
    explain: {
      what: 'A file is longer than the hard ceiling, limits.fileLines.error: it fails the gate.',
      why: 'ADR-300 and ADR-319: the rule has two tiers, a review trigger and a hard ceiling, and excluded files are exempt. The tool ships defaults for both; a repository sets its own in simt.json, and the ceiling is never a number an agent negotiates at write time.',
      fix: (remedy, sentence) => `${sentence(remedy())} — not by editing the generated line.`,
      example: 'A module longer than limits.fileLines.error with no exemption: FILE-LINES names the file, its line count and the ceiling.',
    },
  },
  'file-lines-warn': {
    explain: {
      what: 'A file is longer than the review trigger, limits.fileLines.warn, but not the ceiling; or a limits.fileLines.exclude entry names no tracked path. Reported, and the gate stays green.',
      why: 'ADR-300: the trigger exists to start a review, not to fail a gate. A warning that failed would turn every growing file into a red repository months before the ceiling mattered.',
      fix: 'No fix needed unless the growth continues: review the file, say why it stays whole, or split it early. For an exclude entry, name a tracked file or directory as a path (a pattern matches nothing), or remove the entry.',
      example: 'A file between the two thresholds: FILE-LINES-WARN names it and the trigger, and the exit is still 0. An exclude entry of gen/** names nothing, so FILE-LINES-WARN names the entry on the manifest.',
    },
  },
  'forbid-regex': {
    explain: {
      what: 'A rule forbids a pattern and the pattern occurs: the file contains text the repository\u2019s own rules refuse.',
      why: 'ADR-088: declared checkers read the rule source, not the folded region, so a line that left the prompt is still the line that runs. The rule is the decision; this finding is its enforcement.',
      fix: 'Remove the matching text, or amend the rule if the pattern is now legitimate.',
      example: 'A rule forbidding `console.log` in a file that logs to the console.',
    },
  },
  'forbidden-path': {
    explain: {
      what: 'A path the repository forbids was touched: the change reaches a file the rules say is out of bounds.',
      why: 'ADR-088: path checkers are declared beside the rules they protect, and a gate that watched content but not location would guard the words while the layout rotted.',
      fix: 'Revert the touch, move the work to an allowed path, or amend the rule.',
      example: 'A commit editing generated output the rules declare read-only.',
    },
  },
  'git-unreadable': {
    explain: {
      what: 'git could not be run or could not read this repository, so the checkers that need the tracked files or the uncommitted diff did not run. The finding names git\u2019s own error and the checkers.',
      why: 'ADR-320: a checker that did not read the tree has not passed it. Reporting such a repository as current was the defect, and it was a quiet one: a CI image with no git, or a corrupt index, turned every file-length, forbidden-path and forbidden-pattern finding into silence.',
      fix: `Read the detail. If git is missing, install it and put it on PATH. If the repository is damaged, run \`git status\`; a corrupt index is rebuilt by deleting the file \`git rev-parse --git-path index\` names and running \`git reset\`. Then re-run \`${CLI} check\`.`,
      example: 'git absent from PATH in a minimal CI image, or a .git/index overwritten by a crashed editor: GIT-UNREADABLE with the checkers that did not run.',
    },
  },
  'graph-coverage-warn': {
    explain: {
      what: 'A graph check could not see part of the repository: the dead-export review skipped a language or lacked a declared public entrypoint, or tracked files are in a language whose imports this tool does not read.',
      why: 'ADR-250 requires evidence about both the public surface and language binding coverage.',
      fix: `Follow the finding detail. Declare public paths in limits.graph.entrypoints in ${MANIFEST_FILE} or resolve unsupported and unresolved imports before relying on export coverage. For a language with no import reader, check its imports with that language's own tooling.`,
      example: 'A language has only 70 percent binding coverage, so the tool skips its dead-export review; a C include cycle is invisible to limits.graph.cycles, and the finding says so.',
    },
  },
  'hub-fanin-warn': {
    explain: {
      what: 'The module has more internal importers than limits.graph.maxFanIn allows.',
      why: 'ADR-250 reports high internal fan-in as a repository-owned advisory threshold.',
      fix: 'Review the shared interface or adjust limits.graph.maxFanIn in simt.json if the coupling is intentional.',
      example: 'Six internal modules import one module with maxFanIn set to five.',
    },
  },
  'hub-fanout-warn': {
    explain: {
      what: 'The module imports more internal modules than limits.graph.maxFanOut allows.',
      why: 'ADR-250 reports high internal fan-out as a repository-owned advisory threshold.',
      fix: 'Narrow the module dependencies or adjust limits.graph.maxFanOut in simt.json if the coupling is intentional.',
      example: 'A module imports six internal modules with maxFanOut set to five.',
    },
  },
  'import-cycle': {
    explain: {
      what: 'The live import graph contains a dependency cycle.',
      why: 'ADR-250 reports a canonical cycle witness when limits.graph.cycles is enabled.',
      fix: 'Remove or redirect an import on the displayed cycle. Declare legacy exclusions in limits.graph.cycles.exclude when adopting the check incrementally.',
      example: 'Two modules import each other and the finding shows both paths.',
    },
  },
  'import-direction-violation': {
    explain: {
      what: 'An import or import chain violates the architecture policy in simt.json.',
      why: 'ADR-249 uses the selected import-direction marker and the repository declaration to check observed dependencies.',
      fix: `Remove the import in the displayed witness, or change architecture.layers or architecture.forbid in ${MANIFEST_FILE} if that direction is intentional.`,
      example: 'A library imports its application entry module against a declared layer direction.',
    },
  },
  invalid: {
    slot: 'rules',
    explain: {
      what: 'A file the tool reads declares something it cannot use: a rule with unparseable frontmatter, a manifest surface no editor documents, or a checker error the compiler reports.',
      why: 'The tool reads strictly and fails loudly (ADR-088 for rules and checkers, ADR-020 for surfaces): a profile that silently skipped the broken half would project a region nobody can account for, and `rules why` could not resolve it.',
      fix: `Read the detail: it names the file and the reason. Repair the frontmatter key, the surface id, or the checker declaration it cites. When the import graph cannot be read, the detail carries the index error: delete the index file the remedy names, which is a cache, and run \`${CLI} index\`.`,
      example: 'A rule whose frontmatter has `simt-applies: [node` — the detail names the line.',
    },
  },
  'required-file': {
    explain: {
      what: 'A rule requires a file the repository does not have: the project is missing something its own rules demand.',
      why: 'ADR-088: required-file is a declared checker, and a declaration nobody verifies is a wish. The gate fails because the rule\u2019s author already decided this file is load-bearing.',
      fix: 'Add the file, or amend the rule if the requirement moved on.',
      example: 'A rule requiring SECURITY.md in a repo without one.',
    },
  },
};
