#!/bin/bash
# Run reports/reviews/tools/run_pr_tests.sh unchanged, but keep pytest's exit code: the original pipes through
# grep | tail, so rc 5 (no test collected) or rc 4 (bad node id) prints nothing and exits 0 (replay/rc-loss.txt).
# The trailing "; echo R0::..." rides inside the container's sh -c "... $*", and R[0-9]+:: survives its output filter.
# Usage: run_tests_rc.sh <PR|worktree> <pytest args...>   (append to an evidence log with: | tee -a <log>)
# Exit: pytest's rc; 3 if no rc line came back (the run is void, do not read it).
# On k3s the PR's pod is kept between runs (databases included): RV_FRESH_POD=1 gives this run a throwaway pod with empty databases.
[ -n "${RV:-}" ] || { f="$(dirname "$0")/.pipeline-env"; [ ! -f "$f" ] || . "$f"; }  # run by hand: the /review-pr extension wrote the environment next to the tools
RV=${RV:?set RV}
RV_BIN=${RV_BIN:-$(dirname "$0")/rv}
ledger() { "$RV_BIN" record --component tests "$@" >/dev/null 2>&1 || true; }  # the error ledger (rv errors); never changes this script's exit code
[ -f "${HANDBOOK:-}" ] || { echo "ABORT: set RV, HANDBOOK and REVIEWER (the /review-pr extension does)" >&2; exit 2; }
export DOCKER_HOST=${DOCKER_HOST:-unix://$HOME/.kiri/run/docker.sock}
# The arguments go through sh -c "... $*", which splits words: -k "a or b" would become -k a or b and pytest would exit 4.
for arg in "${@:2}"; do
  case "$arg" in *[[:space:]]*) echo "ABORT: argument with spaces ($arg): the wrapper splits words, use a one-word -k or node ids" >&2; exit 2;; esac
done
# A run that returns no pytest result is an infrastructure failure (ssh dropped, pod died before reporting), not a test
# result: one retry absorbs a transient drop. 1 and 2 (setup), 123 (head moved) and 124 (timeout) fail the same way twice,
# so do not retry those. A second empty run is reported as VOID with the wrapper's exit code, never hidden.
case "$1" in ""|*[!0-9]*) PR_NUM=$(printf '%s' "$1" | sed -n 's/.*swag-pr-\([0-9][0-9]*\)\/*$/\1/p') ;; *) PR_NUM=$1 ;; esac
for attempt in 1 2; do
  OUT=$("$RV/reports/reviews/tools/run_pr_tests.sh" "$@" '; echo R0::pytest_rc=$?')
  wrc=$?
  RC=$(printf '%s\n' "$OUT" | sed -n 's/.*R0::pytest_rc=\([0-9][0-9]*\).*/\1/p' | tail -1)
  [ -n "$RC" ] && break
  case "$wrc" in 1|2|123|124) break ;; esac
  [ "$attempt" -eq 2 ] && break
  echo "run_pr_tests attempt $attempt returned no pytest result (exit $wrc), retrying once after 5s" >&2
  sleep 5
done
printf '%s\n' "$OUT"
if [ -z "$RC" ]; then
  echo "pytest_rc=VOID (no rc line, run_pr_tests exit $wrc)"
  # A VOID line would count a failure twice: 123-125 are always recorded below, and the runner marks any other it recorded.
  # A project's own run_pr_tests.sh may record nothing on 1 or 2, so the exit code alone is not proof.
  case "$wrc:$OUT" in 123:*|124:*|125:*|*"ledger: recorded"*) ;; *) ledger --exit 3 ${PR_NUM:+--pr "$PR_NUM"} --message "pytest_rc=VOID (no rc line, run_pr_tests exit $wrc)" ;; esac
  exit 3
fi
echo "pytest_rc=$RC"
exit "$RC"
