// The finding rows for the statuses `check` reports about the regions, the rule sources and the
// toolchain pins it projects. Every one of them is captured by the `rules` slot of the
// `status --line` record.

import { CLI } from '../../name.mjs';

export const PROJECTION_ROWS = {
  absent: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The file the gate reads does not exist: no AGENTS.md at the repository root, so there is no region to compare.',
      why: 'ADR-025: the region is the baseline in a file the repository owns. Absence is the pre-adoption state — there is nothing to verify against yet, which is why the gate reports it instead of passing a repository it never inspected.',
      fix: `Run: ${CLI} sync --yes to adopt the repository and write the region.`,
      example: `A fresh clone before \`${CLI} init\`: \`check\` reports ABSENT AGENTS.md.`,
    },
  },
  'beyond-read-limit': {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The generated region ends past a reader\u2019s documented read limit, so that reader stops mid-region and never sees the rules below the cut.',
      why: 'ADR-020: rules are projected per surface, and each surface declares what its reader actually loads. A region longer than the limit is a rule the reader was promised and cannot see.',
      fix: `Set projection.place to "top" in simt.json and run: ${CLI} sync --yes, or raise the reader\u2019s project_doc_max_bytes.`,
      example: 'A 40 KB region with a Cursor-side 20 KB read: BEYOND-READ-LIMIT names the reader, the limit and the overrun in bytes.',
    },
  },
  // Advisory by ruling (ADR-072). The remedy is a decision about which rules to narrow, nothing
  // was cut, and a gate that failed here would fail a repository for a ceiling it set itself,
  // with lowering the number it wrote down as the only fix.
  budget: {
    weight: 'advisory',
    slot: 'rules',
    explain: {
      what: 'The always-on projection carries more bytes than this repository agreed to carry in budget.bytes — and nothing was cut.',
      why: 'ADR-072: the budget is a number the repository declares, and the gate reports the overrun without enforcing it by deletion. Nothing is cut in full mode, so a reader told only "over budget" must not go looking for a removed rule.',
      fix: 'Raise budget.bytes if the projection is meant to be this size, switch mode to kernel to defer convention and style rules, or narrow the rules that carry it.',
      example: 'budget.bytes 12000 with a 18400-byte projection: BUDGET names the bytes and the ceiling.',
    },
  },
  // Advisory for the same reason, as the second half of the ruling (ADR-083): the cut is the
  // tool honouring a budget the repository declared.
  'budget-cut': {
    weight: 'advisory',
    slot: 'rules',
    explain: {
      what: 'The projection was cut to fit budget.bytes: kernel mode packed least-valuable-first and named every cut rule under "Deferred rules".',
      why: 'ADR-083: the cut is the tool doing what the repository was told — a repository that declared a budget asked for exactly this. Failing the gate for it would fail the tool for obeying.',
      fix: `No fix needed: this is reported, not failed. Read the Deferred rules section (${CLI} rules show <id> restores any cut rule), or raise budget.bytes.`,
      example: 'A kernel-mode repo 3 KB over budget: BUDGET-CUT lists the deferred rule ids.',
    },
  },
  // The region matches. A pass is neither a blocker nor a warning, so the exit code and the
  // warning count both leave it out.
  current: {
    weight: 'pass',
    slot: 'rules',
    explain: {
      what: 'Not a defect: the file on disk is byte-for-byte what the tool would write. This is the gate\u2019s passing state for that file.',
      why: 'ADR-036: a check that finds no drift exits 0, and the per-file CURRENT lines are the receipt — the answer to "which files did the gate actually look at".',
      fix: 'No fix needed. If every file is current, the gate is green.',
      example: `AGENTS.md after \`${CLI} sync --yes\`: CURRENT, with no remedy line.`,
    },
  },
  drift: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The file on disk differs from what the tool would write: someone edited the generated region, or the rules changed underneath it.',
      why: 'ADR-036: a bare sync is a check that prints the plan, and a check that finds drift exits non-zero. The region is generated text; hand edits to it are overwritten by the next sync, so the gate fails rather than silently blessing them.',
      fix: `Run: ${CLI} sync --yes to regenerate, or move the hand edit outside the region markers.`,
      example: 'A hand-added paragraph inside the simt region of AGENTS.md.',
    },
  },
  inconsistent: {
    weight: 'advisory',
    slot: 'rules',
    explain: {
      what: 'The project\u2019s tsconfig spells `moduleResolution` in a form the TypeScript parser accepts but the documentation does not, so it compiles and quietly disagrees with every repository that spells it the documented way.',
      why: 'The parser is case-insensitive, which is the whole reason a workspace drifts on this key: both spellings work, so nothing ever said the other one did not. Consistency with the documentation is the only spelling checkable in one repository at a time \u2014 consistency with the other repositories would need a workspace, and `check` runs in a repository on its own.',
      fix: 'Use the documented spelling the finding names; it compiles identically.',
      example: '"moduleResolution": "Bundler" where the documentation writes "bundler".',
    },
  },
  // `inert` and `inconsistent` are advisory because the base file is repo-owned. The gate reports
  // the state of the repository's own compiler policy without failing a decision the repository
  // satisfies by choosing, not by running a command.
  inert: {
    weight: 'advisory',
    slot: 'rules',
    explain: {
      what: 'The TypeScript base config is present but inert: nothing in the repository reads it, so it constrains no file.',
      why: 'ADR-026: a config nobody reads is decoration that misdescribes the artefact — the same defect as a rule no surface projects. Reported so the dead file is either wired up or deleted.',
      fix: 'Point the project tsconfig at the base, or delete the base file.',
      example: 'A tsconfig.base.json no project tsconfig extends.',
    },
  },
  malformed: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The generated region\u2019s markers do not parse: the begin/end lines are damaged, duplicated, or in the wrong order.',
      why: 'The markers are the machine-readable boundary between owned prose and generated text. A region the parser cannot bound cannot be diffed, so the gate reports the damage (with the line) instead of guessing which half is yours.',
      fix: `Restore the marker lines, or delete the whole region and run: ${CLI} sync --yes to rewrite it cleanly.`,
      example: 'Two BEGIN lines after a bad merge: MALFORMED names the line.',
    },
  },
  misplaced: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The region is intact but not at the top of the file, so it overrides the settings below it — and in this format the last matching definition wins, so the repository\u2019s own settings silently stop applying.',
      why: 'ADR-025: the baseline belongs where it cannot change meaning by position. The bytes are right and the meaning is wrong, which is the hardest kind of drift to notice, so it gets its own finding rather than a note.',
      fix: 'Move the region markers above your own settings, or delete the region and set what you need.',
      example: 'A project header prepended above the generated region in AGENTS.md.',
    },
  },
  // Advisory because the two `.github` files are written once by `init` at adoption and are
  // the repository's to decline.
  optional: {
    weight: 'advisory',
    slot: 'rules',
    explain: {
      what: 'The repo runs GitHub Actions but lacks one of the two .github files `init` writes at adoption (\u201csimt-dev-check.yml\u201d, \u201cdependabot.yml\u201d): the file is offered, not present.',
      why: 'ADR-023: the file is written once at adoption and is the repository\u2019s file after that \u2014 a repo without it declined the offer. A decision is not a defect, so both commands report the absence with its remedy and leave the verdict green.',
      fix: `Run: ${CLI} init --yes to accept the offer, or leave it: the gate reports and passes.`,
      example: 'An Actions repo with no simt-dev-check.yml: OPTIONAL names the file and the remedy.',
    },
  },
  // Advisory because nothing can satisfy it. A generated rule file whose surface now folds the
  // rule into `AGENTS.md` is not written again by `sync`, and ADR-021 ruling 6 forbids deleting
  // it, so blocking would put every commit behind a file only a human may remove.
  orphaned: {
    weight: 'advisory',
    slot: 'rules',
    explain: {
      what: 'A managed rule file this run would not write: narrowing a surface\u2019s output left a file the tool once generated and now ignores.',
      why: 'ADR-021 ruling 6: sync does not delete a file it once wrote, and the gate must not fail on one either — a finding sync cannot repair and would never write again is a note with a remedy, not a problem (ADR-051 draws the same line for pointers).',
      fix: 'Delete it by hand if it is truly stale, or leave it: the gate reports and passes.',
      example: 'A .mcc rule dropped from the surface set, still on disk.',
    },
  },
  'pointer-blocked': {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The pointer file cannot be written where it belongs: something the tool does not own blocks the path.',
      why: 'ADR-051: the pointer is the reader\u2019s only route to the rules, so a blocked pointer is not a convenience failing — it is the rules going unread. The gate fails rather than leaving a reader with a pointer at a file that is not the rules.',
      fix: `Remove or relocate the blocking file, then: ${CLI} sync --yes.`,
      example: 'A hand-written CLAUDE.md where the pointer belongs: POINTER-BLOCKED.',
    },
  },
  // Blocking on purpose (ADR-051). A `CLAUDE.md` that points at `README.md` leaves a reader reading
  // nothing, and `check` is the gate CI runs. `sync` reports the same finding as a note and
  // carries on, because its remedy is the command being run (ADR-025 ruling 6); one set serving
  // both commands is how the rule written to keep `sync` quiet quietly quieted `check`.
  'pointer-unread': {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The pointer aims at a file the reader will not read: it names a path no adopted surface documents.',
      why: 'ADR-051: a pointer the reader never follows is a rule nobody is held to. Sync refuses to write it (a gate whose remedy is the command being run is worse than a noisy gate); check is where it blocks.',
      fix: 'Point the surface at a path the reader loads, or drop the surface.',
      example: 'A surface aimed at docs/notes.md: POINTER-UNREAD names the path.',
    },
  },
  unmanaged: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The file exists but carries no generated region: the repository was never adopted, or the region was deleted by hand.',
      why: 'ADR-025: with no region there is no baseline to verify against. Unmanaged is the normal mid-migration state, and the gate says so with the command that moves it forward rather than failing mysteriously.',
      fix: `Run: ${CLI} sync --yes to write the region (or ${CLI} init for a first adoption).`,
      example: 'AGENTS.md present, hand-written, no simt region: UNMANAGED.',
    },
  },
  unreadable: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The gate could not read a file it must verify: permissions, a broken symlink, or an I/O error — anything but a clean absence.',
      why: 'A check that is wrong about existence is worse than one that crashes: only ENOENT is absence, and every other failure is reported with its own code rather than folded into "missing". The gate refuses rather than passing a repository it never inspected.',
      fix: 'Read the detail (it carries the OS error): fix permissions, remove the broken link, then re-run.',
      example: 'AGENTS.md unreadable (EACCES): UNREADABLE with the errno, not ABSENT.',
    },
  },
  unresolvable: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The checked-in gate workflow cannot resolve simt-dev from anything the repository declares: no pinned devDependency, no release binary kept in the repository, and, with no package.json, no install step for it in the workflow.',
      why: 'Review 0003 Q31: a green tick from a check that never ran is the one outcome worse than a red one. The workflow installs whatever the repo pins, so a repo that pins nothing gates nothing — reported here instead of failing open in CI. A simt installed on the machine running check is not counted: the workflow runs on a machine that does not have it.',
      fix: 'Run the install the finding names (the repo manager\u2019s add-dev command) so CI restores the pinned dependency.',
      example: 'A pnpm repo whose workflow says npm ci with no simt-dev dependency: UNRESOLVABLE names pnpm add -D.',
    },
  },
  mismatched: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The repository commits more than one lockfile, or its `packageManager` field names a manager other than the one whose lockfile is committed. Either way the package manager is not a single answer.',
      why: 'ADR-029 ruling 4: two lockfiles are the absence of a package manager, reported as such and never resolved by picking one, because that is a guess about which committed file is the mistake.',
      fix: 'Delete the lockfile for the manager this repository does not use and commit the other, or set the field to the manager whose lockfile is committed: `npm pkg set packageManager=<manager>@$(npm --version)`.',
      example: 'A repository with both package-lock.json and pnpm-lock.yaml: MISMATCHED names the two lockfiles.',
    },
  },
  undeclared: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The repository commits a lockfile and declares no `packageManager`, so the manager is whoever installed it last and corepack is free to pick another.',
      why: 'ADR-029 rulings 2 and 3: a committed lockfile is the evidence that a manager was chosen, and only the machine that has the version can name it, so the remedy is a command the reader runs and the tool ships no version of its own.',
      fix: 'Run `npm pkg set packageManager=<manager>@$(npm --version)` in the repository; it fills in the version this machine has.',
      example: 'A repository with package-lock.json and no `packageManager` field: UNDECLARED names the lockfile.',
    },
  },
  unfloored: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The repository commits a lockfile and declares no `engines.node`, so the node floor is a comment and the version is whatever CI happens to run.',
      why: 'ADR-029 ruling 5: a version floor nobody enforces is a comment, so its absence is promoted from a rule to a gate. The tool writes no floor because a floor has as many right answers as a team has reasons.',
      fix: 'Add `"engines": {"node": ">=<version>"}` to package.json: floor to the version `.nvmrc` already pins where there is one, otherwise to the version `node --version` prints here.',
      example: 'A repository with a lockfile and a `packageManager` but no `engines`: UNFLOORED names package.json.',
    },
  },
  contradiction: {
    weight: 'blocking',
    slot: 'rules',
    explain: {
      what: 'The `.nvmrc` pins a node version that the declared `engines.node` range does not allow, so the version a developer gets locally is one the project says it does not support.',
      why: 'ADR-029 ruling 6: the floor is a promise about what is supported and the pin is the instance of it. The remedy names both values and does not choose between them, because which one is wrong is a decision about intent.',
      fix: 'Change `.nvmrc` to a version that satisfies `engines.node`, or raise `engines.node` to cover the version `.nvmrc` pins.',
      example: '`.nvmrc` says 18.0.0 and `engines.node` is ">=20": CONTRADICTION names both values.',
    },
  },
};
