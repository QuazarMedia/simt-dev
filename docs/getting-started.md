# Getting started

## Requirements

Node **>= 24.0.0** for the npm and PyPI channels. That floor is not a preference: the
index needs `node:sqlite` with FTS5, and a Node that cannot build those tables is refused
by name rather than given a second format to read. The release binary carries its own
runtime, so a machine with no Node can still run the command.

Pin the release you install. The tool writes a content digest into the files it generates,
and an unpinned upgrade changes them under you.

## npm

```sh
npm i -D simt-dev

# or globally
npm i -g simt-dev

# or once, with no install
npx -y simt-dev check
```

## PyPI

The wheel carries the same bytes as the npm tarball. It does not fetch them from npm at
install time.

```sh
pip install simt-dev

# when this machine has no node
pip install "simt-dev[node]"
```

`simt` is the command on both channels. Node is resolved in this order, and the first one
that answers wins: `SIMT_DEV_NODE`, the node bundled with the `node` extra, then `node` on
`PATH`.

## Homebrew

```sh
brew install QuazarMedia/homebrew-tap/simt-dev
```

The formula downloads the single-file binary for this machine, which carries its own
runtime: the command works with no Node installed.

## As a Claude Code plugin

```text
/plugin marketplace add QuazarMedia/simt-dev
/plugin install simt@simt-dev
```

Then run `/simt:adopt` in the repository. It pins the latest release through the same
channel the git hooks look in: a devDependency where there is a `package.json`, and
otherwise the binary described in the next section. It then runs `simt init`, and
`simt hooks install` if you choose to. It also offers three opt-in add-ons:
[SIMT Design](https://design.simt.app), as a project agent skill,
[SIMT Icons](https://design.simt.app/icons), and the SIMT fonts
(Simt Display and Simt Text from release 0.9.0, Simt Font before it). It
shows each plan and asks before writing anything. The
[plugin's README](../plugins/simt/README.md) lists every file it writes.

## As a single-file binary

Each release carries one executable per platform — macOS arm64 and x64, Linux x64 —
beside its `.sha256`. Pin the release you download, and run this from the repository's top
level: (the snippet checks the platform first; on a host outside that list it prints the
npm and PyPI fallback and stops).

```sh
version=<version>; os=$(uname -s | tr A-Z a-z); arch=$(uname -m | sed "s/x86_64/x64/")
base="https://github.com/QuazarMedia/simt-dev/releases/download/v$version"
asset="simt-dev-$version-$os-$arch"; tmp=$(mktemp -d)
curl -fsSL "$base/$asset" -o "$tmp/$asset"
curl -fsSL "$base/$asset.sha256" -o "$tmp/$asset.sha256"
(cd "$tmp" && shasum -a 256 -c "$asset.sha256")
mkdir -p .simt/bin && mv "$tmp/$asset" .simt/bin/simt && chmod +x .simt/bin/simt
```

The locator checks `.simt/bin/simt` before `PATH`, so the repository's own copy is the one
its hooks and its CI run — this is the same command the hook shim prints as its remedy.
Both the snippet above and the generated CI workflow verify the asset against the
published `.sha256` before it runs: a digest that does not match stops the copy, so a
truncated or substituted download never becomes the command.

No binary for your host (Linux arm64, Windows)? Use npm or PyPI there with Node 24.0.0,
or WSL2 on Windows. The full matrix, floors and fallbacks are in
[platform and channel support](reference/support.md).

## The first run

```sh
simt init --yes                 # adopt: manifest, region, hooks, agent files
simt hooks install --yes        # the git-time gate
simt agent-hooks install --yes  # the before-a-tool-call gate
simt index                      # the local code graph, from git blobs
simt check                      # what is stale, missing, or a finding
```

**`simt hooks install` is opt-in, and never over a repository that already has its own git
hooks.** Check first: `git config --get core.hooksPath` (anything other than `.simt/hooks`
means hooks are routed elsewhere), a `.husky/` directory, or a `"prepare": "husky"` script.
When one is present the command refuses by design — it will not take over hooks it did not
write — and that refusal is a decision for the person, not an error to clear with `--yes`.
Ask whether they want simt to replace their hooks or keep them; do not force the takeover.

If they keep their own framework, only the git-time layer is lost. `simt init`, `simt index`,
`simt brief`, `simt check`, `simt evidence`, `simt pr-body` and the MCP surface are
unaffected, but these are **not** active:

- **Git-time gate enforcement.** `gates.preCommit` / `gates.prePush` in `simt.json` are
  declarative; nothing runs them on commit or push unless the repository's own hooks call
  `simt hooks run <event>`.
- **The tree-SHA evidence ledger** (ADR-087, ADR-120). The pre-push skip that avoids
  re-running tests for an unchanged tree lives in the hooks dispatcher, so it does not
  happen. `simt evidence` still verifies a run triggered by hand.
- **The focused pre-push gate.** Diff-affected test selection on push is wired into the
  dispatcher; without the hook, a push runs whatever the repository's own hooks run.
- **`simt hooks timing`.** It summarises the dispatcher's gate timings and skip hits, so it
  has nothing to report.
- **The git-time half of the dual checkpoint.** `simt agent-hooks install --yes` still
  enforces pre-tool policies, but the commit/push checkpoint is gone.

`simt init` writes only what the repository can run: an ecosystem with no profile yet gets
the core rules and no gates, and a hook that would run nothing is not installed. Add
`--baselines` if you want the `.editorconfig` and `.gitattributes` regions; a repository
that already carries one keeps it maintained without the flag.

Every command, with its flags and whether it writes, is in
[commands/index.md](commands/index.md).
