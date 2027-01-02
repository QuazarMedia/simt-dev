#!/bin/sh
# Install the latest release of the SIMT fonts: the webfonts, their license and an
# @font-face stylesheet, each checked against the release's published sha256. A
# release that publishes Simt Display and Simt Text installs that pair; one from
# before it installs Simt Font. The webfonts are WOFF2 where the release publishes
# it for every face installed, and WOFF otherwise.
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
PAIR_CSS=simt-fonts.css
FONT_CSS=simt-font.css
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

if [ -z "$version" ]; then
  version=$(tag_versions simt-font-v "$SIMT_UI_GIT" | head -n 1)
  [ -n "$version" ] || die "could not list the simt-font releases at $SIMT_UI_GIT" 'check the network, or pass --version x.y.z'
fi
is_version "$version" || die "not a font release version: $version" 'pass x.y.z, for example --version 0.4.0' 2

tag=simt-font-v$version
release="$SIMT_UI_RELEASES/$tag"
raw="$SIMT_UI_RAW/$tag/simt-font"
fetch "$raw/checksums.sha256" "$work/checksums.sha256" || die "could not download $raw/checksums.sha256" 'check the network, then rerun'

# The sha256 a release publishes for one file, empty when it does not publish it.
published_sha() {
  awk -v f="$1" '{ n = $2; sub(/.*\//, "", n); if (n == f) print $1 }' "$work/checksums.sha256"
}

# The weights installed of each family. "Simt <family>" publishes each as
# Simt<family>-<weight>.woff and .ttf.
weights_of() {
  case $1 in
    Text) printf '%s\n' 'Regular:400 Medium:500 SemiBold:600 Bold:700' ;;
    *) printf '%s\n' 'Regular:400 SemiBold:600 Bold:700' ;;
  esac
}

# The faces of one family this release publishes, as <file name>:<css weight>.
faces_of() {
  for weight in $(weights_of "$1"); do
    [ -z "$(published_sha "Simt$1-${weight%%:*}.woff")" ] || printf 'Simt%s-%s\n' "$1" "$weight"
  done
}

display=$(faces_of Display)
text=$(faces_of Text)
if [ -n "$display" ] && [ -n "$text" ]; then
  faces="$display $text"
  label='Simt Display and Simt Text' folder=fonts/simt css=$PAIR_CSS
  usage_note='This file declares both families and assigns neither: "Simt Text" is for body and
   interface text, "Simt Display" for headings from about 24 px up.'
else
  faces=$(faces_of Font)
  label='Simt Font' folder=fonts/simt-font css=$FONT_CSS
  usage_note='This file declares the family and assigns it to nothing; use font-family: "Simt Font".'
fi
[ -n "$faces" ] || die "$raw/checksums.sha256 publishes no webfont this add-on installs" 'nothing was written; report it to the font project'

# One webfont format per install, for the file names and the stylesheet alike.
format=woff2 other_format=woff
for face in $faces; do
  [ -n "$(published_sha "${face%:*}.woff2")" ] || format=woff other_format=woff2
done

# A web build serves public/ or static/ as the site root, so fonts placed there are
# reachable by URL with no bundler configuration.
if [ -z "$dest" ]; then
  for root_dir in public static assets; do
    if [ -d "$root_dir" ]; then dest=$root_dir/$folder; break; fi
  done
  dest=${dest:-assets/$folder}
fi
plain_path "$dest"

files=''
for face in $faces; do files="$files ${face%:*}.$format"; done
if [ "$ttf" = 1 ]; then
  for face in $faces; do files="$files ${face%:*}.ttf"; done
fi
targets=''
for file in $files OFL.txt $css; do targets="$targets $dest/$file"; done
# Neither the targets nor a recorded path holds whitespace, so both split into words.
# shellcheck disable=SC2086
kept=$(lock_kept font $targets)

