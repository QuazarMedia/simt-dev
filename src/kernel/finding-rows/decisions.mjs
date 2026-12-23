// The finding rows for the decision statuses. A decision finding carries its own `blocking`,
// because the same code blocks in a repository's records and not in the package's own; the
// weight here is the most the code can ever be, and the registry never lets a finding exceed it.

import { CLI } from '../../name.mjs';

/** Declaring a profile, in the form the declaration already takes: `sources` rejects the shorthand keys. */
const declareProfile = (source) => (source
  ? `run: ${CLI} conf set decisions.sources <json> --yes, with "profile" set on source \`${source}\``
  : `run: ${CLI} conf set decisions.profile <id> --yes`);

export const DECISION_ROWS = {
  'decision-profile-ambiguous': {
    weight: 'blocking',
    remedy: ({ source } = {}) => declareProfile(source),
    explain: {
      what: 'A decision directory with no declared profile holds both `ADR-NNN-*.md` and `NNN-*.md` files, so none of its records are read.',
      why: 'ADR-340: an undeclared profile is chosen by filename style, and two styles leave nothing to choose by.',
      fix: (remedy) => remedy(),
      example: '`ADR-001-a.md` beside `002-b.md` in `docs/adr/`; `<id>` is `simt` or `numbered`.',
    },
  },
  'decision-source-ambiguous': {
    weight: 'blocking',
    remedy: () => `run: ${CLI} conf set decisions.dir <path> --yes`,
    explain: {
      what: 'More than one conventional decision directory holds records and none is declared, so no repository record is read.',
      why: 'ADR-340: detection picks the one directory that holds records and never chooses between two by order.',
      fix: (remedy) => remedy(),
      example: 'Records in both `docs/adr/` and `doc/adr/`.',
    },
  },
  'decision-file-unrecognized': {
    weight: 'advisory',
    remedy: ({ source } = {}) => `rename the file to the form the profile reads, or ${declareProfile(source)}`,
    explain: {
      what: 'A file named like a decision record does not match the active profile’s filename form, so it is not read.',
      why: 'ADR-340: a record the tool cannot read is a finding, never a silent zero.',
      fix: (remedy) => remedy(),
      example: '`12-x.md` under the `numbered` profile, which reads `NNN-title.md`.',
    },
  },
  'decision-config-invalid': {
    weight: 'blocking',
    explain: {
      what: 'The repository `decisions` configuration in `simt.json` is malformed or names an unknown key.',
      why: 'ADR-270: authority configuration fails closed; an invalid declaration never falls back to auto-detection.',
      fix: `Run \`${CLI} conf lint\` and repair \`decisions\` with \`${CLI} conf set\` or \`${CLI} conf unset\`.`,
      example: '`decisions: { dir: "docs/decisions", sources: [] }` mixes shorthand and registry forms.',
    },
  },
  'decision-source-escape': {
    weight: 'blocking',
    explain: {
      what: 'A configured decision directory, profile, template, or index resolves outside the repository root.',
      why: 'ADR-205 and ADR-270: configured paths require canonical realpath containment inside the repository.',
      fix: 'Point the `decisions` path to a relative path inside the repository.',
      example: '`decisions.dir: "../shared-adr"` escapes the repository root.',
    },
  },
  'decision-profile-invalid': {
    weight: 'blocking',
    explain: {
      what: 'A decision parser profile is missing, malformed, or uses an unsupported vocabulary.',
      why: 'ADR-013 and ADR-270: parser profiles are bounded JSON data with closed filename, heading, and section vocabularies.',
      fix: 'Fix the profile JSON or select a built-in profile (`simt` or `numbered`).',
      example: '`decisions.profile: "docs/profile.json"` with an unknown heading style.',
    },
  },
  'decision-template-invalid': {
    weight: 'blocking',
    explain: {
      what: 'A decision scaffold template is missing, unreadable, or contains unknown placeholders.',
      why: 'ADR-270: templates are bounded Markdown data with fixed placeholders and cannot execute code.',
      fix: 'Update the template to use only `{{frontmatter}}`, `{{id}}`, `{{title}}`, `{{status}}`, `{{date}}`, and `{{source}}`.',
      example: 'A custom template containing `{{unknown_var}}`.',
    },
  },
  'decision-id-mismatch': {
    weight: 'blocking',
    explain: {
      what: 'A decision record’s filename ID and heading ID disagree.',
      why: 'ADR-269: identity comes from canonical `<source>:ADR-NNN`, and filename/heading disagreement is a blocking ambiguity.',
      fix: 'Align the filename prefix and the `# ADR-NNN` heading.',
      example: '`ADR-002-foo.md` whose heading says `# ADR-003 — Foo`.',
    },
  },
  'decision-duplicate-key': {
    weight: 'blocking',
    explain: {
      what: 'Multiple files in one source claim the same `<source>:ADR-NNN` key.',
      why: 'ADR-269: duplicate keys are blocking findings, never resolved by first-file or last-file order.',
      fix: 'Assign a free ADR number to the newer record.',
      example: '`ADR-002-first.md` and `ADR-002-second.md` in the same source.',
    },
  },
  'decision-authority-missing-target': {
    weight: 'blocking',
    explain: {
      what: 'A `simt-supersedes` edge points to a decision key that does not exist, or a status line states that a ruling was superseded, narrowed or withdrawn and names no record. Both are blocking in every source.',
      why: 'ADR-269, ADR-307: an explicit supersession edge must resolve to an existing target, and a stated claim must name a record the reader can resolve, whatever the source.',
      fix: 'Correct the target `adr` and `source` in `simt-supersedes`, or name the record after "by" in the status line.',
      example: '`simt-supersedes: [{ adr: "ADR-999", kind: "superseded" }]` when no `ADR-999` exists; `Status: accepted · 2026-12-10 · ruling 2 superseded` with no record named.',
    },
  },
  'decision-authority-ambiguous-target': {
    weight: 'blocking',
    explain: {
      what: 'A supersession edge resolves to more than one target.',
      why: 'ADR-269: an ambiguous target cannot establish a partial order.',
      fix: 'Qualify the target with `source` and an exact `ADR-NNN` ID.',
      example: 'Two sources both define `ADR-001` and an edge omits `source`.',
    },
  },
  'decision-authority-missing-pin': {
    weight: 'blocking',
    explain: {
      what: 'A cross-source supersession edge does not pin the target’s raw-byte `sha256` digest.',
      why: 'ADR-269: cross-source overrides must pin the target digest so package upgrades cannot silently shift meaning.',
      fix: `Add \`digest: "sha256:..."\` to the \`simt-supersedes\` entry (or scaffold with \`${CLI} decide\`).`,
      example: 'A repository ADR superseding `simt:ADR-151` without a `digest` field.',
    },
  },
  'decision-authority-digest-drift': {
    weight: 'blocking',
    explain: {
      what: 'A pinned `simt-supersedes` target’s bytes changed since the edge was recorded.',
      why: 'ADR-269: stale digest pins withhold the override and report a conflict instead of guessing.',
      fix: 'Review the updated target and record a new decision or update the pin.',
      example: 'A package upgrade edits `ADR-151`, invalidating a repository `digest` pin.',
    },
  },
  'decision-authority-missing-ruling': {
    weight: 'blocking',
    explain: {
      what: 'A ruling-level `simt-supersedes` edge names a ruling number absent from the target record.',
      why: 'ADR-269: partial supersession must target a real numbered ruling.',
      fix: 'Update `ruling` in `simt-supersedes` to a ruling number present in the target.',
      example: '`simt-supersedes: [{ adr: "ADR-001", ruling: 9, kind: "narrowed" }]` when `ADR-001` has 3 rulings.',
    },
  },
  'decision-authority-cycle': {
    weight: 'advisory',
    explain: {
      what: 'Supersession edges form a cycle.',
      why: 'ADR-151 and ADR-269: authority is a strict partial order; cycles are blocking conflicts.',
      fix: 'Break the cycle in `simt-supersedes`.',
      example: '`ADR-001` supersedes `ADR-002` and `ADR-002` supersedes `ADR-001`.',
    },
  },
  'decision-authority-conflict': {
    weight: 'blocking',
    explain: {
      what: 'Two or more authority declarations conflict without an ordering edge.',
      why: 'ADR-151 and ADR-269: conflicts are results, never resolved by recency or ranking.',
      fix: 'Declare an explicit supersession edge ordering the conflicting records.',
      example: 'Simultaneous whole-record and partial supersession on the same target without ordering.',
    },
  },
  'decision-incomparable-replacements': {
    weight: 'advisory',
    explain: {
      what: 'Multiple accepted records supersede the same target or ruling without an ordering edge between them.',
      why: 'ADR-151 and ADR-269: incomparable replacements produce a conflict set rather than picking a winner.',
      fix: 'Add an explicit `simt-supersedes` edge ordering the replacements.',
      example: '`ADR-002` and `ADR-003` both supersede `ADR-001` with no edge between `ADR-002` and `ADR-003`.',
    },
  },
  'decision-read-bound-exceeded': {
    weight: 'blocking',
    explain: {
      what: 'A decision record or corpus exceeds the configured byte or record count limit.',
      why: 'ADR-270: decision reads and total corpus size are bounded.',
      fix: 'Reduce oversized decision files or adjust `decisions.maxRecordBytes` within 1 KiB–1 MiB.',
      example: 'A 2 MiB Markdown file inside `docs/decisions/`.',
    },
  },
  'decision-authority-warning': {
    weight: 'advisory',
    explain: {
      what: 'An advisory decision-authority finding (such as an unpinned legacy edge, proposal, or stale generated index).',
      why: 'ADR-269 and ADR-270: advisories surface migration or maintenance work without blocking.',
      fix: `Inspect with \`${CLI} decide lint\` or \`${CLI} doctor\`, and regenerate any stale index with \`${CLI} rules decisions --yes\`.`,
      example: 'A pre-existing same-source `simt-supersedes` edge without a `digest` pin.',
    },
  },
  'prose-partial-supersession': {
    weight: 'blocking',
    explain: {
      what: 'An ADR states a partial supersession only in prose: "ruling N superseded by ADR-MMM" with no matching simt-supersedes frontmatter entry, so tooling cannot see the move.',
      why: 'Plan 0003 R34 with ADR-049: a supersession the parser cannot see is a ruling that `rules why` reports as still standing. Stating it twice — prose for the reader, frontmatter for the tool — is what keeps history from being rewritten by a typo.',
      fix: 'Declare simt-supersedes: [{ adr: "ADR-MMM", ruling: N }] in the record\u2019s frontmatter.',
      example: 'A status line "ruling 2 narrowed by ADR-024" with empty frontmatter: the lint names the raw clause.',
    },
  },
  'decision-authority-legacy-unpinned': {
    weight: 'advisory',
    explain: {
      what: 'A structured supersession edge inside one source names its target without a digest. The edge is valid and counts; the finding is the migration note.',
      why: 'ADR-269: same-source supersession without a digest remains valid legacy input with an advisory migration finding, where a cross-source edge must pin.',
      fix: 'Pin the target digest in a future structured declaration (a new record; no ADR is rewritten automatically).',
      example: '`ADR-004` supersedes `ADR-002` in the same source with `simt-supersedes: [{ adr: "ADR-002" }]` and no `digest`.',
    },
  },
  'decision-authority-package-over-repository': {
    weight: 'blocking',
    remedy: () => 'Withdraw the edge; only a repository decision may supersede a package decision, never the reverse.',
    explain: {
      what: 'A package decision claims to supersede a repository decision, so the edge is invalid and the repository decision stands.',
      why: 'ADR-269 ruling 2: package authority is an immutable baseline that a repository decision may change and never the reverse, so an upgrade cannot silently reverse a ruling the repository made.',
      fix: (remedy) => remedy(),
      example: 'A package record whose `simt-supersedes` names a repository record with `source: repo`.',
    },
  },
  'decision-authority-prose-only': {
    weight: 'blocking',
    explain: {
      what: 'A record states a supersession in prose that no structured `simt-supersedes` entry declares, or names a record in prose where the source\u2019s historical cutoff says prose no longer establishes authority. The prose is not read as authority.',
      why: 'ADR-269 ruling 3: supersession is typed and explicit, so a claim made only in prose changes nothing, and `rules why` would report the withdrawn ruling as still standing.',
      fix: 'Declare the supersession in `simt-supersedes`, naming the ruling number where it is partial; the detail names the records.',
      example: 'A status line saying `superseded by ADR-009` in a repository record whose frontmatter declares nothing.',
    },
  },
  'decision-inactive-edge': {
    weight: 'advisory',
    explain: {
      what: 'A record that is not accepted carries a supersession edge. Only an accepted record asserts one, so the edge is ignored.',
      why: 'ADR-269 ruling 2: draft and proposed records remain visible but do not alter the effective set. This is advisory, because an edge waiting on its record is not a defect.',
      fix: `Nothing needs repair. Run: ${CLI} decide lint to see the edge, and accept the record when the supersession is meant to take effect.`,
      example: 'A superseded record that still lists the edge it once asserted.',
    },
  },
  'decision-proposal-edge': {
    weight: 'advisory',
    explain: {
      what: 'A proposed record names a supersession. The edge is held until the record is accepted and selects no authority meanwhile.',
      why: 'ADR-269 ruling 2: proposed records remain visible but do not alter the effective set. This is advisory, so a proposal is reviewable without moving policy.',
      fix: `Nothing needs repair. Run: ${CLI} decide lint to see the edge, and accept the record when the supersession is meant to take effect.`,
      example: '`ADR-012` with `Status: proposed` and `simt-supersedes: [{ adr: "ADR-003" }]`.',
    },
  },
  'decision-target-drift': {
    weight: 'blocking',
    explain: {
      what: 'A decision record declares a `digest` in its frontmatter and its raw bytes hash to a different value: the record changed after the digest was written.',
      why: 'ADR-269 ruling 4: digests are raw-byte SHA-256, so an edit to a record other records pin is visible instead of silent.',
      fix: `Run: ${CLI} decide lint. Restore the record to the bytes the digest names, or update \`digest\` in its frontmatter once the change has been reviewed.`,
      example: '`ADR-007` declares a digest and was edited after the pin was written.',
    },
  },
};
