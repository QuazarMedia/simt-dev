#!/bin/sh
# Run this repository's own simt from its top level: `simt-run.sh init --harness claude`.
#
# It looks where the repository's git hooks look, in the same order: $SIMT_DEV_BIN,
# node_modules/.bin, .simt/bin, then PATH. A command found anywhere else would be a
# different copy from the one the hooks and CI run, and its writes would read as drift
# to the pinned one.
set -eu

root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
cd "$root"

for candidate in "${SIMT_DEV_BIN:-}" node_modules/.bin/simt .simt/bin/simt; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then exec "$candidate" "$@"; fi
done
if command -v simt >/dev/null 2>&1; then exec simt "$@"; fi

printf 'ERROR  simt-dev is not installed in %s\n' "$root" >&2
printf 'REMEDY sh %s/simt-install.sh --yes\n' "$(dirname "$0")" >&2
exit 127
