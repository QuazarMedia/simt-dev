# Shared by every script in this plugin. Sourced, never run.
#
# POSIX sh with curl, git and a SHA-256 tool and nothing else: the repository being
# adopted may have no Node, no Python and no jq, and the binary channel exists for
# exactly that repository.

# Each address has an override so the plugin's tests can serve the registry, the
# releases and the design site as file:// fixtures with no network.
: "${SIMT_NPM_REGISTRY:=https://registry.npmjs.org}"
: "${SIMT_DEV_GIT:=https://github.com/QuazarMedia/simt-dev}"
: "${SIMT_DEV_RELEASES:=https://github.com/QuazarMedia/simt-dev/releases/download}"
: "${SIMT_DESIGN_SITE:=https://design.simt.app}"
: "${SIMT_UI_GIT:=https://github.com/QuazarMedia/simt-ui}"
: "${SIMT_UI_RELEASES:=https://github.com/QuazarMedia/simt-ui/releases/download}"
: "${SIMT_UI_RAW:=https://raw.githubusercontent.com/QuazarMedia/simt-ui}"
: "${SIMT_MAVEN_REPOSITORY:=https://repo1.maven.org/maven2}"

ADDONS_LOCK=.simt/addons.lock

die() {
  printf 'ERROR  %s\n' "$1" >&2
  if [ -n "${2:-}" ]; then printf 'REMEDY %s\n' "$2" >&2; fi
  exit "${3:-1}"
}

# Checked up front because `sha256_of` runs inside command substitutions, where a
# failure would read as an empty digest rather than stop the script.
require_tools() {
  for tool in curl git; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is not on PATH" "install $tool, then rerun"
  done
  command -v shasum >/dev/null 2>&1 || command -v sha256sum >/dev/null 2>&1 ||
    die "no SHA-256 tool on PATH (looked for shasum and sha256sum)" "install perl's shasum or coreutils, then rerun"
}

# Every path this plugin writes and records is relative to the top level, whatever
# directory the agent's shell happens to be in.
enter_repo() {
  repo_root=$(git rev-parse --show-toplevel 2>/dev/null) ||
    die "not inside a git repository" "run: git init, then rerun"
  cd "$repo_root" || die "cannot enter $repo_root"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
}

# https on the wire, file:// only for the fixtures above. A redirect to anything but
# https is refused, so a redirect cannot turn a download into a read of a local path.
fetch() {
  curl -fsSL --proto '=https,file' --proto-redir '=https' --retry 2 -o "$2" "$1"
}

# The size a download will be, for the plan a person approves; empty when the server
# does not say. Redirects report their own lengths, so the last one is the file's.
remote_size() {
  curl -sIL --proto '=https,file' --proto-redir '=https' "$1" 2>/dev/null | tr -d '\r' |
    awk 'tolower($1) == "content-length:" && $2 > 0 { n = $2 } END { if (n) printf "%.0f MiB\n", n / 1048576 }'
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    sha256sum "$1" | cut -d ' ' -f 1
  fi
}

# The first "key": "value" pair in a JSON document: enough for the flat fields read
# here (a registry's version, a manifest's version) without a parser.
json_string() {
  grep -o "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$2" 2>/dev/null | head -n 1 |
    sed 's/^.*"\([^"]*\)"$/\1/'
}

is_version() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'
}

# Every x.y.z a remote tags as <prefix>x.y.z, newest first. Read from git rather than
# a releases API: git is in every repository this runs in, and a tag list needs no
# JSON. Pre-release tags are not candidates for "latest".
tag_versions() {
  git ls-remote --tags --refs "$2" "refs/tags/$1*" 2>/dev/null |
    sed -n "s|^.*refs/tags/$1||p" |
    grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' |
    sort -t . -k 1,1nr -k 2,2nr -k 3,3nr
}

# $1, a directory relative to the top level, then each directory above it, the top
# level last.
dirs_up() {
  at=$1
  while [ "$at" != . ]; do
    printf '%s\n' "$at"
    at=$(dirname "$at")
  done
  printf '.\n'
}

