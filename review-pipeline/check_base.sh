#!/bin/bash
# Launcher kept under the old name, which project steps call. The check is src/gates/check_base.ts.
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/src/gates/check_base.ts" "$(dirname "$0")" "$@"
