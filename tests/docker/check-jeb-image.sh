#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
migrations=(apps/jeb/src/infrastructure/database/migrations/*.sql)
[[ -f ${migrations[0]} ]] || { echo "Missing Jeb migration sources" >&2; exit 1; }
docker run --rm -i --network none --entrypoint node "${1:?provide a Jeb image}" --input-type=module - \
  "${migrations[@]##*/}" < tests/docker/assert-jeb-image.mjs
