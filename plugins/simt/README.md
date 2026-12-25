# simt: a Claude Code plugin

Adopts any repository into [simt-dev](https://github.com/QuazarMedia/simt-dev) at the
latest release, pinned to that exact version. Two add-ons are opt-in:
[SIMT Design](https://design.simt.app) and
[Simt Font](https://github.com/QuazarMedia/simt-ui/tree/main/simt-font).

## Install

```text
/plugin marketplace add QuazarMedia/simt-dev
/plugin install simt@simt-dev
```

## Use

| Skill | What it does |
| --- | --- |
| `/simt:adopt` | Installs the latest simt-dev, runs `simt init --harness claude` and optionally `simt hooks install`, then offers the two add-ons |
| `/simt:design` | Pins the current SIMT Design as a project agent skill, plus its token CSS for a web project |
| `/simt:font` | Pins the newest Simt Font release: WOFF webfonts, `OFL.txt` and an `@font-face` stylesheet |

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

**Simt Font** is pinned from the newest `simt-font-v*` tag. Each font is checked against
the `checksums.sha256` at that tag. The files go into one directory, `public/fonts/simt-font`
by default:

- `SimtFont-Regular.woff`, `SimtFont-SemiBold.woff` (from 0.8.1) and `SimtFont-Bold.woff`
- `OFL.txt`
- `simt-font.css`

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
have none of those.
