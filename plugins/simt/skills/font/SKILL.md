---
name: font
description: Installs the latest release of the SIMT fonts, Simt Display for headings and Simt Text for body text, into the current repository, with WOFF2 or WOFF webfonts, license and an @font-face stylesheet, each font verified against the release's published sha256. Use when the user asks to "add the Simt font", "install Simt Font", "update the Simt font", "add the SIMT typeface" or "add Simt Display and Simt Text".
---

# Add the SIMT fonts

Latin and Arabic typefaces, licensed under the SIL Open Font License 1.1. This add-on pins
the newest `simt-font-vX.Y.Z` release of https://github.com/QuazarMedia/simt-ui. What it
installs depends on what that release publishes:

| Family | Use it for | Weights |
| --- | --- | --- |
| Simt Display | headings of 24 px and more | 400, 600, 700 |
| Simt Text | body and interface text, everything below 24 px | 400, 500, 600, 700 |
| Simt Font | a release from before the pair (0.9.0), for all text | 400, 600, 700 |

A release with the pair installs Simt Display and Simt Text, not Simt Font, into one
directory: their webfonts (`SimtText-Medium.woff2` and so on), `OFL.txt`, which must ship
with the fonts, and `simt-fonts.css`, which declares both families and assigns neither.

The webfonts are WOFF2 where the release publishes it for every face installed, and WOFF
otherwise (`SimtText-Medium.woff`). One install holds one format.

An older release installs `SimtFont-*` webfonts, `OFL.txt` and `simt-font.css`, which declares
`font-family: "Simt Font"`. A weight a release does not publish is left out (before 0.8.1
there is no SemiBold). The TTFs are added with `--ttf`, only if the user asks for them.

Each font is checked against `checksums.sha256` at the release's tag before anything
is written. Each file is recorded in `.simt/addons.lock`.

## Steps

1. Choose the directory. The fonts must be reachable by URL, so use the directory the
   web build serves as its root (`public/` or `static/`) and put them in a `fonts/simt`
   directory inside it (`fonts/simt-font` for a release without the pair). Look at the
   repository before choosing. With no `--dest`, the script picks the first of `public`,
   `static` or `assets` that exists, and falls back to `assets`.
2. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/font-addon.sh"` to preview the version and the
   plan; add `--dest <dir>` for a directory of your own.
3. Unless the adopt flow already confirmed it, confirm the version and directory with
   the user.
4. Run the same command with `--yes`.
5. Tell the user how to use it: load the stylesheet once, then set the family where they
   want the face. Do not apply it to elements unless asked. For the pair:

   ```css
   body { font-family: "Simt Text", system-ui, sans-serif; }
   h1, h2 { font-family: "Simt Display", system-ui, sans-serif; } /* headings of 24 px and more */
   ```

When the fonts are served with a long or immutable cache, their URL has to change with their
content, because a release keeps the file names. Either let the bundler hash them, with a
`--dest` outside the directory that is served as is and the stylesheet imported by the
build, or put them in a versioned directory.

If `.claude/skills/simt-design/SKILL.md` exists, read its typography rule (C07). Since SIMT
Design 2.5.0 it names Simt Display and Simt Text. An earlier edition names other families
for interface text: the pair, or Simt Font, is then a brand face, and that rule governs
body and control text. If only Simt Font is installed and the edition is 2.5.0 or later,
the rule asks for the pair, so Simt Font is a brand face there as well.

## Updating

An update deletes nothing. The earlier files it does not overwrite stay where they are and
stay in `.simt/addons.lock`; the preview and the result name these on `KEEP` lines:

- the files of Simt Font, on an update to the pair. They can be removed once nothing uses
  `font-family: "Simt Font"` any more.
- the webfonts in the other format, such as the `.woff` files on an update to a WOFF2
  release. The new stylesheet no longer names them; they can be removed once nothing else,
  such as a preload link, does.

Tell the user, and do not remove them unasked. The next install drops the lock lines of
removed files.

## Refusals

- A file at any target path that this add-on did not install, or one edited since it
  did, is refused, and the preview already says so. Ask the user before rerunning
  with `--force`.
- A font whose sha256 does not match the release is never installed. Report the
  `ERROR` line as written.