# The package manager of the Node package in $1, a directory relative to the top level,
# as "<manager> <what names it>". The same order the hooks' own installer uses: a
# lockfile names the manager, then the packageManager field, then npm. A workspace keeps
# both above its packages, so each is looked for from $1 up to the top level.
node_manager() {
  for up in $(dirs_up "$1"); do
    for lock in pnpm:pnpm-lock.yaml yarn:yarn.lock bun:bun.lock bun:bun.lockb npm:package-lock.json; do
      [ -f "$up/${lock#*:}" ] || continue
      found="$up/${lock#*:}"
      printf '%s %s\n' "${lock%%:*}" "${found#./}"
      return
    done
  done
  for up in $(dirs_up "$1"); do
    declared=$(json_string packageManager "$up/package.json" | cut -d @ -f 1)
    case $declared in
      pnpm | yarn | bun | npm) printf '%s packageManager\n' "$declared"; return ;;
    esac
  done
  printf 'npm package.json\n'
}

# A path with whitespace would split the lock's columns, so it is refused rather than
# quoted into a format a reader checks with awk.
plain_path() {
  case $1 in
    *[[:space:]]*) die "path has whitespace: $1" "choose a directory without spaces" 2 ;;
    /*) die "path must be inside the repository: $1" "pass a path relative to the repository's top level" 2 ;;
    *..*) die "path must not leave the repository: $1" "pass a path relative to the repository's top level" 2 ;;
  esac
}

recorded_sha() {
  if [ -f "$ADDONS_LOCK" ]; then awk -v p="$1" '!/^#/ && $4 == p { print $3 }' "$ADDONS_LOCK"; fi
}

# The recorded lines of add-on $1 whose file is still there and is none of the paths
# that follow it: what an install leaves in place, and the lock should go on covering.
lock_kept() {
  [ -f "$ADDONS_LOCK" ] || return 0
  kept_addon=$1
  shift
  while read -r addon ver sha path source; do
    [ "$addon" = "$kept_addon" ] && [ -f "$path" ] || continue
    case " $* " in *" $path "*) continue ;; esac
    printf '%s %s %s %s %s\n' "$addon" "$ver" "$sha" "$path" "$source"
  done <"$ADDONS_LOCK"
}

# A file this plugin did not write, or one edited since it did, is someone's work.
# It is replaced only when the caller passed --force.
guard_overwrite() {
  [ -e "$1" ] || return 0
  [ "${force:-0}" = 1 ] && return 0
  recorded=$(recorded_sha "$1")
  [ -n "$recorded" ] ||
    die "$1 exists and this plugin did not install it" "move it aside, or rerun with --force to replace it"
  [ "$(sha256_of "$1")" = "$recorded" ] ||
    die "$1 was edited after it was installed" "keep the edit somewhere else, or rerun with --force to replace it"
}

# Replace one add-on's lines in the lock with the lines in $2, keeping every other
# add-on's. One installed file per line, in plain columns, so a reader checks the
# whole lock with awk and shasum and a script edits it with grep.
lock_replace() {
  mkdir -p .simt
  {
    printf '%s\n' \
      '# Files the simt plugin for Claude Code installed, one per line:' \
      '#   <add-on> <version> <sha256> <path> <source>' \
      '# Check that none has changed (Linux: sha256sum -c instead of shasum -a 256 -c):' \
      "#   awk '!/^#/ { print \$3 \"  \" \$4 }' $ADDONS_LOCK | shasum -a 256 -c"
    if [ -f "$ADDONS_LOCK" ]; then grep -v -e '^#' -e "^$1 " "$ADDONS_LOCK" || true; fi
    cat "$2"
  } >"$ADDONS_LOCK.next"
  mv "$ADDONS_LOCK.next" "$ADDONS_LOCK"
}

# Install one downloaded file and record it. $1 add-on, $2 version, $3 staged file,
# $4 destination, $5 source URL, $6 the lock lines being collected.
place() {
  mkdir -p "$(dirname "$4")"
  cp "$3" "$4"
  printf '%s %s %s %s %s\n' "$1" "$2" "$(sha256_of "$4")" "$4" "$5" >>"$6"
  printf 'WROTE    %s\n' "$4"
}