# The paths among the recorded lines read from stdin that are Simt Font's. Its license
# is the OFL.txt beside its stylesheet.
simt_font_paths() {
  while read -r _ _ _ path _; do
    case ${path##*/} in
      SimtFont-* | "$FONT_CSS") ;;
      OFL.txt) [ -f "${path%/*}/$FONT_CSS" ] || continue ;;
      *) continue ;;
    esac
    printf '%s\n' "$path"
  done
}

# The paths among the recorded lines read from stdin that hold a face being installed,
# in the webfont format it is not being installed in.
superseded_paths() {
  superseded=''
  for face in $faces; do superseded="$superseded ${face%:*}.$other_format"; done
  while read -r _ _ _ path _; do
    case " $superseded " in
      *" ${path##*/} "*) printf '%s\n' "$path" ;;
    esac
  done
}

# An update deletes nothing, since the repository may still name an earlier file:
# installing the pair leaves Simt Font, and a change of format leaves the other one.
font_files=''
[ "$css" != "$PAIR_CSS" ] || font_files=$(printf '%s\n' "$kept" | simt_font_paths)
superseded_files=$(printf '%s\n' "$kept" | superseded_paths)

# Names the kept paths in $1, each marked $2, and says in $3 when they can go.
report_kept() {
  [ -n "$1" ] || return 0
  for path in $1; do printf 'KEEP      %s  (%s)\n' "$path" "$2"; done
  printf 'note      %s\n' "$3"
}
report_old_files() {
  report_kept "$font_files" 'Simt Font, left as it is' \
    'the Simt Font KEEP files can be removed once nothing uses font-family: "Simt Font" any more'
  report_kept "$superseded_files" ".$other_format, superseded by .$format" \
    "the superseded .$other_format files can be removed once nothing names them any more"
}

printf 'font      %s %s  (%s)\n' "$label" "$version" "$release"
installed=$(lock_kept font | awk -v pair="$PAIR_CSS" -v font="$FONT_CSS" '
  { name = $4; sub(/.*\//, "", name); dir = $4; sub(/\/[^\/]*$/, "", dir) }
  name == pair { print "installed Simt Display and Simt Text " $2 " in " dir }
  name == font { print "installed Simt Font " $2 " in " dir }')
printf '%s\n' "${installed:-installed none}"
for file in $files; do printf 'PLAN      %s/%s  <- %s/%s\n' "$dest" "$file" "$release" "$file"; done
printf 'PLAN      %s/OFL.txt  <- %s/OFL.txt  (the license ships beside the fonts)\n' "$dest" "$raw"
printf 'PLAN      %s/%s  @font-face for the webfonts, assigned to no element\n' "$dest" "$css"
printf 'PLAN      check each font against %s/checksums.sha256, and record all in %s\n' "$raw" "$ADDONS_LOCK"
report_old_files

for target in $targets; do guard_overwrite "$target"; done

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
  printf '/* %s %s, released as %s.\n' "$label" "$version" "https://github.com/QuazarMedia/simt-ui/releases/tag/$tag"
  printf '   SIL Open Font License 1.1: OFL.txt beside this file must ship with the fonts.\n'
  printf '   %s */\n' "$usage_note"
  for face in $faces; do
    name=${face%%-*}
    printf '\n@font-face {\n  font-family: "Simt %s";\n  src: url("./%s.%s") format("%s");\n' "${name#Simt}" "${face%:*}" "$format" "$format"
    printf '  font-weight: %s;\n  font-style: normal;\n  font-display: swap;\n}\n' "${face#*:}"
  done
} >"$work/$css"

: >"$work/lock"
[ -z "$kept" ] || printf '%s\n' "$kept" >"$work/lock"
for file in $files; do place font "$version" "$work/$file" "$dest/$file" "$release/$file" "$work/lock"; done
place font "$version" "$work/OFL.txt" "$dest/OFL.txt" "$raw/OFL.txt" "$work/lock"
place font "$version" "$work/$css" "$dest/$css" generated "$work/lock"
lock_replace font "$work/lock"
printf 'WROTE    %s\n' "$ADDONS_LOCK"
printf 'INSTALLED %s %s in %s\n' "$label" "$version" "$dest"
report_old_files
