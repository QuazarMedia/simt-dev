#!/bin/sh
# Install the latest published SIMT Design as a pinned agent skill, and its CSS token
# variables when the repository is a web project.
#
# Usage: design-addon.sh [--yes] [--tokens <dir>] [--version x.y.z] [--force]
#
# Previews and writes nothing without --yes. "Latest" is the version design.simt.app
# serves as current; the files come from that version's immutable /v/<version>/ copy,
# so a later release on the site cannot change what this repository pinned.
set -eu
. "$(dirname "$0")/lib.sh"

USAGE='usage: design-addon.sh [--yes] [--tokens <dir>] [--version x.y.z] [--force]'
SKILL=.claude/skills/simt-design/SKILL.md
yes=0 force=0 tokens_dir='' version='' rerun=''
while [ $# -gt 0 ]; do
  case $1 in
    --yes) yes=1 ;;
    --force) force=1; rerun="$rerun --force" ;;
    --tokens) [ $# -gt 1 ] || die '--tokens needs a directory' "$USAGE" 2; tokens_dir=${2%/}; rerun="$rerun --tokens $2"; shift ;;
    --version) [ $# -gt 1 ] || die '--version needs a value' "$USAGE" 2; version=$2; rerun="$rerun --version $2"; shift ;;
    -h | --help) printf '%s\n' "$USAGE"; exit 0 ;;
    *) die "unknown argument: $1" "$USAGE" 2 ;;
  esac
  shift
done

require_tools
enter_repo
[ -z "$tokens_dir" ] || plain_path "$tokens_dir"

if [ -z "$version" ]; then
  fetch "$SIMT_DESIGN_SITE/manifest.json" "$work/manifest.json" ||
    die "could not read $SIMT_DESIGN_SITE/manifest.json" 'check the network, or pass --version x.y.z'
  version=$(json_string version "$work/manifest.json")
fi
is_version "$version" || die "not a SIMT Design version: ${version:-empty}" 'pass x.y.z, for example --version 2.4.0' 2

base="$SIMT_DESIGN_SITE/v/$version"
installed=$(sed -n 's/^version:[[:space:]]*//p' "$SKILL" 2>/dev/null | head -n 1)
tokens=${tokens_dir:+$tokens_dir/simt-design-tokens.css}

printf 'design    SIMT Design %s  (%s)\n' "$version" "$base"
printf 'installed %s\n' "${installed:-none}"
printf 'PLAN      %s  <- %s/simt-design-skill.md\n' "$SKILL" "$base"
if [ -n "$tokens" ]; then
  printf 'PLAN      %s  <- %s/tokens.css\n' "$tokens" "$base"
else
  printf 'skip      tokens.css  no --tokens directory: the skill alone, for a repository that is not a web project\n'
fi
printf 'PLAN      record both, with their sha256, in %s\n' "$ADDONS_LOCK"

# Refused before anything is fetched, so a preview already says what --yes would refuse.
guard_overwrite "$SKILL"
[ -z "$tokens" ] || guard_overwrite "$tokens"

if [ "$yes" != 1 ]; then
  printf 'PLAN      nothing written; apply with: sh %s --yes%s\n' "$0" "$rerun"
  exit 0
fi

fetch "$base/simt-design-skill.md" "$work/SKILL.md" || die "could not download $base/simt-design-skill.md" 'check the network, then rerun'
# A site that answers 200 with some other page must not land as the skill.
grep -q '^name: simt-design$' "$work/SKILL.md" && grep -q "^version: $version\$" "$work/SKILL.md" ||
  die "$base/simt-design-skill.md is not the SIMT Design $version skill" 'nothing was written; rerun, and report it if it happens again'
if [ -n "$tokens" ]; then
  fetch "$base/tokens.css" "$work/tokens.css" || die "could not download $base/tokens.css" 'check the network, then rerun'
  grep -q 'SIMT Design' "$work/tokens.css" ||
    die "$base/tokens.css is not the SIMT Design $version stylesheet" 'nothing was written; rerun, and report it if it happens again'
fi

: >"$work/lock"
place design "$version" "$work/SKILL.md" "$SKILL" "$base/simt-design-skill.md" "$work/lock"
[ -z "$tokens" ] || place design "$version" "$work/tokens.css" "$tokens" "$base/tokens.css" "$work/lock"
lock_replace design "$work/lock"
printf 'WROTE    %s\n' "$ADDONS_LOCK"
printf 'INSTALLED SIMT Design %s\n' "$version"
if [ -f simt.json ]; then
  printf 'next      sh %s/simt-run.sh sync --yes   (lists the skill in AGENTS.md)\n' "$(dirname "$0")"
fi
