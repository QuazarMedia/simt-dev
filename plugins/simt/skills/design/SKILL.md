---
name: design
description: Installs the latest published SIMT Design specification into the current repository as a pinned agent skill, plus its CSS token variables for a web project. Use when the user asks to "add SIMT Design", "install the SIMT design spec", "update SIMT Design" or "add the SIMT design tokens".
---

# Add SIMT Design

SIMT Design is published at https://design.simt.app. This add-on pins the version the
site serves as current. It installs:

- the **agent skill** as `.claude/skills/simt-design/SKILL.md`. It is a short brief on
  the failures generated interfaces produce most often, and it links each rule to the
  full specification.
- **`simt-design-tokens.css`**, for a web project only. It holds the token custom
  properties under `:root`, with one theme profile per `data-cosmos-theme` value:
  `deepSpace` (the default), `daylight`, `astronomy` and `watchAmbient`.

Each file is recorded with its version and sha256 in `.simt/addons.lock`.

## Steps

1. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/design-addon.sh"` to preview the version, the
   installed version and the plan.
2. Decide whether this is a web project, meaning it serves HTML and CSS. Signs include
   an `index.html`, a web framework among the `package.json` dependencies (vite, next,
   astro, svelte, nuxt, react-dom, vue or angular), or a `public/` or `static/`
   directory. If it is, find the directory where the repository keeps its global
   stylesheets (for example `src/styles`) and pass it as `--tokens <dir>`. Look before
   choosing; do not invent a directory. For an Android, iOS, CLI or library
   repository, install the skill alone: it links to `tokens.json` for native mapping.
3. Unless the adopt flow already confirmed it, confirm the version and both paths with
   the user.
4. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/design-addon.sh" --yes`, adding
   `--tokens <dir>` for a web project.
5. If `simt.json` exists, run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/simt-run.sh" sync --yes`
   so that `AGENTS.md` lists the new skill, then run the same script with `check`.
6. For a web project, tell the user how to load the tokens: import the stylesheet once
   from the global CSS, or link it from the HTML head. Set `data-cosmos-theme` on the
   root element to switch profiles. Do not edit application code unless the user asks.

## Refusals

- A file at either path that this add-on did not install, or one edited since it did,
  is refused, and the preview already says so. Ask the user before rerunning with
  `--force`, which replaces the file.
- `--version x.y.z` pins an older release. The site keeps every version under
  `/v/<version>/`.
