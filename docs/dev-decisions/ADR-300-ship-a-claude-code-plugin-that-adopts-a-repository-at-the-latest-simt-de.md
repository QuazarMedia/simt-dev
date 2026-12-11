---
simt-affects: ["plugins/simt", ".claude-plugin/marketplace.json", "test/claude-plugin.test.mjs"]
simt-supersedes: []
---
# ADR-300 — Ship a Claude Code plugin that adopts a repository at the latest simt-dev, pinned

Status: accepted · 2026-12-11

## Context

Adopting a repository takes four steps, and each has a way to go wrong that the getting-started
guide only describes. Pick the channel, pin the release ("an unpinned upgrade changes them under
you"), run `simt init`, and install the git hooks. An agent in a fresh repository has none of
simt-dev installed yet, so it cannot ask simt which channel to use.

The repository's own git hooks settle the channel question. They look for simt in
`$SIMT_DEV_BIN`, then `node_modules/.bin`, then `.simt/bin`, then `PATH`. When none answers they
print an install remedy: a devDependency where a `package.json` exists, and the release binary
otherwise (ADR-098). A uv or pip install puts `simt` in a virtualenv that is on none of those
paths, so the hooks would refuse every commit.

Two facts about the releases shape "latest":

- A content-only release publishes no binaries. `v0.14.0` has none, so the newest npm version
  can have no binary for this machine.
- The release binary is about 130 MB. Committing it is not an option.

The add-ons come from simt-ui's public surfaces.

- **SIMT Design**: `design.simt.app/manifest.json` names the current version, and every
  version stays published under `/v/<version>/`, including the agent skill
  `simt-design-skill.md` and `tokens.css`. The site publishes no digests.
- **Simt Font**: each release is tagged `simt-font-vX.Y.Z`, with the TTF and WOFF files
  attached. `simt-font/checksums.sha256` at the same tag lists their sha256.

## Ruling

1. **The plugin lives in this repository, outside the npm package.** It lives at
   `plugins/simt`, and `.claude-plugin/marketplace.json` lists it as `simt` in the `simt-dev`
   marketplace. `package.json` `files` does not name either, so the tarball is unchanged. The
   plugin is not named `simt-dev`, because `simt plugin claude` generates a package under that
   name and the two must be able to coexist.

2. **The channel is the one the hooks' remedy names.** A repository with a `package.json` gets
   an exact-pinned devDependency, through the package manager its lockfile names, then its
   `packageManager` field, then npm. Any other repository gets the release binary in
   `.simt/bin`, checked against the published `.sha256` and added to `.gitignore`. There is no
   pip or uv channel.

3. **"Latest" depends on the channel.** For a package manager, it is the npm `latest`
   dist-tag. For the binary, it is the newest `vX.Y.Z` tag that publishes this machine's asset,
   searched among the ten newest tags. When that version is older than npm `latest`, the plan
   says so. The chosen version is always pinned exactly.

4. **Add-ons are opt-in, pinned and recorded.** The design add-on installs the agent skill as
   `.claude/skills/simt-design/SKILL.md`, and `tokens.css` only for a web project. Both come
   from `/v/<version>/`. The font add-on installs the two WOFF files, `OFL.txt` and a generated
   `@font-face` stylesheet. Each font is checked against `checksums.sha256` at its tag before
   anything is written. Every installed file is a line in `.simt/addons.lock`:
   `<add-on> <version> <sha256> <path> <source>`. Plain columns, so `awk` and `shasum -c` can
   check it.

5. **A file someone else owns is never replaced silently.** An add-on refuses a target that it
   did not install, or one whose sha256 no longer matches the lock, unless `--force` is passed.

6. **Every script previews and writes nothing without `--yes`**, like every simt writer. Every
   script is POSIX `sh` that needs only `curl`, `git` and a SHA-256 tool, because the binary
   channel serves repositories with no Node.

## Consequences

- The plugin is installed with `/plugin marketplace add QuazarMedia/simt-dev`, then
  `/plugin install simt@simt-dev`. It becomes available once the commit is on `main`.
- `test/claude-plugin.test.mjs` checks three things. Every `simt` command and flag a skill
  passes must exist in `SPEC`. Every plugin path a skill cites must exist. The scripts must
  behave as written, run against `file://` fixtures for the registry, both repositories and
  the design site. Renaming a command or flag that the plugin cites fails that test.
- Design files are trusted on first use: the lock records what was fetched over HTTPS,
  because the site publishes no digest to check against.
- The plugin carries its own version, starting at 0.1.0. It is not bumped with the package,
  because the plugin resolves the package version when it runs.

## Rejected

- **Generating the plugin with `simt plugin claude`.** Rejected because that package carries
  the simt runtime and hook wiring for a repository that is already adopted. This plugin has
  to work before simt is installed, so it cannot depend on simt.
- **A uv or pip channel for Python repositories.** Rejected because the git hooks cannot find
  a virtualenv's `simt`, so every commit would be refused. Python repositories take the
  release binary, as the hooks' own remedy already says.
- **Vendoring the full SIMT Design set (`rules.json`, `tokens.json`, `components.json`).**
  Rejected because it is about 300 KB per repository, and the skill links to the live
  documents for the cases that need them.
