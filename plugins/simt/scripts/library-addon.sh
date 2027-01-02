#!/bin/sh
# Add the SIMT library that fits this repository's stack: @simt-dev/web-ui for a web
# project, app.simt:app-icons or app.simt:app-ui for Compose. Both come at their newest
# release, pinned to that exact version.
#
# Usage: library-addon.sh <icons|design> [--yes] [--stack web|compose] [--package <dir>] [--version x.y.z]
#
# Previews and writes nothing without --yes. On the web it runs the repository's own
# package manager. It never edits a Gradle file, since every build declares its
# dependencies its own way: for Compose it prints the coordinate to declare. A stack
# with neither has no SIMT library.
set -eu
. "$(dirname "$0")/lib.sh"

USAGE='usage: library-addon.sh <icons|design> [--yes] [--stack web|compose] [--package <dir>] [--version x.y.z]'
WEB_PACKAGE=@simt-dev/web-ui
WEB_FRAMEWORKS='vite|next|astro|svelte|@sveltejs/kit|nuxt|react-dom|vue|@angular/core|solid-js|preact'
yes=0 use='' stack='' package=. version='' rerun=''
while [ $# -gt 0 ]; do
  case $1 in
    icons | design) use=$1 ;;
    --yes) yes=1 ;;
    --stack) [ $# -gt 1 ] || die '--stack needs a value' "$USAGE" 2; stack=$2; rerun="$rerun --stack $2"; shift ;;
    --package) [ $# -gt 1 ] || die '--package needs a directory' "$USAGE" 2; package=${2%/}; rerun="$rerun --package $2"; shift ;;
    --version) [ $# -gt 1 ] || die '--version needs a value' "$USAGE" 2; version=$2; rerun="$rerun --version $2"; shift ;;
    -h | --help) printf '%s\n' "$USAGE"; exit 0 ;;
    *) die "unknown argument: $1" "$USAGE" 2 ;;
  esac
  shift
done
[ -n "$use" ] || die 'say what the library is for: icons or design' "$USAGE" 2
case $stack in
  '' | web | compose) ;;
  *) die "unknown stack: $stack" "$USAGE" 2 ;;
esac

require_tools
enter_repo
plain_path "$package"
[ -d "$package" ] || die "no such directory: $package" "pass a path relative to the repository's top level" 2
[ -z "$version" ] || is_version "$version" || die "not a version: $version" 'pass x.y.z, for example --version 0.8.0' 2

# The path of $1 in the package directory, as read from the top level.
in_package() {
  path="$package/$1"
  printf '%s\n' "${path#./}"
}

# What makes the package directory a web project, empty when nothing does.
web_sign() {
  [ -f "$package/package.json" ] || return 0
  manifest=$(in_package package.json)
  if [ -f "$package/index.html" ]; then
    printf '%s and %s\n' "$manifest" "$(in_package index.html)"
    return
  fi
  for root_dir in public static; do
    [ -d "$package/$root_dir" ] || continue
    printf '%s and %s/\n' "$manifest" "$(in_package "$root_dir")"
    return
  done
  if grep -Eq "\"($WEB_FRAMEWORKS)\"[[:space:]]*:" "$package/package.json"; then
    printf 'a web framework in %s\n' "$manifest"
  fi
}

# The first Gradle file or version catalog in the package directory that names Compose.
compose_sign() {
  git grep --untracked -I -i -l compose -- "$package/*.gradle" "$package/*.gradle.kts" "$package/*.versions.toml" |
    head -n 1
}

if [ -z "$stack" ]; then
  web=$(web_sign)
  compose=$(compose_sign)
  if [ -n "$web" ] && [ -n "$compose" ]; then
    printf 'web       %s\ncompose   %s\n' "$web" "$compose"
    die 'this repository has both a web project and Compose' 'rerun with --stack web or --stack compose, for the one you are working on'
  elif [ -n "$web" ]; then
    stack=web sign=$web
  elif [ -n "$compose" ]; then
    stack=compose sign=$compose
  else
    printf 'none      no SIMT library for this stack: no web project and no Compose build in %s\n' "$package"
    [ "$use" != icons ] || printf 'next      sh %s/icons-addon.sh --icons "<names>"   (the icons as SVG files)\n' "$(dirname "$0")"
    exit 0
  fi
else
  sign=--stack
fi
printf 'stack     %s  (%s)\n' "$stack" "$sign"

