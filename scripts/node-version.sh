#!/usr/bin/env bash
# Works before Node is installed, including on a Docker-only smoke test host.
set -euo pipefail
cd "$(dirname "$0")/.."

image=$(awk 'toupper($1) == "FROM" {print $2; exit}' Dockerfile)
if [[ ! $image =~ ^node:([0-9]+\.[0-9]+\.[0-9]+)-bookworm-slim@sha256:[0-9a-f]{64}$ ]]; then
  echo "Expected a pinned Node Bookworm slim image in the first FROM of Dockerfile" >&2
  exit 1
fi
version=${BASH_REMATCH[1]}
if [[ ${version%%.*} != "$(<.nvmrc)" ]]; then
  echo "Node $version does not match the major in .nvmrc" >&2
  exit 1
fi
printf '%s\n' "$version"
