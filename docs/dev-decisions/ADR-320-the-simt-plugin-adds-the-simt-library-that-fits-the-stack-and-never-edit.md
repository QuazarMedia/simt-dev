---
simt-affects: ["plugins/simt", "test/claude-plugin.test.mjs"]
simt-supersedes: []
---
# ADR-320 — The simt plugin adds the SIMT library that fits the stack, and never edits a Gradle file

Status: accepted · 2027-01-02

## Context

dev:ADR-300 gave the plugin two add-ons, SIMT Design and the SIMT fonts. Both are files, fetched
and recorded. SIMT Icons and the SIMT Design components also ship as libraries: `@simt-dev/web-ui`
on npm for the web, and `app.simt:app-icons` and `app.simt:app-ui` on Maven Central for Compose
(Android and Kotlin Multiplatform iOS). Any other stack has no library, and design.simt.app serves
the icons as one archive of SVG files, with no versioned address and no published digest.

## Ruling

1. **A library comes before files, and the stack chooses it.** A `package.json` with a web sign
   (`index.html`, `public/`, `static/` or a web framework dependency) is web. Gradle files or a
   version catalog that name Compose are compose. A repository with both is refused until
   `--stack` names one. A repository with neither has no library.

2. **The web library is installed by the repository's own package manager**, found as dev:ADR-300
   finds it, and from the package up to the top level, so a workspace works. It is a runtime
   dependency pinned to the exact version, the npm `latest` unless one is named.

3. **A Gradle file is never edited.** Every build declares its dependencies its own way, so the
   script prints the coordinate, at the newest release on Maven Central, and what the build already
   declares. The agent declares it in the project's style. A build that declares `app-ui` needs
   nothing more for icons.

4. **SVG files are the fallback.** Only the named icons and their license are written, recorded in
   `.simt/addons.lock` as dev:ADR-300 records every add-on file, and never over someone's edit. The
   archive is trusted on first use.

## Consequences

- `/simt:icons` is new. `/simt:design` also adds the library, and guides new interface by the
  installed specification. `/simt:adopt` offers SIMT Icons as a third add-on.
- The SVG fallback also needs `unzip`.
- The library's version is recorded by the repository's own lockfile or build, not in
  `.simt/addons.lock`.

## Rejected

- **Editing the version catalog or a build file.** Rejected because aliases, convention plugins and
  bills of materials make a generic edit wrong for many builds, and the agent can read them.
- **Installing the whole SVG set.** Rejected because a product draws a few dozen of several hundred
  files, and later installs add what is missing.
