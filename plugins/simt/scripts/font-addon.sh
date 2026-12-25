#!/bin/sh
# Install the latest Simt Font release: the WOFF webfonts, their license and an
# @font-face stylesheet, each checked against the release's published sha256.
#
# Usage: font-addon.sh [--yes] [--dest <dir>] [--ttf] [--version x.y.z] [--force]
#
# Previews and writes nothing without --yes. "Latest" is the newest simt-font-vX.Y.Z
# tag; the digests come from checksums.sha256 at that same tag, so a file that does
# not match what the release was built from is never installed. --ttf adds the
# desktop TTFs beside the webfonts.
set -eu
. "$(dirname "$0")/lib.sh"

USAGE='usage: font-addon.sh [--yes] [--dest <dir>] [--ttf] [--version x.y.z] [--force]'
yes=0 force=0 ttf=0 dest='' version='' rerun=''
while [ $# -gt 0 ]; do
  case $1 in
    --yes) yes=1 ;;
    --force) force=1; rerun="$rerun --force" ;;
    --ttf) ttf=1; rerun="$rerun --ttf" ;;
    --dest) [ $# -gt 1 ] || die '--dest needs a directory' "$USAGE" 2; dest=${2%/}; rerun="$rerun --dest $2"; shift ;;
    --version) [ $# -gt 1 ] || die '--version needs a value' "$USAGE" 2; version=$2; rerun="$rerun --version $2"; shift ;;
    -h | --help) printf '%s\n' "$USAGE"; exit 0 ;;
    *) die "unknown argument: $1" "$USAGE" 2 ;;
  esac
  shift
done

require_tools
enter_repo

# A web build serves public/ or static/ as the site root, so fonts placed there are
# reachable by URL with no bundler configuration.
if [ -z "$dest" ]; then
  for root_dir in public static assets; do
    if [ -d "$root_dir" ]; then dest=$root_dir/fonts/simt-font; break; fi
  done
  dest=${dest:-assets/fonts/simt-font}
fi
plain_path "$dest"

if [ -z "$version" ]; then
  version=$(tag_versions simt-font-v "$SIMT_UI_GIT" | head -n 1)
  [ -n "$version" ] || die "could not list the simt-font releases at $SIMT_UI_GIT" 'check the network, or pass --version x.y.z'
fi
is_version "$version" || die "not a Simt Font version: $version" 'pass x.y.z, for example --version 0.4.0' 2

tag=simt-font-v$version
release="$SIMT_UI_RELEASES/$tag"
raw="$SIMT_UI_RAW/$tag/simt-font"
fetch "$raw/checksums.sha256" "$work/checksums.sha256" || die "could not download $raw/checksums.sha256" 'check the network, then rerun'

# The sha256 a release publishes for one file, empty when it does not publish it.
published_sha() {
  awk -v f="$1" '{ n = $2; sub(/.*\//, "", n); if (n == f) print $1 }' "$work/checksums.sha256"
}

# SemiBold joined the family in 0.8.1, so an older release is installed without it.
weights='Regular:400 SemiBold:600 Bold:700'
[ -n "$(published_sha SimtFont-SemiBold.woff)" ] || weights='Regular:400 Bold:700'
files=''
for weight in $weights; do files="$files SimtFont-${weight%%:*}.woff"; done
if [ "$ttf" = 1 ]; then
  for weight in $weights; do files="$files SimtFont-${weight%%:*}.ttf"; done
fi
installed=$(sed -n 's|^/\* Simt Font \([0-9.]*\).*|\1|p' "$dest/simt-font.css" 2>/dev/null | head -n 1)

printf 'font      Simt Font %s  (%s)\n' "$version" "$release"
printf 'installed %s\n' "${installed:-none}"
for file in $files; do printf 'PLAN      %s/%s  <- %s/%s\n' "$dest" "$file" "$release" "$file"; done
printf 'PLAN      %s/OFL.txt  <- %s/OFL.txt  (the license ships beside the fonts)\n' "$dest" "$raw"
printf 'PLAN      %s/simt-font.css  @font-face for the webfonts, assigned to no element\n' "$dest"
printf 'PLAN      check each font against %s/checksums.sha256, and record all in %s\n' "$raw" "$ADDONS_LOCK"

for file in $files OFL.txt simt-font.css; do guard_overwrite "$dest/$file"; done

if [ "$yes" != 1 ]; then
  printf 'PLAN      nothing written; apply with: sh %s --yes%s\n' "$0" "$rerun"
  exit 0
fi

fetch "$raw/OFL.txt" "$work/OFL.txt" || die "could not download $raw/OFL.txt" 'check the network, then rerun'
grep -q 'SIL Open Font License' "$work/OFL.txt" || die "$raw/OFL.txt is not the font's license" 'nothing was written; rerun, and report it if it happens again'
for file in $files; do
  fetch "$release/$file" "$work/$file" || die "could not download $release/$file" 'check the network, then rerun'
  want=$(published_sha "$file")
  [ -n "$want" ] || die "$file has no line in $raw/checksums.sha256" 'nothing was written; report it to the font project'
  [ "$(sha256_of "$work/$file")" = "$want" ] ||
    die "$file does not match the sha256 published for $tag" 'nothing was written; rerun, and report it if it happens again'
done

{
  printf '/* Simt Font %s, released as %s.\n' "$version" "https://github.com/QuazarMedia/simt-ui/releases/tag/$tag"
  printf '   SIL Open Font License 1.1: OFL.txt beside this file must ship with the fonts.\n'
  printf '   This file declares the family and assigns it to nothing; use font-family: "Simt Font". */\n'
  for weight in $weights; do
    printf '\n@font-face {\n  font-family: "Simt Font";\n  src: url("./SimtFont-%s.woff") format("woff");\n' "${weight%%:*}"
    printf '  font-weight: %s;\n  font-style: normal;\n  font-display: swap;\n}\n' "${weight#*:}"
  done
} >"$work/simt-font.css"

: >"$work/lock"
for file in $files; do place font "$version" "$work/$file" "$dest/$file" "$release/$file" "$work/lock"; done
place font "$version" "$work/OFL.txt" "$dest/OFL.txt" "$raw/OFL.txt" "$work/lock"
place font "$version" "$work/simt-font.css" "$dest/simt-font.css" generated "$work/lock"
lock_replace font "$work/lock"
printf 'WROTE    %s\n' "$ADDONS_LOCK"
printf 'INSTALLED Simt Font %s in %s\n' "$version" "$dest"
