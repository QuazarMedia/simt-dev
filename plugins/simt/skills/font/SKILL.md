---
name: font
description: Installs the latest Simt Font release into the current repository, with its WOFF webfonts, license and an @font-face stylesheet, each verified against the release's published sha256. Use when the user asks to "add the Simt font", "install Simt Font", "update the Simt font" or "add the SIMT typeface".
---

# Add Simt Font

Simt Font is a Latin and Arabic typeface, licensed under the SIL Open Font License 1.1. This add-on pins the newest `simt-font-vX.Y.Z` release of
https://github.com/QuazarMedia/simt-ui and installs these files into one directory:

- `SimtFont-Regular.woff`, `SimtFont-SemiBold.woff` and `SimtFont-Bold.woff`. A release
  before 0.8.1 has no SemiBold and is installed without it. The TTFs are added with `--ttf`,
  only if the user asks for them.
- `OFL.txt`, which must ship with the fonts.
- `simt-font.css`, which declares `font-family: "Simt Font"` at weights 400, 600 and 700
  and assigns the family to no element.

Each font is checked against `checksums.sha256` at the release's tag before anything
is written. Each file is recorded in `.simt/addons.lock`.

## Steps

1. Choose the directory. The fonts must be reachable by URL, so use the directory the
   web build serves as its root (`public/` or `static/`) and put them in a
   `fonts/simt-font` directory inside it. Look at the repository before choosing. With
   no `--dest`, the script picks the first of `public`, `static` or `assets` that
   exists, and falls back to `assets/fonts/simt-font`.
2. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/font-addon.sh" --dest <dir>` to preview the
   version and the plan.
3. Unless the adopt flow already confirmed it, confirm the version and directory with
   the user.
4. Run the same command with `--yes`.
5. Tell the user how to use it: load `simt-font.css` once, then set
   `font-family: "Simt Font"` where they want the face. Do not apply it to elements
   unless asked.

If `.claude/skills/simt-design/SKILL.md` exists, tell the user that its typography
rule (C07) names other families for interface text. Simt Font is then a brand or
display face, and that rule governs body and control text.

## Refusals

- A file at any target path that this add-on did not install, or one edited since it
  did, is refused, and the preview already says so. Ask the user before rerunning
  with `--force`.
- A font whose sha256 does not match the release is never installed. Report the
  `ERROR` line as written.
