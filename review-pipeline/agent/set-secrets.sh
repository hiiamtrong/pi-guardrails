#!/bin/bash
# set-secrets.sh [--refresh-credentials] [file]   Fills ~/.pi/agent/review-pipeline/agent-tokens.env from prompts and applies it to the cluster.
# Nothing is printed and nothing goes into shell history: the values are read without echo.
# --refresh-credentials re-copies the Claude login after `claude` was used on this Mac again (the access token expires and is renewed there).
# The driver is ../src/agent/set_secrets.ts.
here=$(cd "$(dirname "$0")" && pwd)
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/../src/agent/set_secrets.ts" "$here" "$@"
