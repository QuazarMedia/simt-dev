# simt: a Claude Code plugin

Adopts any repository into [simt-dev](https://github.com/QuazarMedia/simt-dev) at the
latest release, pinned to that exact version. Three add-ons are opt-in:
[SIMT Design](https://design.simt.app), [SIMT Icons](https://design.simt.app/icons) and
[the SIMT fonts](https://github.com/QuazarMedia/simt-ui/tree/main/simt-font).

## Install

```text
/plugin marketplace add QuazarMedia/simt-dev
/plugin install simt@simt-dev
```

## Use

| Skill | What it does |
| --- | --- |
| `/simt:adopt` | Installs the latest simt-dev, runs `simt init --harness claude` and optionally `simt hooks install`, then offers the three add-ons |
| `/simt:design` | Pins the current SIMT Design as a project agent skill, plus its token CSS for a web project, adds the library for the stack, and guides new SIMT interface by the specification |
| `/simt:icons` | Adds SIMT Icons: the library for the stack, or named SVG files where there is none |
| `/simt:font` | Pins the newest SIMT fonts release: WOFF2 (or WOFF) webfonts, `OFL.txt` and an `@font-face` stylesheet |

Each skill shows its plan and asks before it writes. It never commits or pushes.

## What lands in the repository

**simt-dev** goes where the repository's own git hooks look for it:

- A repository with a `package.json` gets an exact-pinned devDependency through its
  package manager. The manager is chosen by lockfile, then by the `packageManager`
  field, then defaults to npm. This needs Node 24 or newer.
- Any other repository gets the release binary at `.simt/bin/simt`, checked against its
  published `.sha256` and added to `.gitignore`. Binaries are published for macOS
  arm64 and x64 and for Linux x64. A release that publishes no binary is skipped in
  favour of the newest one that does.

**SIMT Design** is pinned from the site's immutable `/v/<version>/` copy:

- `.claude/skills/simt-design/SKILL.md`
- for a web project, `simt-design-tokens.css` in the stylesheet directory you choose

**The SIMT libraries** come with SIMT Design and SIMT Icons, by the repository's stack:

- A web project (a `package.json` with an `index.html`, `public/`, `static/` or a web
  framework) gets `@simt-dev/web-ui` as an exact-pinned dependency, through its own
  package manager.
- Compose (Android API 28+, or Kotlin Multiplatform iOS) uses `app.simt:app-ui`, or
  `app.simt:app-icons` for icons alone, from Maven Central. The plugin prints the
  coordinate and the agent declares it; no script edits a Gradle file.
- Other stacks have no library. SIMT Icons then lands as the SVG files you name, with
  `LICENSE`, in `public/icons/simt` or `assets/icons/simt` by default. The site publishes
  no digest for them, so they are trusted on first use.

**The SIMT fonts** are pinned from the newest `simt-font-v*` tag. Each font is checked
against the `checksums.sha256` at that tag. A release from 0.9.0 on has Simt Display, for
headings, and Simt Text, for body text. They go into one directory, `public/fonts/simt` by
default. The webfonts are WOFF2 where the release publishes it for every face installed,
and WOFF otherwise:

- `SimtDisplay-*` (400, 600, 700) and `SimtText-*` (400, 500, 600, 700)
- `OFL.txt`
- `simt-fonts.css`

An earlier release installs Simt Font into `public/fonts/simt-font`: `SimtFont-*`
webfonts, `OFL.txt` and `simt-font.css`. An update to the pair, or to another webfont
format, leaves the earlier files in place and says which they are.

Every add-on file is listed in `.simt/addons.lock` with its version, sha256 and source.
To check that none has changed:

```sh
awk '!/^#/ { print $3 "  " $4 }' .simt/addons.lock | shasum -a 256 -c
```

On Linux, use `sha256sum -c` in place of `shasum -a 256 -c`. An add-on never
overwrites a file that it did not install, or one edited since it installed it,
unless you rerun it with `--force`.

## Requirements

`git`, `curl`, and `shasum` or `sha256sum`, on macOS or Linux. The scripts are POSIX
`sh` and need no Node, Python or jq. The binary channel exists for repositories that
have none of those. SIMT Icons as SVG files also needs `unzip`, and
adding the web library needs the repository's package manager.
