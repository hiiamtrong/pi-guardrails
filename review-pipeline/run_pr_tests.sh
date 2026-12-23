#!/bin/sh
# Launcher kept under the old name. The runner is src/runner/run_pr_tests.ts.
# Usage: reports/reviews/tools/run_pr_tests.sh <PR or worktree path> <pytest args...>
# EXTRA_DOCKER_ARGS adds docker options, e.g. EXTRA_DOCKER_ARGS="-v $WT/deploy:/usr/src/app/deploy:ro" for tests that read deploy/.
# A subshell reads only K3S_SSH: the caller's REPO must survive for the ledger even if the environment file names a different repo.
[ -n "${K3S_SSH:-}" ] || { f="$(dirname "$0")/.pipeline-env"; [ ! -f "$f" ] || K3S_SSH=$(. "$f" >/dev/null 2>&1; printf %s "${K3S_SSH:-}"); export K3S_SSH; }
# "$0" stays in the command line: the test lock is held by whoever `ps` shows as run_pr_tests.sh.
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/src/runner/run_pr_tests.ts" "$0" "$@"
