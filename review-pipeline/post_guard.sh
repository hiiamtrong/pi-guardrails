#!/bin/bash
# The checks are src/gates/post_guard.ts. post_guard.template.sh, instantiated for one PR, calls this with that PR's values.
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/src/gates/post_guard.ts" "$@"
