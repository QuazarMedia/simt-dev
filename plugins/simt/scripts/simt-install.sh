#!/bin/sh
# Install the latest simt-dev into this repository, pinned to that exact version.
#
# Usage: simt-install.sh [--yes] [--channel npm|pnpm|yarn|bun|binary] [--version x.y.z]
#
# Previews and writes nothing without --yes. The channel follows the order in which the
# repository's own git hooks look for simt - node_modules, then .simt/bin, then PATH -
# so a repository with a package.json pins a devDependency through its own package
# manager, and any other repository takes the release binary into .simt/bin. A Python
# virtualenv is not on that list: a pip or uv install would leave the hooks unable to
# find the command they run.
set -eu
. "$(dirname "$0")/lib.sh"

USAGE='usage: simt-install.sh [--yes] [--channel npm|pnpm|yarn|bun|binary] [--version x.y.z]'
TARGETS='darwin-arm64 darwin-x64 linux-x64'
yes=0 channel='' version='' rerun=''
while [ $# -gt 0 ]; do
  case $1 in
    --yes) yes=1 ;;
    --channel) [ $# -gt 1 ] || die '--channel needs a value' "$USAGE" 2; channel=$2; rerun="$rerun --channel $2"; shift ;;
    --version) [ $# -gt 1 ] || die '--version needs a value' "$USAGE" 2; version=$2; rerun="$rerun --version $2"; shift ;;
    -h | --help) printf '%s\n' "$USAGE"; exit 0 ;;
    *) die "unknown argument: $1" "$USAGE" 2 ;;
  esac
  shift
done

require_tools
enter_repo

# The same order the hooks' own installer uses: a lockfile names the manager, then the
# packageManager field, then npm.
node_manager() {
  if [ -f pnpm-lock.yaml ]; then echo 'pnpm pnpm-lock.yaml'
  elif [ -f yarn.lock ]; then echo 'yarn yarn.lock'
  elif [ -f bun.lock ]; then echo 'bun bun.lock'
  elif [ -f bun.lockb ]; then echo 'bun bun.lockb'
  elif [ -f package-lock.json ]; then echo 'npm package-lock.json'
  else
    declared=$(json_string packageManager package.json | cut -d @ -f 1)
    case $declared in
      pnpm | yarn | bun | npm) echo "$declared packageManager" ;;
      *) echo 'npm package.json' ;;
    esac
  fi
}

if [ -n "$channel" ]; then
  why='--channel'
elif [ -f package.json ]; then
  set -- $(node_manager)
  channel=$1 why=$2
else
  channel=binary why='no package.json'
fi
case $channel in
  npm | pnpm | yarn | bun | binary) ;;
  *) die "unknown channel: $channel" "$USAGE" 2 ;;
esac

registry_latest() {
  fetch "$SIMT_NPM_REGISTRY/simt-dev/latest" "$work/latest.json" 2>/dev/null || return 0
  json_string version "$work/latest.json"
}

latest=$(registry_latest)
if [ -n "$version" ]; then
  is_version "$version" || die "not a version: $version" 'pass x.y.z, for example --version 0.16.0' 2
fi

if [ "$channel" = binary ]; then
  plat=${SIMT_PLATFORM:-$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')}
  case " $TARGETS " in
    *" $plat "*) ;;
    *) die "no simt-dev release binary for $plat (published: $TARGETS)" \
      "add a package.json and rerun, or install it globally with Node >= 24: npm i -g simt-dev@${latest:-<version>}" ;;
  esac
  # A content-only release publishes no binaries, so the newest version on npm can
  # have none. Walk back from the newest tag to the first one that has this machine's.
  pinned=$version version=''
  for candidate in ${pinned:-$(tag_versions v "$SIMT_DEV_GIT" | head -n 10)}; do
    if fetch "$SIMT_DEV_RELEASES/v$candidate/simt-dev-$candidate-$plat.sha256" "$work/asset.sha256" 2>/dev/null; then
      version=$candidate
      break
    fi
  done
  if [ -z "$version" ] && [ -n "$pinned" ]; then
    die "simt-dev $pinned publishes no binary for $plat" 'drop --version to take the newest release that has one'
  fi
  [ -n "$version" ] || die "none of the ten newest simt-dev tags publishes a binary for $plat" \
    "install it globally with Node >= 24: npm i -g simt-dev@${latest:-<version>}"
  asset=simt-dev-$version-$plat
else
  version=${version:-$latest}
  [ -n "$version" ] || die "could not read the latest simt-dev version from $SIMT_NPM_REGISTRY" 'check the network, or pass --version x.y.z'
  fetch "$SIMT_NPM_REGISTRY/simt-dev/$version" "$work/version.json" 2>/dev/null ||
    die "simt-dev $version is not on the npm registry" 'drop --version to take the latest'
fi

