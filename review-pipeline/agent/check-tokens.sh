#!/bin/bash
# check-tokens.sh [file]   What each token can do, without printing any of them: the login it resolves to, its scopes, and one read of a private repo.
# Reads the tokens file (default ~/.pi/agent/review-pipeline/agent-tokens.env), or the repo .env where the keys are still called THEO_GIT_TOKEN / HARVEY_GIT_TOKEN.
# The driver is ../src/agent/check_tokens.ts.
here=$(cd "$(dirname "$0")" && pwd)
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/../src/agent/check_tokens.ts" "$here" "$@"
