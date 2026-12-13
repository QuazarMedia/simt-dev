// The finding rows for the ids only `doctor` reports. `severity` is theirs to declare, because
// no gate exit code reads them: a repair the reader has not chosen, or a state that is described and
// not failed.

import { CLI, MANIFEST_FILE, cmd } from '../../name.mjs';

/** The words `--root <root>` for the command a repair names when it was asked about one repository, and none when it was not. */
const at = (root) => (root === undefined ? [] : ['--root', root]);

const GC = `run: ${cmd('slice', 'gc', '--yes')} (or ${cmd('doctor', '--fix', '--yes')})`;

export const DOCTOR_ROWS = {
  fingerprint: {
    severity: 'error',
    explain: {
      what: 'The root named could not be read as a repository: it is not a directory, or its files could not be listed. Nothing else can be said about it, so nothing else is reported.',
      why: 'ADR-330: every other finding is built on the classification of the repository, and a finding built on a guess describes a configuration the reader does not have. The run fails with the configuration exit code rather than report on a directory it could not read.',
      fix: `Run: ${CLI} doctor from inside the repository, or with --root set to a directory that exists.`,
      example: 'doctor --root ./typo, where ./typo does not exist: FINGERPRINT names the path and the reason, and the run exits with the configuration code.',
    },
  },
  'manifest-absent': {
    severity: 'warning',
    remedy: ({ root } = {}) => `run: ${cmd('init', ...at(root), '--yes')}`,
    explain: {
      what: `The repository has no ${MANIFEST_FILE}: it was never adopted, so there is nothing to check the rest of it against.`,
      why: 'ADR-330: an unadopted repository is described, not failed, so this is a warning. Adoption chooses the rules, the regions and the CI a repository carries, and a repair only restores what was chosen, so doctor lists it and never applies it under any flag.',
      fix: (remedy) => `Read the plan \`${CLI} init\` prints, then ${remedy()}.`,
      example: 'A fresh clone of a repository that has never run init: MANIFEST-ABSENT, and every check that reads the manifest is skipped.',
    },
  },
  'manifest-unreadable': {
    severity: 'warning',
    remedy: () => `fix ${MANIFEST_FILE} by hand, or restore it from version control`,
    explain: {
      what: `${MANIFEST_FILE} exists and cannot be read or parsed as JSON. doctor lists it and leaves the file alone; \`check\` reports the same file as manifest-invalid and fails.`,
      why: 'ADR-330: doctor keeps this a warning, as it was before the exit code followed severity. An unreadable manifest is a hand edit, not a repair, and re-rendering it would destroy whatever the other tool was saying; only a human knows which bytes were intended.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'A merge left conflict markers in the manifest: MANIFEST-UNREADABLE carries the parser message and its position.',
    },
  },
  'manifest-stale': {
    severity: 'error',
    remedy: ({ root } = {}) => `run: ${cmd('sync', ...at(root), '--yes')}`,
    explain: {
      what: 'Fields of the manifest that this tool writes (the projection pin, the stack, the generated comment) do not match what it would write now. doctor names the fields and offers the repair as a safe fix; `check` reports the same defect as stale-generated-field.',
      why: 'ADR-050: sync repairs exactly this field set and nothing else, and doctor --fix applies that same repair rather than one of its own. The gate fails on it, so doctor exits with the configuration code until it is repaired (ADR-330).',
      fix: (remedy, sentence) => `${sentence(remedy())}, or ${CLI} doctor --fix --yes, which applies the same repair and journals it for ${CLI} undo.`,
      example: 'A hand-bumped version pin with the old projection SHA still recorded: MANIFEST-STALE names projection.',
    },
  },
  'hooks-incomplete': {
    severity: 'warning',
    remedy: ({ root } = {}) => `run: ${cmd('hooks', 'install', ...at(root), '--yes')}`,
    explain: {
      what: 'The hooks this repository declares gates for are not all installed, or an installed shim is out of date: a declared gate has no hook running it, or a hook is routed that enforces nothing.',
      why: 'ADR-018: an unset hooks path is not an absent hook, so the state is read from what git actually runs, and a gate that no hook runs is a suggestion. ADR-122: doctor --fix installs through the same plan as hooks install, so the two cannot disagree about what is installed.',
      fix: (remedy, sentence) => `${sentence(remedy())}, or ${CLI} doctor --fix --yes, which applies the same plan and journals it.`,
      example: 'prePush declares test and there is no pre-push shim: HOOKS-INCOMPLETE says pre-push is not installed.',
    },
  },
  'hooks-takeover': {
    severity: 'warning',
    remedy: ({ root } = {}) => `inspect the existing hooks, then run: ${cmd('hooks', 'install', ...at(root), '--yes')}`,
    explain: {
      what: 'Git runs hooks this tool did not write, or routes hooks somewhere other than its own hooks directory. Installing the shims would replace what runs today.',
      why: 'ADR-018: routing replaces the whole directory git reads from, so a live hand-written hook stops running unless somebody read it first. The bytes would be journaled, and the decision still belongs to a human, so --fix never applies it.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'An executable hand-written .git/hooks/pre-commit in a repository whose manifest declares a pre-commit gate.',
    },
  },
  'journal-unignored': {
    severity: 'warning',
    explain: {
      what: 'The write journal that `undo` reads is on disk and .gitignore does not ignore .simt/local/, so the next commit would share local undo state.',
      why: 'The journal is machine-local: committed, it offers one reader\u2019s undo to another on a different tree. The repair is one ignore line, local and idempotent, so --fix applies it and journals the edit.',
      fix: `Run: ${CLI} doctor --fix --yes, which adds .simt/local/ to .gitignore, or add that line yourself.`,
      example: 'A repository that ran writers before its .gitignore gained the line: JOURNAL-UNIGNORED counts the sets on disk.',
    },
  },
  'shared-copy': {
    severity: 'warning',
    remedy: () => `run: ${cmd('shared', 'install', '--yes')}`,
    explain: {
      what: 'This repository declares shared rules in its manifest, and the copy they were moved into at user level is stale, absent, unreadable or not a target here. A reader without that copy loses the rules the region leaves out.',
      why: 'ADR-084: the region is a function of the declaration, not of the reader\u2019s home directory, so CI and the reader render the same bytes. doctor is the one command that reads the copy; it reports and does not fail the gate. The copy lives outside the repository, past what undo can restore, so --fix never writes it.',
      fix: (remedy, sentence) => `${sentence(remedy())} for an absent or stale copy; for an unreadable one the detail names the cause.`,
      example: 'A teammate who never ran shared install: SHARED-COPY absent, and the region\u2019s index says which rules it left out.',
    },
  },
  'workspace-config': {
    severity: 'error',
    remedy: () => 'fix the JSON, or remove the file',
    explain: {
      what: 'The workspace configuration file exists and does not parse, so doctor cannot say which workspace the tool would act on.',
      why: 'ADR-014: the workspace is configuration and every command reports where its answer came from; a file that exists and does not parse is a mistake, where no file at all is a normal single-repository setup. ADR-035: text and --json fail the same way, with the parse error.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'A workspace config with a trailing comma: WORKSPACE-CONFIG carries the parser message and exits with the configuration code.',
    },
  },
  'slice-orphaned-worktree': {
    severity: 'warning',
    remedy: ({ clean = true, path = 'the path' } = {}) => (clean ? GC : `inspect ${path} and commit, finish, or remove it manually`),
    explain: {
      what: 'A slice worktree has no active slice and no prompt record: work nothing tracks. A clean one is removed by --fix; one with uncommitted, untracked or unmerged work is listed with its counts.',
      why: 'Removing a worktree loses what is in it, so doctor removes only one with nothing in it (no dirty files, no untracked files, nothing ahead of its base) and lists the rest with the reason each needs a human.',
      fix: (remedy, sentence) => `${sentence(remedy({ clean: true }))} for a clean worktree; for one with work in it, ${remedy({ clean: false })}.`,
      example: 'A slice whose tracker row went back to Queued while its worktree stayed on disk.',
    },
  },
  'slice-state-drift': {
    severity: 'warning',
    explain: {
      what: 'The tracker and the local slice state disagree: a row is in progress with no worktree, or a worktree is missing for a slice the tracker says is started.',
      why: 'Both sides are records a person made, and neither is right by default, so doctor never reconciles them: the reader decides whether the slice resumes or ends.',
      fix: `Run: ${CLI} slice status, then reopen with ${CLI} slice start <id> --reopen --yes or abandon with ${CLI} slice abandon <id> --yes.`,
      example: 'Row S3 is In progress and its worktree under .simt/local/worktrees was deleted by hand.',
    },
  },
  'slice-lease-expired': {
    severity: 'warning',
    remedy: () => GC,
    explain: {
      what: 'The lease store, .simt/local/leases.json, still holds slice leases whose time has passed. Nothing treats an expired lease as held; they only hide which sessions are live.',
      why: 'Pruning removes only records whose expiry has passed, under the store\u2019s lock, so it is local and idempotent and --fix applies it.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'A session that ended without releasing its slice: SLICE-LEASE-EXPIRED counts the expired leases.',
    },
  },
  'slice-lease-unreadable': {
    severity: 'warning',
    explain: {
      what: 'The lease store, .simt/local/leases.json (or the legacy .simt/leases.json), is not valid JSON, cannot be opened, or holds no leases array. Every command that reads claims reads none from it, so `slice status` and the hooks cannot tell which slices are leased.',
      why: 'The file is local coordination state: the claims in it belong to other sessions, so doctor reports it and never deletes or rewrites it, and `--fix` leaves it. Moving it aside discards nothing a reader can still use, because a file that cannot be read already enforces nothing.',
      fix: `Run: mv .simt/local/leases.json .simt/local/leases.json.bad from the repository's main checkout (the detail names the file that failed). The next claim from ${CLI} lease or ${CLI} slice start writes a fresh file.`,
      example: 'A hand edit that left a trailing comma in leases.json: SLICE-LEASE-UNREADABLE carries the parser message and its position.',
    },
  },
  'slice-status-unreadable': {
    severity: 'warning',
    remedy: () => `run: ${cmd('slice', 'status')}`,
    explain: {
      what: 'The slice status, the collection of worktrees, prompt records, briefs and leases that `slice status` prints, failed with an error. doctor reports the failure instead of a list of slices it could not read.',
      why: 'An empty report is also what a repository that never used slices says, so a failure read as "no slices" looks like a clean installation. This is a warning: nothing `check` gates on is affected.',
      fix: (remedy, sentence) => `${sentence(remedy())}, which prints the same failure. A path under .simt/local/worktrees that is a file rather than a directory, or a worktree git cannot run in, is the usual cause.`,
      example: 'A stray file named after a slice at .simt/local/worktrees/<slice>: the status stops with spawn ENOTDIR.',
    },
  },
  'decision-index-stale': {
    severity: 'warning',
    remedy: () => `run: ${cmd('rules', 'decisions', '--yes')}`,
    explain: {
      what: 'The generated repository decision index, the file configured under decisions in the manifest, no longer matches the records it lists.',
      why: 'ADR-317 and ADR-318: the index is generated, and the writers that change records and sync regenerate it through one function; doctor --fix applies through the same function, so the three cannot disagree about what is stale.',
      fix: (remedy, sentence) => `${sentence(remedy())} (or ${CLI} doctor --fix --yes).`,
      example: 'A record filed by hand after the index was last generated.',
    },
  },
};