installed=''
if [ "$channel" = binary ]; then
  if [ -x .simt/bin/simt ]; then installed=$(.simt/bin/simt --version 2>/dev/null | awk '{ print $2 }' || true); fi
else
  installed=$(json_string version node_modules/simt-dev/package.json)
fi
# simt.json records the version that last rendered the repository under "projection".
adopted=$(awk '/"projection"[[:space:]]*:/ { p = 1 }
  p && match($0, /"version"[[:space:]]*:[[:space:]]*"[^"]*"/) {
    s = substr($0, RSTART, RLENGTH); sub(/.*:[[:space:]]*"/, "", s); sub(/"$/, "", s); print s; exit
  }' simt.json 2>/dev/null || true)

printf 'repo      %s\n' "$repo_root"
printf 'channel   %s  (%s)\n' "$channel" "$why"
printf 'latest    %s\n' "${latest:-unknown: the npm registry did not answer}"
if [ "$channel" = binary ] && [ -n "$latest" ] && [ "$latest" != "$version" ]; then
  printf 'note      %s publishes no %s binary; %s is the newest that does\n' "$latest" "$plat" "$version"
fi
printf 'installed %s\n' "${installed:-none}"
printf 'adopted   %s\n' "${adopted:-not yet: no simt.json}"

if [ "$installed" = "$version" ]; then
  printf 'CURRENT   simt-dev %s is already installed; nothing to do\n' "$version"
  exit 0
fi

node_major() {
  command -v node >/dev/null 2>&1 || return 0
  node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
}

if [ "$channel" = binary ]; then
  base="$SIMT_DEV_RELEASES/v$version"
  size=$(remote_size "$base/$asset")
  printf 'PLAN      download %s%s from %s\n' "$asset" "${size:+ ($size)}" "$base"
  printf 'PLAN      check it against %s.sha256, then install it as .simt/bin/simt\n' "$asset"
  git check-ignore -q .simt/bin/simt 2>/dev/null || printf 'PLAN      add .simt/bin/ to .gitignore: the binary is per machine and never committed\n'
else
  major=$(node_major)
  [ -n "$major" ] && [ "$major" -ge 24 ] ||
    die "simt-dev $version needs Node >= 24 (found: ${major:-no node on PATH})" \
      'install Node 24 or newer, or rerun with --channel binary for the release binary, which carries its own runtime'
  command -v "$channel" >/dev/null 2>&1 ||
    die "$channel is not on PATH, and $why says this repository uses it" "install $channel, or name another with --channel"
  [ -f pnpm-workspace.yaml ] && workspace_flag=' --workspace-root'
  case $channel in
    npm) add="npm install --save-dev --save-exact simt-dev@$version" ;;
    # pnpm refuses to add to a workspace root unless told that is the intent.
    pnpm) add="pnpm add --save-dev --save-exact${workspace_flag:-} simt-dev@$version" ;;
    yarn) add="yarn add --dev --exact simt-dev@$version" ;;
    bun) add="bun add --dev --exact simt-dev@$version" ;;
  esac
  printf 'PLAN      %s\n' "$add"
fi

if [ "$yes" != 1 ]; then
  printf 'PLAN      nothing written; apply with: sh %s --yes%s\n' "$0" "$rerun"
  exit 0
fi

if [ "$channel" = binary ]; then
  fetch "$base/$asset" "$work/$asset" || die "could not download $base/$asset" 'check the network, then rerun'
  want=$(cut -d ' ' -f 1 <"$work/asset.sha256")
  [ "$(sha256_of "$work/$asset")" = "$want" ] ||
    die "the downloaded $asset does not match its published sha256" 'nothing was installed; rerun, and report it if it happens again'
  mkdir -p .simt/bin
  chmod +x "$work/$asset"
  mv "$work/$asset" .simt/bin/simt
  if ! git check-ignore -q .simt/bin/simt 2>/dev/null; then
    if [ -s .gitignore ]; then printf '\n' >>.gitignore; fi
    printf '%s\n%s\n%s\n' \
      '# The simt-dev release binary for this machine. Each clone downloads its own; a' \
      '# git hook that cannot find it prints the command that does.' \
      '.simt/bin/' >>.gitignore
    printf 'WROTE     .gitignore  .simt/bin/\n'
  fi
else
  $add
  # Yarn Plug'n'Play installs no node_modules, so there is no binary for the hooks to find.
  [ -x node_modules/.bin/simt ] ||
    die "simt-dev $version installed, but node_modules/.bin/simt is missing" \
      'set nodeLinker: node-modules in .yarnrc.yml and reinstall, or rerun with --channel binary'
fi

printf 'INSTALLED simt-dev %s  (%s)\n' "$version" "$channel"
printf 'next      sh %s/simt-run.sh init --harness claude\n' "$(dirname "$0")"
