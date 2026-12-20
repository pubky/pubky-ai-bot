#!/usr/bin/env bash
# Works before Node is installed, including on a Docker-only smoke test host.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ $# -gt 1 || ( $# -eq 1 && ${1:-} != --image ) ]]; then
  echo "Usage: scripts/node-version.sh [--image]" >&2
  exit 1
fi

image=$(awk 'toupper($1) == "FROM" {
  i=2
  while (i<=NF && $i ~ /^--/) i++
  sub(/\r$/, "", $i)
  print $i
  exit
}' Dockerfile)
component='(0|[1-9][0-9]*)'
pattern="^node:($component\\.$component\\.$component)-bookworm-slim@sha256:[0-9a-f]{64}$"
if [[ ! $image =~ $pattern ]]; then
  echo "Expected a pinned Node Bookworm slim image in the first FROM of Dockerfile" >&2
  exit 1
fi
version=${BASH_REMATCH[1]}
major=$(sed 's/^[[:space:]]*//;s/[[:space:]]*$//' .nvmrc)
if [[ ${version%%.*} != "$major" ]]; then
  echo "Node $version does not match the major in .nvmrc" >&2
  exit 1
fi
# Check the repository's ^major.minor.patch range without requiring a
# preinstalled Node runtime. The Dockerfile validator also checks parsed JSON.
range='"engines"[[:space:]]*:[[:space:]]*\{[^}]*"node"[[:space:]]*:[[:space:]]*"\^([0-9]+)\.([0-9]+)\.([0-9]+)"'
if [[ ! $(<package.json) =~ $range ]]; then
  echo "Expected a caret range for engines.node" >&2
  exit 1
fi
IFS=. read -r _ minor patch <<< "$version"
if [[ ${BASH_REMATCH[1]} != "$major" ]] || (( minor < BASH_REMATCH[2] || (minor == BASH_REMATCH[2] && patch < BASH_REMATCH[3]) )); then
  echo "Node $version does not satisfy engines.node" >&2
  exit 1
fi
if [[ ${1:-} == --image ]]; then
  printf '%s\n' "$image"
else
  printf '%s\n' "$version"
fi
