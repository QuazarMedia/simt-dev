#!/bin/sh
# Check every file the add-ons installed against the digest recorded when it was.
#
# Usage: addons-verify.sh
#
# Exits 1 when a file is missing or changed. A changed file is not necessarily wrong -
# someone may have edited it on purpose - but the next add-on install refuses to
# overwrite it until that is settled, so it is reported now rather than then.
set -eu
. "$(dirname "$0")/lib.sh"

require_tools
enter_repo
[ -f "$ADDONS_LOCK" ] || { printf 'none      %s does not exist: no add-on is installed\n' "$ADDONS_LOCK"; exit 0; }

bad=0
while read -r addon version sha path source; do
  case $addon in '#'* | '') continue ;; esac
  if [ ! -f "$path" ]; then
    printf 'MISSING   %s  (%s %s)\n' "$path" "$addon" "$version"
    bad=1
  elif [ "$(sha256_of "$path")" != "$sha" ]; then
    printf 'CHANGED   %s  (%s %s, from %s)\n' "$path" "$addon" "$version" "$source"
    bad=1
  else
    printf 'OK        %s  (%s %s)\n' "$path" "$addon" "$version"
  fi
done <"$ADDONS_LOCK"

if [ "$bad" = 1 ]; then
  printf 'REMEDY    restore the file, or rerun that add-on with --force to reinstall it\n' >&2
  exit 1
fi
