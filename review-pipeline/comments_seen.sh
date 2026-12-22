#!/bin/bash
# Launcher kept under the old name, which project steps call. The check is src/gates/comments_seen.ts.
[ -n "${RV:-}" ] || { f="$(dirname "$0")/.pipeline-env"; [ ! -f "$f" ] || . "$f"; }  # run by hand: the /review-pr extension wrote the environment next to the tools
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/src/gates/comments_seen.ts" "$(dirname "$0")" "$@"
