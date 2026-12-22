#!/bin/bash
# Launcher kept under the old name, which project steps call. The gate runner is src/gates/pipeline_status.ts.
[ -n "${RV:-}" ] || { f="$(dirname "$0")/.pipeline-env"; [ ! -f "$f" ] || . "$f"; }  # run by hand: the /review-pr extension wrote the environment next to the tools
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/src/gates/pipeline_status.ts" "$(dirname "$0")" "$@"
