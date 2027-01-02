---
name: adopt
description: Adopts the current repository into simt-dev at the latest release, pinned to that exact version, and offers SIMT Design, SIMT Icons and the SIMT fonts as opt-in add-ons. Use when the user asks to "adopt this repo into simt", "set up simt-dev", "install simt", "run simt init", or to move an adopted repository to the latest simt-dev.
---

# Adopt a repository into simt-dev

Every script below previews and writes nothing without `--yes`, and finds the
repository's top level on its own. Each failure prints an `ERROR` line and a
`REMEDY` line: relay both to the user and stop at that step. Do not work around a
refusal.

## 1. Survey

1. Run `git status --short`. Note any dirty files: they are the user's work. Report
   them at the end, and never stage, revert or edit them.
2. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/simt-install.sh"`. It prints the channel and
   the reason for it, the latest version, the installed and adopted versions, and the
   plan:
   - **npm, pnpm, yarn or bun**: the repository has a `package.json`, so simt-dev
     becomes an exact-pinned devDependency through that package manager.
   - **binary**: no `package.json`, so the checksum-verified release binary goes to
     `.simt/bin/simt` (about 130 MB, gitignored, per machine). A `note` line means the
     newest npm release publishes no binary and an older one was chosen.
   - `CURRENT` means the pinned version is already installed. Adoption still runs.
3. Preview the add-ons to learn their versions:
   `sh "${CLAUDE_PLUGIN_ROOT}/scripts/design-addon.sh"`,
   `sh "${CLAUDE_PLUGIN_ROOT}/scripts/library-addon.sh" icons` and
   `sh "${CLAUDE_PLUGIN_ROOT}/scripts/font-addon.sh"`. Where the library preview says
   `none`, SIMT Icons comes as SVG files; if it refuses because the repository has both
   stacks, ask which one and pass `--stack`.

## 2. Confirm once

Ask with `AskUserQuestion`, in one call with two questions:

1. **Adoption**: "Adopt and install git gates (Recommended)", which runs `simt init`
   and `simt hooks install`, or "Adopt only". Put the version, the channel and its
   reason in the question. On the binary channel, also give the file name, source and
   size from the plan.
2. **Add-ons** (`multiSelect: true`): "SIMT Design <version>" (an agent skill, token
   CSS for a web project, and the SIMT library for the stack), "SIMT Icons <version>" (the
   icon library for the stack, or SVG files, which have no version in the preview) and
   "SIMT fonts <version>" (WOFF2 or WOFF webfonts of Simt Display and Simt Text, or of Simt
   Font before 0.9.0, and an `@font-face` stylesheet). None is preselected.

When the user skips the first question, stop. Nothing has been written.

## 3. Install and adopt

1. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/simt-install.sh" --yes`, with the same
   `--channel` or `--version` flags if the user asked for them.
2. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/simt-run.sh" init --harness claude` and read
   its plan. If it reports a conflict with hand-written rules, show the conflict and
   ask before adding `--accept-conflicts`. Never add it on your own.
3. Run the same command with `--yes`. In a repository that is already adopted this
   refreshes the generated files and keeps every manifest key that `init` does not
   write.
4. If the user chose git gates, run
   `sh "${CLAUDE_PLUGIN_ROOT}/scripts/simt-run.sh" hooks install --yes`.

`init` prints a `dropped gate` line, with a remedy, for each gate that the repository
cannot run yet, such as a missing `lint` script. Report those lines. Do not add the
scripts or install the tools they name unless the user asks.

## 4. Add-ons

For each add-on the user chose, read and follow the plugin's own skill for it, with
the confirmation step already done:

- SIMT Design: `${CLAUDE_PLUGIN_ROOT}/skills/design/SKILL.md`
- SIMT Icons: `${CLAUDE_PLUGIN_ROOT}/skills/icons/SKILL.md`
- SIMT fonts: `${CLAUDE_PLUGIN_ROOT}/skills/font/SKILL.md`

## 5. Verify and report

1. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/simt-run.sh" check`. Each generated file should
   read `CURRENT`. If any line reads `DRIFT`, run its remedy (usually `sync --yes` through
   `simt-run.sh`) and check again. `check` also reports findings about the repository
   itself, such as `UNFLOORED` for a `package.json` with no Node `engines` floor. Report
   each one with its remedy, and apply it only if the user asks.
2. If an add-on was installed, run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/addons-verify.sh"`.
3. Run `git status --short`, then report:
   - the pinned version and channel
   - the files that were created or changed
   - the gates that were installed, and the gates `init` dropped, with their remedies
   - each add-on and its version
   - the dirty files from step 1 that were left alone

Do not commit. The repository's `AGENTS.md` now carries a `slice-commit` rule for the
procedure, so offer to commit by it. Never push.
