#!/usr/bin/env bash
# Builds the Knowledge reader with a different model cache and dtype in both stages.
# The offline check then fails if the build warmed Kit's defaults instead of these settings.
set -euo pipefail
cd "$(dirname "$0")/../.."
image=${1:?provide a tag for the temporary image}
variant=$(sed -e 's#/app/\.cache/jeb-models#/app/.cache/other-models#g' \
  -e 's#JEB_EMBED_DTYPE=q8#JEB_EMBED_DTYPE=fp32#' Dockerfile.knowledge)
for setting in JEB_MODEL_CACHE=/app/.cache/other-models JEB_EMBED_DTYPE=fp32; do
  if [[ $(grep -c "^ENV $setting\$" <<<"$variant") != 2 ]]; then
    echo "Expected Dockerfile.knowledge to set $setting in both stages after the rewrite" >&2
    exit 1
  fi
done
trap 'docker image rm "$image" >/dev/null 2>&1' EXIT
docker build -q -f - -t "$image" . <<<"$variant" >/dev/null
docker run --rm -i --network none --entrypoint node "$image" --input-type=module < tests/docker/assert-knowledge-image.mjs
