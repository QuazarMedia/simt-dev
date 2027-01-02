---
name: design
description: Installs the latest published SIMT Design specification into the current repository as a pinned agent skill, with its CSS token variables and the SIMT library for the stack, and guides new interface by that specification. Use when the user asks to "add SIMT Design", "install the SIMT design spec", "update SIMT Design" or "add the SIMT design tokens", or to design, build or redesign a screen, page or component of a SIMT product or with SIMT Design. Not for design work in a project that does not use SIMT.
---

# SIMT Design

SIMT Design is published at https://design.simt.app. This add-on pins the version the
site serves as current. It installs:

- the **agent skill** as `.claude/skills/simt-design/SKILL.md`. It is a short brief on
  the failures generated interfaces produce most often, and it links each rule to the
  full specification.
- **`simt-design-tokens.css`**, for a web project only. It holds the token custom
  properties under `:root`, with one theme profile per `data-cosmos-theme` value:
  `deepSpace` (the default), `daylight`, `astronomy` and `watchAmbient`.
- the **library** for the stack: `@simt-dev/web-ui` on the web, `app.simt:app-ui` for
  Compose. Other stacks have none, and follow SIMT Design from the specification alone.

Each file is recorded with its version and sha256 in `.simt/addons.lock`. The library is
recorded by the repository's own lockfile or build.

## Install

1. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/design-addon.sh"` to preview the version, the
   installed version and the plan.
2. Decide whether this is a web project, meaning it serves HTML and CSS. Signs include
   an `index.html`, a web framework among the `package.json` dependencies (vite, next,
   astro, svelte, nuxt, react-dom, vue or angular), or a `public/` or `static/`
   directory. If it is, find the directory where the repository keeps its global
   stylesheets (for example `src/styles`) and pass it as `--tokens <dir>`. Look before
   choosing; do not invent a directory. For an Android, iOS, CLI or library
   repository, install the skill alone: it links to `tokens.json` for native mapping.
3. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/library-addon.sh" design` to preview the
   library. It takes `--package`, `--stack` and `--version` (the library's own) as
   `${CLAUDE_PLUGIN_ROOT}/skills/icons/SKILL.md` describes. If a web project already
   declares the library with a range or a tag such as `latest`, show the user that pinning
   changes it, and keep theirs if they prefer.
4. Unless the adopt flow already confirmed it, confirm the versions, both paths and the
   library change with the user, once.
5. Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/design-addon.sh" --yes`, adding
   `--tokens <dir>` for a web project. Then apply the library: on the web, rerun its
   preview command with `--yes`; for Compose, declare the printed coordinate in the
   project's own style, as the icons skill describes.
6. If `simt.json` exists, run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/simt-run.sh" sync --yes`
   so that `AGENTS.md` lists the new skill, then run the same script with `check`.
7. For a web project, tell the user how to load the tokens: import the stylesheet once
   from the global CSS, or link it from the HTML head. Set `data-cosmos-theme` on the
   root element to switch profiles. Do not edit application code unless the user asks.

## Build or redesign with SIMT Design

Do what the request asks, and no more. The repository's own rules and existing screens come
first.

1. Read `.claude/skills/simt-design/SKILL.md`. If it is missing, offer to install it as
   above. Its version is the one to follow, at `https://design.simt.app/v/<version>/`.
2. Choose the platform part: `web-page` (public site), `web-app`, `mobile-app` (Android) or
   `watch-app`.
3. Look each component up in `components.json` (its parts are `webPage`, `webApp`,
   `android` and `watch`): it gives the rules, roles, states and the native counterpart.
   Read those rules in `<part>/rules.json`. Fetch only what you need.
4. Use the library's component before writing one: the `simt-` classes with
   `initComponents` on the web, `app.simt.ui` in Compose. Their READMEs in
   [simt-ui](https://github.com/QuazarMedia/simt-ui) list them. If the stack has a library
   and the repository lacks it, offer to add it as above. Where the library has no such
   component, build from the component's rules, roles and states.
5. Use the tokens, not raw values. Take icons with
   `${CLAUDE_PLUGIN_ROOT}/skills/icons/SKILL.md` and fonts with
   `${CLAUDE_PLUGIN_ROOT}/skills/font/SKILL.md`, not other sets or typefaces. On the web,
   a page that loads the SIMT Design tokens does not import
   `@simt-dev/web-ui/tokens.css`, which only holds defaults.
6. Design every state (first load, empty, denied, offline, error, unavailable, success),
   both themes, reduced motion, small and wide widths, and right to left.
7. Check the result in the running interface against the skill's list of failures. Report
   the rule IDs you applied, and what you did not check.

## Refusals

- A file at either path that this add-on did not install, or one edited since it did,
  is refused, and the preview already says so. Ask the user before rerunning with
  `--force`, which replaces the file.
- `--version x.y.z` pins an older release. The site keeps every version under
  `/v/<version>/`.