web_library() {
  [ -f "$package/package.json" ] || die "no package.json in $package" 'name the directory of the web project with --package <dir>'
  if [ -z "$version" ]; then
    fetch "$SIMT_NPM_REGISTRY/$WEB_PACKAGE/latest" "$work/latest.json" ||
      die "could not read the latest $WEB_PACKAGE from $SIMT_NPM_REGISTRY" 'check the network, or pass --version x.y.z'
    version=$(json_string version "$work/latest.json")
    is_version "$version" || die "not a $WEB_PACKAGE version: ${version:-empty}" 'pass --version x.y.z'
  fi
  fetch "$SIMT_NPM_REGISTRY/$WEB_PACKAGE/$version" "$work/version.json" 2>/dev/null ||
    die "$WEB_PACKAGE $version is not on the npm registry" 'drop --version to take the latest'

  manifest=$(tr -d ' \t\r\n' <"$package/package.json")
  declared=$(printf '%s\n' "$manifest" | grep -o "\"$WEB_PACKAGE\":\"[^\"]*\"" | head -n 1 | cut -d '"' -f 4)
  # Node resolves a dependency from the nearest node_modules above the package.
  installed=''
  for up in $(dirs_up "$package"); do
    installed=$(json_string version "$up/node_modules/$WEB_PACKAGE/package.json")
    [ -z "$installed" ] || break
  done
  printf 'library   %s %s  (%s)\n' "$WEB_PACKAGE" "$version" "$SIMT_NPM_REGISTRY"
  printf 'declared  %s\n' "${declared:-none}"
  printf 'installed %s\n' "${installed:-none}"
  if [ "$installed" = "$version" ] &&
    printf '%s\n' "$manifest" | grep -o '"dependencies":{[^}]*}' | grep -qF "\"$WEB_PACKAGE\":\"$version\""; then
    printf 'CURRENT   %s %s is already a pinned dependency; nothing to do\n' "$WEB_PACKAGE" "$version"
    return
  fi

  # shellcheck disable=SC2046 # a manager and a lockfile path, neither with whitespace
  set -- $(node_manager "$package")
  manager=$1 why=$2
  command -v "$manager" >/dev/null 2>&1 ||
    die "$manager is not on PATH, and $why says this repository uses it" "install $manager, then rerun"
  workspace_flag=''
  if [ "$package" = . ] && [ -f pnpm-workspace.yaml ]; then workspace_flag=' --workspace-root'; fi
  case $manager in
    npm) add="npm install --save-prod --save-exact $WEB_PACKAGE@$version" ;;
    pnpm) add="pnpm add --save-prod --save-exact$workspace_flag $WEB_PACKAGE@$version" ;;
    yarn) add="yarn add --exact $WEB_PACKAGE@$version" ;;
    bun) add="bun add --exact $WEB_PACKAGE@$version" ;;
  esac
  printf 'manager   %s  (%s)\n' "$manager" "$why"
  prefix=''
  [ "$package" = . ] || prefix="cd $package && "
  printf 'PLAN      %s%s\n' "$prefix" "$add"

  if [ "$yes" != 1 ]; then
    printf 'PLAN      nothing written; apply with: sh %s %s --yes%s\n' "$0" "$use" "$rerun"
    return
  fi
  (cd "$package" && $add) || die "$manager could not add $WEB_PACKAGE $version" "read its output above, then rerun"
  printf 'INSTALLED %s %s  (%s)\n' "$WEB_PACKAGE" "$version" "$manager"
}

# Where the build declares app.simt:$1, as "<file>:<line>:<text>".
declarations() {
  git grep --untracked -I -n -E "app\\.simt(:|[\"'],[[:space:]]*name[[:space:]]*[:=][[:space:]]*[\"'])$1([\"':]|\$)" \
    -- '*.gradle' '*.gradle.kts' '*.versions.toml' || true
}

# The version one declaration line $2 of file $1 names, empty when it is set elsewhere.
declared_version() {
  ref=$(printf '%s\n' "$2" | sed -n 's/.*version\.ref[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p')
  if [ -n "$ref" ]; then
    sed -n "s/^[[:space:]]*${ref}[[:space:]]*=[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" "$1" | head -n 1
    return
  fi
  printf '%s\n' "$2" |
    sed -n -e "s/.*app\\.simt:[a-z-]*:\\([0-9][^\"']*\\).*/\\1/p" -e "s/.*version[[:space:]]*[:=][[:space:]]*[\"']\\([0-9][^\"']*\\).*/\\1/p" |
    head -n 1
}

# Prints where app.simt:$1 is declared. Succeeds when it is declared at all, and sets
# current=1 when every declaration names the version wanted.
report_declared() {
  found=$(declarations "$1")
  [ -n "$found" ] || return 1
  current=1
  while IFS=: read -r file line text; do
    declared=$(declared_version "$file" "$text")
    [ "$declared" = "$version" ] || current=0
    printf 'declared  app.simt:%s %s  (%s:%s)\n' "$1" "${declared:-at a version set elsewhere}" "$file" "$line"
  done <<DECLARED
$found
DECLARED
}

compose_library() {
  artifact=app-ui
  [ "$use" != icons ] || artifact=app-icons
  metadata="$SIMT_MAVEN_REPOSITORY/app/simt/$artifact/maven-metadata.xml"
  fetch "$metadata" "$work/maven-metadata.xml" || die "could not read $metadata" 'check the network, then rerun'
  if [ -z "$version" ]; then
    version=$(sed -n 's:.*<release>\(.*\)</release>.*:\1:p' "$work/maven-metadata.xml")
    is_version "$version" || die "$metadata names no release" 'pass --version x.y.z'
  else
    grep -qF "<version>$version</version>" "$work/maven-metadata.xml" ||
      die "app.simt:$artifact $version is not on Maven Central" 'drop --version to take the latest'
  fi
  printf 'library   app.simt:%s %s  (%s)\n' "$artifact" "$version" "$SIMT_MAVEN_REPOSITORY"

  current=0
  if [ "$use" = icons ] && report_declared app-ui; then
    printf 'NOTHING   to add where app-ui is used: it brings SIMT Icons. A module without it,\n'
    printf '          such as a watch app, declares app.simt:app-icons:%s\n' "$version"
    report_declared app-icons || true
  elif report_declared "$artifact"; then
    if [ "$current" = 1 ]; then
      printf 'CURRENT   app.simt:%s %s is already declared; nothing to do\n' "$artifact" "$version"
      return
    fi
    printf 'UPDATE    app.simt:%s to %s\n' "$artifact" "$version"
  else
    printf 'ADD       app.simt:%s:%s\n' "$artifact" "$version"
  fi
  printf 'note      this script never edits Gradle files: declare it the way the project declares\n'
  printf '          its dependencies, and check that mavenCentral() is among its repositories\n'
  [ "$yes" != 1 ] || printf 'note      --yes changes nothing for Compose\n'
}

"${stack}_library"
