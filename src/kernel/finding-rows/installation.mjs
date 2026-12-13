// The finding rows for the statuses `check` reports about the manifest, its gates, its lock, its
// packs and its plan tracker. The three gate statuses are what the `gates` slot of the
// `status --line` record counts.

import { CLI, MANIFEST_FILE, cmd } from '../../name.mjs';

const SYNC = `run: ${cmd('sync', '--yes')}`;

export const INSTALLATION_ROWS = {
  'version-mismatch': {
    weight: 'blocking',
    remedy: () => `run: ${cmd('upgrade', '--yes')}`,
    explain: {
      what: 'The binary running the gate is not the version the manifest pins: the gate that runs is not the gate CI runs. A repository that declared `projection.follows: "source"` has no release pin, so this finding never applies to it.',
      why: 'ADR-059: the version a repository runs is the one it pinned, and a stale binary would run a different gate than the one the pin promises. The mismatch fails the gate rather than warning, because a warning is a gate that passes while disagreeing with CI. ADR-200: a repository that runs from a source checkout declares `projection.follows: "source"` and pins no release, so there is no version to mismatch.',
      fix: (remedy, sentence) => `${sentence(remedy())} to move the pin (and the binary) forward.`,
      example: 'Pin simt-dev 0.5.0 with 0.6.2 installed: VERSION-MISMATCH names both.',
    },
  },
  unrunnable: {
    weight: 'blocking',
    slot: 'gates',
    explain: {
      what: 'A declared gate cannot run here: the command it needs is not on PATH, or its runner is missing.',
      why: 'ADR-017: a gate that cannot run fails closed on every commit once hooks are installed — after the reader committed, which is the wrong order. check reports it before anyone installs anything, with the probe result that proved it.',
      fix: 'Install the missing program, declare the gate\u2019s command in gates.commands, or drop the gate from the manifest.',
      example: 'A lint gate naming eslint with no eslint on PATH: UNRUNNABLE names the probe.',
    },
  },
  'gate-cwd-missing': {
    weight: 'blocking',
    slot: 'gates',
    explain: {
      what: 'gates.cwd names a directory that is not a directory in this repository: the gate would run somewhere that does not exist.',
      why: 'ADR-017: a declared gate must be runnable, and a gate whose working directory is missing fails closed on every commit — after the commit was written, which is the wrong order. Reported here so the reader finds out before committing.',
      fix: 'Point gates.cwd at a directory in this repository, or remove it to run the gate at the root.',
      example: 'gates.cwd.test set to "frontend" after the directory was renamed to "web".',
    },
  },
  'gate-cwd-outside': {
    weight: 'blocking',
    slot: 'gates',
    explain: {
      what: 'gates.cwd resolves outside the repository: the gate would run outside the tree it is supposed to guard.',
      why: 'ADR-017: the dispatcher fails closed on a cwd outside the repository, because a gate running elsewhere enforces nothing here while reporting green. The finding names the gate and the path, since "no such directory" and "outside the repository" are repaired by different edits.',
      fix: 'Point gates.cwd at a directory inside this repository, or remove it.',
      example: 'gates.cwd.test set to "../shared" in a monorepo member.',
    },
  },
  'unknown-gate-cwd': {
    weight: 'blocking',
    explain: {
      what: 'gates.cwd names a gate the manifest never declares: the working-directory override points at nothing.',
      why: 'ADR-017: an override for a gate that does not exist cannot run, and a gate that cannot run fails closed on every commit. Reported here so the typo surfaces before the first commit, not after.',
      fix: 'Correct the gate name in gates.cwd, or declare the gate it was meant for.',
      example: 'gates.cwd.test set while the manifest declares no test gate.',
    },
  },
  'ecosystem-record-invalid': {
    weight: 'blocking',
    explain: {
      what: 'A record under .simt/ecosystems/ did not validate, so it was quarantined and the shipped record with its id (if any) is in force.',
      why: 'A local record is configuration written by the reader, and applying the fields that happened to parse is how one typo silently changes what a repository\u2019s gates do. The whole record is dropped, and the finding names the file and the field.',
      fix: 'Fix the named field, or delete the file to keep the shipped record.',
      example: 'A record with `manifestOrder` and no `facts`: ECOSYSTEM-RECORD-INVALID names the field and why it is required.',
    },
  },
  'pack-declared-twice': {
    weight: 'blocking',
    remedy: () => `remove the duplicate entry, then: ${cmd('sync', '--yes')}`,
    explain: {
      what: 'The manifest declares the same pack twice: the second declaration is read as the first, so one of them is dead text.',
      why: 'ADR-065: a pack declaration is a pin, and two pins for one name cannot both be true. The resolver reads the first and reports the second rather than merging them and guessing.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'Two { name: "house" } entries after a bad merge of simt.json.',
    },
  },
  'pack-digest-mismatch': {
    weight: 'blocking',
    explain: {
      what: 'The pack\u2019s bytes no longer match the digest the manifest pins: someone edited the vendored copy, or vendored different bytes than the pin records.',
      why: 'ADR-065: the digest is the per-repo answer to "which bytes were these". The pack still projects — dropping it would let the remedy delete the rules it carries, which is the opposite of what the reader meant — but the gate stays red until the pin is re-recorded, and both digests are printed.',
      fix: `Restore the pinned bytes with: git checkout -- .simt/packs/<name> (or record the new digest, then: ${CLI} sync --yes).`,
      example: 'A hand edit inside .simt/packs/house/rules/: PACK-DIGEST-MISMATCH prints both digests.',
    },
  },
  'pack-missing': {
    weight: 'blocking',
    explain: {
      what: 'The manifest declares a pack with no directory: every rule the pack carries is missing from this repository\u2019s projection.',
      why: 'ADR-065: a region rendered without half its rules tells the reader something false, and the next sync would overwrite the truth on disk with the shorter region. The remedy restores the bytes git has — sync cannot help, because it would render the region without the pack and call it current.',
      fix: `Restore it with: git checkout -- .simt/packs/<name> (or remove the declaration, then: ${CLI} sync --yes).`,
      example: 'A fresh clone with .simt/packs untracked: PACK-MISSING names the directory.',
    },
  },
  'pack-name-invalid': {
    weight: 'blocking',
    remedy: () => `correct or remove the entry, then: ${cmd('sync', '--yes')}`,
    explain: {
      what: 'The manifest names a pack that cannot be a directory name: it escapes the pack directory or uses characters a path cannot hold.',
      why: 'ADR-065: a pack name is built into a path the renderer reads, so a hand-edited manifest pointing outside the repository would make the region depend on bytes the reader does not have — the one failure this tool exists to prevent.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: '{ name: "../escape" }: PACK-NAME-INVALID, and the entry is not resolved as a pack.',
    },
  },
  // Advisory where `pack-digest-mismatch` blocks. An unpinned pack still renders its rules
  // correctly and only the record of which bytes were declared is missing, so failing it would fail
  // every repository that vendored a pack and pinned it later. A pack whose bytes miss its pin
  // renders a region nobody can account for.
  'pack-unpinned': {
    weight: 'advisory',
    explain: {
      what: 'The pack has no digest: nothing records which bytes it was declared at. Its rules still render, and the gate stays green.',
      why: 'ADR-065: an absent pin is a missing record, not a mismatch — refusing to project would punish a repository for a field the tool treats as optional. Reported with the digest to record, so pinning is one copy-paste.',
      fix: `Record the printed digest as its digest, then: ${CLI} sync --yes.`,
      example: 'A freshly vendored pack before the first pin: PACK-UNPINNED prints the digest.',
    },
  },
  reformatted: {
    weight: 'blocking',
    remedy: () => `add ${MANIFEST_FILE} to .prettierignore (a generated file is not prose), then: ${cmd('sync', '--yes')}`,
    explain: {
      what: 'The manifest\u2019s content is what simt-dev would write, but the bytes differ: another formatter owns this file\u2019s shape.',
      why: 'ADR-050: a formatter that rewrites the file on every run and a tool that rewrites it back would fight forever, with init as the only repair — which re-runs adoption to change one file\u2019s formatting. Comparing content-to-content isolates the real question: does another tool own this file.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'Prettier collapsing the manifest to one line: REFORMATTED, content identical.',
    },
  },
  'stale-generated-field': {
    weight: 'blocking',
    remedy: () => SYNC,
    explain: {
      what: 'Generated manifest fields do not match what simt-dev writes: the projection SHA, the stack, or the version pin drifted without a re-run. A repository that declared `projection.follows: "source"` carries no pin, so only a leftover pin can be stale there.',
      why: 'ADR-050: sync repairs exactly this field set and nothing else, so init\u2019s re-adoption is never the repair for a stale field. check names the fields; sync rewrites them. ADR-200: a follows-source repository writes the declaration in place of the pin pair, and a pin left beside it is exactly the stale field this names.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'A hand-bumped version pin with the old projection SHA still recorded.',
    },
  },
  'lock-absent': {
    weight: 'blocking',
    remedy: () => SYNC,
    explain: {
      what: 'No lock is recorded: the projection was never locked, so there is nothing `--frozen` can compare against.',
      why: 'ADR-086: the lock is the byte-identical contract across machines, and `--frozen` without one would compare the projection against nothing and call it current. Reported only under --frozen, because a repository that never locked is not drift.',
      fix: (remedy, sentence) => `${sentence(remedy())} to write the lock.`,
      example: `\`${CLI} check --frozen\` on a repo adopted before the lock existed.`,
    },
  },
  'lock-stale': {
    weight: 'blocking',
    remedy: () => SYNC,
    explain: {
      what: 'The inputs changed and the lock was not rewritten: something the projection is computed from moved without re-locking.',
      why: 'ADR-086: a stale lock is a lock describing another tree. Failing here is what makes the lock a contract rather than a souvenir — the wording says which of the two failures it was.',
      fix: (remedy, sentence) => `${sentence(remedy())} to rewrite the lock from the current inputs.`,
      example: 'A rule edited after the last sync, then `check --frozen`.',
    },
  },
  'lock-unexplained': {
    weight: 'blocking',
    remedy: () => SYNC,
    explain: {
      what: 'The projection changed and the inputs did not: the outputs moved with no input change to explain them.',
      why: 'ADR-086: this is the failure the lock exists to catch — an output no input explains is either a tool bug or a hand edit inside the region, and both must be loud rather than absorbed.',
      fix: (remedy, sentence) => `${sentence(remedy())} if the change is intended; if it recurs with no edits, file it as a tool defect with the lock diff.`,
      example: 'Hand-edited generated text with untouched rules, then `check --frozen`.',
    },
  },
  'lock-unreadable': {
    weight: 'blocking',
    explain: {
      what: 'The lock file cannot be used: it is a directory or will not open, is not valid JSON, is not a JSON object with `inputs` and `outputs`, or records a format version this build does not read.',
      why: 'ADR-086: an unreadable lock is not an absent one — deleting the distinction would let a corrupted lock pass as "not yet locked". ADR-325: every check reports it, not only `--frozen`, because a lock that cannot be read is damage whether or not the comparison was asked for. The detail names the file and what is wrong with it, because the repair depends on what broke.',
      fix: `A document that reads but is wrong is rewritten by: ${CLI} sync --yes. A directory or a file that will not open is removed first: rm -r simt.lock.json (rm -f for a file), then ${CLI} sync --yes.`,
      example: 'A lock file truncated by a crashed write: LOCK-UNREADABLE says it is not valid JSON and names the parse error.',
    },
  },
  'manifest-invalid': {
    weight: 'blocking',
    explain: {
      what: 'The manifest itself is not usable: it does not parse, or a value in it has a shape the gate cannot run (a `gates.preCommit` written as a string, a `limits` that is not an object).',
      why: 'A manifest that parses but cannot be read still looks configured, and every consumer used to interpret the bad value differently — check reported nothing, the hooks reported zero gates. Reporting the value and its expected shape is what makes the repository fixable.',
      fix: `Fix the named key in simt.json by hand, then run: ${CLI} sync --yes. \`${CLI} init --yes\` keeps every key it does not write and will not replace the file silently.`,
      example: 'gates.preCommit: "lint" instead of ["lint"]: MANIFEST-INVALID names the key and the shape it needs.',
    },
  },
  // Advisory: the repository owns the file, and a key this build does not read is a fact about
  // the version, not a broken gate.
  'manifest-unknown-key': {
    weight: 'advisory',
    remedy: ({ key = '<key>' } = {}) => `rename it to \`x-${key}\` to keep it as an extension key, or remove it`,
    explain: {
      what: 'The manifest carries a key this build does not read.',
      why: 'The manifest is the repository\u2019s file, so a key the tool does not know says the repository and the tool are at different versions — a fact to report, not a gate to fail. It is named with its remedy in both `check` and `sync`.',
      fix: (remedy, sentence) => `${sentence(remedy())}.`,
      example: 'A key written by a newer release, read by an older one: MANIFEST-UNKNOWN-KEY names the key.',
    },
  },
  'plan-config-invalid': {
    weight: 'blocking',
    remedy: () => `fix \`plans\` in ${MANIFEST_FILE} by hand`,
    explain: {
      what: 'The plans configuration or configured tracker template in simt.json is malformed or resolves outside the repository.',
      why: 'ADR-082 / ADR-205: plan configuration fails closed so tracker commands and gates never guess a layout or read outside the repo.',
      fix: `Fix the \`plans\` section in simt.json (or restore the configured template file), then run: ${CLI} conf lint and ${CLI} check.`,
      example: 'plans.template pointing at a missing file: PLAN-CONFIG-INVALID simt.json.',
    },
  },
  'plan-dependency-cycle': {
    weight: 'blocking',
    explain: {
      what: 'Two or more slices in a plan tracker form a circular dependency chain.',
      why: 'A dependency cycle prevents any slice in the cycle from ever becoming ready and breaks topological scheduling.',
      fix: `Edit the tracker table to break the cycle, then verify with: ${CLI} plan lint.`,
      example: 'S01 depends on S02 and S02 depends on S01: PLAN-DEPENDENCY-CYCLE.',
    },
  },
  'plan-duplicate-id': {
    weight: 'blocking',
    explain: {
      what: 'Two rows share the same slice ID: either in the same plan tracker document, or across two live (non-archived) documents.',
      why: 'ADR-279: a bare slice ID is accepted only while it names exactly one row across the active documents. A duplicate makes `plan done`, `slice start`, and dependency links ambiguous — within a document, or across documents. An archived row is a frozen scope: a collision with one is resolved by qualifying <doc>:<id>, not by rewriting a closed record.',
      fix: `Rename or remove the duplicate row in the tracker file, then verify with: ${CLI} plan lint.`,
      example: 'Two rows both declaring ID S04 in one plan file, or ID S01 in two live plan files: PLAN-DUPLICATE-ID.',
    },
  },
  'plan-malformed-row': {
    weight: 'blocking',
    explain: {
      what: 'A tracker table row does not have enough cells to parse its required columns.',
      why: 'Malformed rows silently drop slices or corrupt column alignment during tracker writes.',
      fix: `Repair the pipe-delimited row in the plan document, then verify with: ${CLI} plan lint.`,
      example: 'A tracker row missing trailing cells: PLAN-MALFORMED-ROW.',
    },
  },
};
