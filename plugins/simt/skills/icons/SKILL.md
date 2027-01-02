---
name: icons
description: Adds SIMT Icons to the current repository with the library for its stack, @simt-dev/web-ui on the web or app.simt:app-icons for Compose, and as SVG files for any other stack. Use when the user asks to "add SIMT icons", "use a SIMT icon", "install the SIMT icon set", "update SIMT Icons", "replace these icons with SIMT icons" or needs an icon in a SIMT product.
---

# Add SIMT Icons

SIMT Icons is browsed at https://design.simt.app/icons. Use the library where the stack has
one. It is also the update path: run it again to move to the newest release.

## 1. Get the icons

Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/library-addon.sh" icons` to preview. It finds the
stack and changes nothing without `--yes`. `--package <dir>` names a web project or module
below the top level, `--stack web|compose` settles a repository that has both, and
`--version x.y.z` pins an older release.

- **web**: it shows the command that pins `@simt-dev/web-ui` with the repository's package
  manager. Confirm with the user, then rerun with `--yes`. If the project already declares
  it with a range or a tag such as `latest`, show the user that pinning changes it, and
  keep theirs if they prefer.
- **compose**: it prints the coordinate, and what the build already declares. Add it in the
  project's own style, in the version catalog when there is one, and check that
  `mavenCentral()` is among the repositories. A module that depends on `app-ui` has the
  icons already. A module without it, such as a watch app, declares `app-icons` at the
  same version.
- **none**: no library. Copy only the icons the code draws:

  ```sh
  sh "${CLAUDE_PLUGIN_ROOT}/scripts/icons-addon.sh" --icons "bell arrow-left"
  ```

  It previews, and `--yes` writes the SVG files and their license. Add `--selected` for the
  chosen or on drawing, and `--dest <dir>` for the project's asset folder. The files and
  their sha256 are recorded in `.simt/addons.lock`. A file it did not install, or one
  edited since, is refused; ask the user before adding `--force`.

## 2. Find the name

Read https://design.simt.app/icons/icons.json and match `name`, `label` or `aliases`. The
aliases are names from other icon sets, so `Delete` finds `trash`. Do not guess a name.

## 3. Take an icon

| Stack | Use |
| --- | --- |
| React 19 or newer | `<SimtIcon icon={arrowLeft} />`: `arrowLeft` from `@simt-dev/web-ui/icons`, `SimtIcon` from `@simt-dev/web-ui/icons/react` |
| HTML made at build or server time | `iconSvg(arrowLeft)` returns the markup |
| Plain JavaScript | `element.append(iconElement(document, arrowLeft))` |
| Compose | `Icon(SimtIcons.ArrowLeft, "Back")`, from `app.simt.ui.icons.SimtIcons`; with `app-ui`, `SimtIcon` also sets the line for the size |
| Android resource id (widget, tile, shortcut, notification, manifest) | `app.simt.ui.icons.R.drawable.simt_arrow_left` |
| SVG files | `arrow-left.svg`, and `arrow-left-selected.svg`; they draw in `currentColor` |

On the web, names are camel case, and `import "@simt-dev/web-ui/icons.css"` once (it comes
with `components.css`). It mirrors pointing icons under `dir="rtl"` and colours the status
dot.

## Rules

- **Selected** only for something chosen or on: `selected` on the web,
  `SimtIcons.Selected.Star` in Compose, `<name>-selected.svg`. Say the selection as state
  or text too.
- **Status dot** only for unread, live or online: `@simt-dev/web-ui/icons/status`, or
  `SimtIcons.Status` with `Modifier.simtStatusDot`. Say the same in text.
- **Accessible name** on the control, such as the button's label. An icon beside text is
  decoration.
- **Right to left**: an icon that points somewhere mirrors. The libraries do it; with SVG
  files, flip those whose entry in `icons.json` has `mirror`.
- **Line** 1.25, and 1.65 below 20 px. The libraries set it from the size; in an SVG set
  `stroke-width`. Icons sized by CSS on the web set `--simt-icon-stroke`.
- **Bearing**: turn `heading`, which points straight up, not `navigation`.
- **A missing icon** is added to `simt-icons` in
  [simt-ui](https://github.com/QuazarMedia/simt-ui). Tell the user. Do not borrow one from
  another set or draw one in the product.

When replacing another icon set, change only what the user asked for.
