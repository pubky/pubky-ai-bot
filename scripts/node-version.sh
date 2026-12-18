#!/usr/bin/env bash
# Works before Node is installed, including on a Docker-only smoke test host.
set -euo pipefail
cd "$(dirname "$0")/.."

image=$(awk 'toupper($1) == "FROM" {
  i=2
  while (i<=NF && $i ~ /^--/) i++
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
case ${1:-} in
  "") printf '%s\n' "$version" ;;
  --image) printf '%s\n' "$image" ;;
  *) echo "Usage: scripts/node-version.sh [--image]" >&2; exit 1 ;;
esac
