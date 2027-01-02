#!/bin/sh
# Install named SIMT Icons as SVG files, with their license, for a stack that has no
# SIMT library.
#
# Usage: icons-addon.sh --icons "bell arrow-left" [--dest <dir>] [--selected] [--yes] [--force]
#
# Previews and writes nothing without --yes. design.simt.app serves one archive of the
# current release, with no versioned address and no published digest: it is trusted on
# first use, and each file is recorded with its sha256. --selected adds the drawing for
# a chosen or switched-on state beside each icon. Icons installed earlier stay recorded.
set -eu
. "$(dirname "$0")/lib.sh"

USAGE='usage: icons-addon.sh --icons "bell arrow-left" [--dest <dir>] [--selected] [--yes] [--force]'
yes=0 force=0 selected=0 icons='' dest='' rerun=''
while [ $# -gt 0 ]; do
  case $1 in
    --yes) yes=1 ;;
    --force) force=1; rerun="$rerun --force" ;;
    --selected) selected=1; rerun="$rerun --selected" ;;
    --icons) [ $# -gt 1 ] || die '--icons needs the names' "$USAGE" 2; icons=$2; rerun="$rerun --icons \"$2\""; shift ;;
    --dest) [ $# -gt 1 ] || die '--dest needs a directory' "$USAGE" 2; dest=${2%/}; rerun="$rerun --dest $2"; shift ;;
    -h | --help) printf '%s\n' "$USAGE"; exit 0 ;;
    *) die "unknown argument: $1" "$USAGE" 2 ;;
  esac
  shift
done

require_tools
command -v unzip >/dev/null 2>&1 || die 'unzip is not on PATH' 'install unzip, then rerun'
enter_repo
# The names are words to split, never patterns to expand.
set -f
# shellcheck disable=SC2086
set -- $icons
[ $# -gt 0 ] || die 'name at least one icon' "$USAGE" 2

catalog="$SIMT_DESIGN_SITE/icons/icons.json"
archive="$SIMT_DESIGN_SITE/icons/simt-icons.zip"
fetch "$catalog" "$work/icons.json" || die "could not download $catalog" 'check the network, then rerun'
version=$(json_string version "$work/icons.json")
is_version "$version" || die "$catalog is not the SIMT Icons list" 'rerun, and report it if it happens again'
# One icon per line: its name, then its aliases.
tr -d '\n' <"$work/icons.json" |
  grep -o '"name":[[:space:]]*"[^"]*",[[:space:]]*"label":[[:space:]]*"[^"]*",[[:space:]]*"aliases":[[:space:]]*\[[^]]*\]' |
  sed 's/^"name":[[:space:]]*"\([^"]*\)".*\[\(.*\)\]$/\1 \2/; s/[",]/ /g' >"$work/names"

# The icons whose name or alias holds $1, or is held by it.
close_names() {
  awk -v want="$1" '
    BEGIN { want = tolower(want) }
    {
      for (i = 1; i <= NF; i++) {
        word = tolower($i)
        if (index(word, want) || (length(word) > 2 && index(want, word))) { print $1; next }
      }
    }' "$work/names" | head -n 8 | tr '\n' ' '
}

unknown=0
for name in "$@"; do
  awk -v name="$name" '$1 == name { found = 1 } END { exit !found }' "$work/names" && continue
  close=$(close_names "$name")
  printf 'unknown   %s  (close: %s)\n' "$name" "${close:-none}"
  unknown=1
done
[ "$unknown" = 0 ] || die "not in SIMT Icons $version: nothing was written" "use names from $SIMT_DESIGN_SITE/icons"

# A web build serves public/ or static/ as the site root, as for the fonts.
if [ -z "$dest" ]; then
  for root_dir in public static assets; do
    if [ -d "$root_dir" ]; then dest=$root_dir/icons/simt; break; fi
  done
  dest=${dest:-assets/icons/simt}
fi
plain_path "$dest"

files=''
for name in "$@"; do
  files="$files svg/$name.svg"
  [ "$selected" != 1 ] || files="$files svg/$name-selected.svg"
done
files="$files LICENSE"
targets=''
for file in $files; do targets="$targets $dest/${file#svg/}"; done

printf 'icons     SIMT Icons %s  (%s)\n' "$version" "$archive"
for file in $files; do printf 'PLAN      %s/%s  <- %s in the archive\n' "$dest" "${file#svg/}" "$file"; done
printf 'PLAN      record each, with its sha256, in %s\n' "$ADDONS_LOCK"
for target in $targets; do guard_overwrite "$target"; done

if [ "$yes" != 1 ]; then
  printf 'PLAN      nothing written; apply with: sh %s --yes%s\n' "$0" "$rerun"
  exit 0
fi

fetch "$archive" "$work/icons.zip" || die "could not download $archive" 'check the network, then rerun'
root=simt-icons-$version
entries=''
for file in $files; do entries="$entries $root/$file"; done
# shellcheck disable=SC2086
unzip -q "$work/icons.zip" $entries -d "$work/zip" ||
  die "$archive does not hold these files of SIMT Icons $version" 'nothing was written; rerun, and report it if it happens again'

# Neither the targets nor a recorded path holds whitespace, so both split into words.
# shellcheck disable=SC2086
kept=$(lock_kept icons $targets)
: >"$work/lock"
[ -z "$kept" ] || printf '%s\n' "$kept" >"$work/lock"
for file in $files; do place icons "$version" "$work/zip/$root/$file" "$dest/${file#svg/}" "$archive" "$work/lock"; done
lock_replace icons "$work/lock"
printf 'WROTE    %s\n' "$ADDONS_LOCK"
printf 'INSTALLED SIMT Icons %s in %s\n' "$version" "$dest"
