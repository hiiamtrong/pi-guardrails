#!/bin/sh
# Run pytest on a PR head without rebuilding the image: mount the PR worktree's
# swag/, tests/ and libs/ read-only over the compose `api` image.
# Usage: reports/reviews/tools/run_pr_tests.sh <PR or worktree path> <pytest args...>
# Only valid while the dependency diff between the image and the PR is trivial.
# EXTRA_DOCKER_ARGS adds docker options, e.g. EXTRA_DOCKER_ARGS="-v $WT/deploy:/usr/src/app/deploy:ro" for tests that read deploy/.
PR=$1; shift
T=$(cd "$(dirname "$0")" && pwd)
REPO_DIR=$(cd "$T/../../.." && pwd)
RV_BIN=${RV_BIN:-$T/rv}
# Every way this script gives up leaves a line in the error ledger (`rv errors`); a recorder that is missing or broken never changes the exit code.
die() { echo "$2" >&2; RV="${RV:-}" "$RV_BIN" record --component tests --exit "$1" ${PRN:+--pr "$PRN"} --message "$2" >/dev/null 2>&1 || true; echo "ledger: recorded"; exit "$1"; }  # the marker stops run_tests_rc.sh adding a second line
WT="$REPO_DIR/.worktrees/swag-pr-$PR"
[ -d "$PR" ] && WT=$(cd "$PR" && pwd)
# swag-pr-<N> is the head, swag-pr-<N>-<name> a side tree of the same PR (base, mutant, trial merge).
PRN=$(printf '%s' "${WT##*/}" | sed -n 's/^swag-pr-\([0-9][0-9]*\)\(-.*\)\{0,1\}$/\1/p')
[ -d "$WT" ] || die 1 "no worktree at $WT"
cd "$REPO_DIR"
# The compose files and the project directory, in one place: `ps` and `rm` must look at the same project, or the cleanup removes the wrong
# containers (or none). A function, not a string, so a checkout path with spaces still works.
rv_compose() { docker compose -f "$REPO_DIR/compose.yaml" -f "$T/compose.review.yaml" --project-directory "$REPO_DIR" "$@"; }
# REVIEW_ENV=k3s (the default once pipeline.json names a "k3sHost") runs the tests in a pod of their own on the k3s node: its own databases,
# no shared lock, nothing left behind (see k3s/rv_k3s.sh). REVIEW_ENV=local keeps the compose stack on this machine, shared and one run at a time.
[ -n "${K3S_SSH:-}" ] || { [ ! -f "$T/.pipeline-env" ] || K3S_SSH=$(. "$T/.pipeline-env" >/dev/null 2>&1; printf %s "${K3S_SSH:-}"); export K3S_SSH; }  # preserve the caller's REPO for the ledger even if the environment file names a different repo
# No silent fallback to the shared local stack: a run whose .pipeline-env lost K3S_SSH (or was overwritten by another session) used to
# start the compose databases on this machine, and they stayed up for days after the run. Local is now a deliberate debug choice, so it has to say so.
[ -n "${K3S_SSH:-}" ] || [ "${REVIEW_ENV:-}" = local ] || die 2 "ABORT: K3S_SSH trống nên không biết chạy test ở đâu: đặt \"k3sHost\": \"<user>@<node>\" trong pipeline.json rồi chạy lại /review-pr (file .pipeline-env chỉ có K3S_SSH khi pipeline.json có k3sHost, nên nạp lại file đang thiếu dòng đó thì không thay đổi gì), hoặc đặt REVIEW_ENV=local để chủ động chạy trên compose của máy này"
if [ "${REVIEW_ENV:-$([ -n "${K3S_SSH:-}" ] && echo k3s || echo local)}" = k3s ]; then
  [ -z "${EXTRA_DOCKER_ARGS:-}" ] || echo "cảnh báo: EXTRA_DOCKER_ARGS không dùng với k3s, cả worktree đã được chép lên pod" >&2
  RCF=$(mktemp)
  # The driver's own messages go to stderr; only the pod's output passes the same filter as the local run. Its status is kept apart because the pipe loses it.
  # RV_BIN=true: this script records the ledger line itself, so rv_k3s.sh must not add a second one.
  K3S_OUT=$( { RV_BIN=true RV_PYTEST_STORES=1 "$T/k3s/rv_k3s.sh" run swag-server "${PRN:-0}" "$WT" "${PROBE_LABEL:+export PROBE_LABEL='$PROBE_LABEL'; }python -m pytest -q -s -p no:cacheprovider -rfE $*"; echo $? > "$RCF"; } \
    | grep -E "passed|failed|error|FAILED|ERROR|Error|assert|R[0-9]+::" | grep -v "Warning\|warn(" | tail -25 )
  printf '%s\n' "$K3S_OUT"
  rc=$(cat "$RCF"); rm -f "$RCF"
  case "$rc" in
    123|124|125)
      msg=$(printf '%s\n' "$K3S_OUT" | tail -1)
      [ -n "$msg" ] || msg="rv_k3s exit $rc"
      RV="$REPO_DIR" "$RV_BIN" record --component tests --exit "$rc" ${PRN:+--pr "$PRN"} --message "$msg" >/dev/null 2>&1 || true
      exit "$rc" ;;
  esac  # anything else is pytest's status, which the caller reads from the output
  # Mirror the local branch's guard below: a k3s run whose result we cannot confirm used to exit 0 and read as a pass.
  printf '%s\n' "$K3S_OUT" | grep -qE "[0-9]+ (passed|failed|error)|no tests ran|R[0-9]+::pytest_rc=" || die 125 "UNCONFIRMED RESULT on k3s (rv_k3s exit $rc): no pytest summary or R0 marker in the filtered output; the run's result could not be confirmed (ssh dropped, pod died, or output lost in the filter)"
  exit 0
fi
# Every run shares the swag_test databases and redis db 15, so two PRs testing at once would corrupt each other: take turns.
# The lock is a link to our pid (ln -s is atomic). A lock whose pid is gone, or now belongs to some other process (pids are reused after a reboot), is taken over.
# shortcut: two waiters taking over the same stale lock can both run; waiting stops after TESTS_LOCK_WAIT seconds (default 30 min).
# The time in the queue is not the time of the run: TESTS_RUN_TIMEOUT (default 25 min) starts only once the lock is ours, and a run over it
# is killed with its container (exit 124), so a hung test cannot keep the databases and the lock until someone notices.
[ -f "$REPO_DIR/compose.yaml" ] || die 2 "no compose.yaml in $REPO_DIR: run the script from reports/reviews/tools of the review checkout"
LOCK="$REPO_DIR/reports/reviews/.tests.lock"
CNAME="rvtest-$$"
TIMEOUT_FLAG="$REPO_DIR/reports/reviews/.tests.timeout-$$"
trap 'exit 1' INT TERM HUP
# `run --rm` removes only the run container: the services it starts as dependencies stayed up, and on this machine they piled up to about
# 5 GB in the Kiri VM. Remember what was already running, so the trap removes only what this run started and never another stack's containers.
cleanup_deps() {
  [ -f "${DEPS_BEFORE:-/nonexistent}" ] || return 0
  deps_after=$(mktemp)
  rv_compose ps --services 2>/dev/null | sort > "$deps_after"
  # `api` is this run's own container, removed right below by `docker rm -f $CNAME`; and another agent's `docker compose run api` is not ours to
  # remove, which the before/after diff cannot tell apart because both appear while this run is going.
  deps_started=$(comm -13 "$DEPS_BEFORE" "$deps_after" | grep -vx api)
  [ -z "$deps_started" ] || rv_compose rm -sf $deps_started >/dev/null 2>&1
  rm -f "$DEPS_BEFORE" "$deps_after"
}
trap 'cleanup_deps; [ -z "${WATCH:-}" ] || { pkill -P "$WATCH" 2>/dev/null; kill "$WATCH" 2>/dev/null; }; docker rm -f "$CNAME" >/dev/null 2>&1; rm -f "$TIMEOUT_FLAG" "${RESULT:-}"; [ "$(readlink "$LOCK")" != "$$" ] || rm -f "$LOCK"' EXIT
waited=0; blind=0
while ! ln -s "$$" "$LOCK" 2>/dev/null; do
  holder=$(readlink "$LOCK")
  # ln failed but no link to read: a holder that vanished between the two calls, or something that is not our link at that path.
  [ -n "$holder" ] || { blind=$((blind + 1)); [ "$blind" -lt 5 ] || die 2 "ABORT: không tạo được khoá $LOCK (có file lạ ở đó?)"; sleep 1; continue; }
  if ps -p "$holder" -o command= 2>/dev/null | grep -q run_pr_tests.sh; then
    [ "$waited" -gt 0 ] || echo "đợi lượt chạy test: pid $holder đang chạy (mọi PR dùng chung DB test)" >&2
    [ "$waited" -lt "${TESTS_LOCK_WAIT:-1800}" ] || die 2 "ABORT: đợi quá ${TESTS_LOCK_WAIT:-1800}s, pid $holder vẫn giữ $LOCK: dừng nó hoặc xoá khoá rồi chạy lại"
    waited=$((waited + 1))
    sleep 1
  else
    rm -f "$LOCK"
  fi
done
# compose.review.yaml mounts the checkout read-only and gives /tmp to the run alone: the PR's tests cannot touch the evidence the gates read.
# && so that killing the sleep (the run ended in time) cancels the rest
( sleep "${TESTS_RUN_TIMEOUT:-1500}" && { : > "$TIMEOUT_FLAG"; docker rm -f "$CNAME" >/dev/null 2>&1; } ) &
WATCH=$!
DEPS_BEFORE=$(mktemp)
RESULT=$(mktemp)
rv_compose ps --services 2>/dev/null | sort > "$DEPS_BEFORE"
# The tests start their own containers with testcontainers. The compose stack points clients at DOCKER_HOST=unix:///tmp/docker.sock, which
# only the `docker` service serves, and that service carries `deploy.replicas: 0`, so `up -d` alone starts nothing: --scale brings it up.
# Its socket lives in the project's `tmp` volume, which compose.review.yaml replaces with a private tmpfs inside the run container, so the
# volume is mounted at /dind and DOCKER_HOST points there. Ryuk stays off for this run: it publishes its port on the dind container, and the
# run container cannot reach that, so leaving it on fails in pytest_configure before a single test starts.
rv_compose up -d --scale docker=1 docker >/dev/null 2>&1 || true
PROJECT=$(rv_compose config --format json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])' 2>/dev/null)
DIND_TMP=""
[ -z "$PROJECT" ] || DIND_TMP="${PROJECT}_tmp"
rv_compose run --rm -T --name "$CNAME" \
  ${DIND_TMP:+-v "$DIND_TMP:/dind"} \
  ${DIND_TMP:+-e DOCKER_HOST=unix:///dind/docker.sock} -e TESTCONTAINERS_HOST_OVERRIDE=docker -e TESTCONTAINERS_RYUK_DISABLED=true \
  -v "$WT/swag:/usr/src/app/swag:ro" -v "$WT/tests:/usr/src/app/tests:ro" -v "$WT/libs:/usr/src/app/libs:ro" \
  ${EXTRA_DOCKER_ARGS:-} \
  -e MONGO_URL=mongodb://mongos:27018/swag_test \
  -e POSTGRES_URL=postgresql+psycopg://swag:swag@postgres:5432/swag_test \
  -e REDIS_URL=redis://redis:6379/15 \
  -e SWAG_RUNNING_IN_TESTS=1 -e PYTHONOPTIMIZE=0 -e HOME=/tmp -e PROBE_LABEL \
  --entrypoint "" api sh -c "
    # The image's venv has no pip of its own: uv installs into the interpreter that runs pytest, pip is the fallback for an image without uv.
    if command -v uv >/dev/null; then uv pip install -q --python \"\$(command -v python)\" pytest pytest-flask pytest-mock pytest-forked testcontainers
    else pip install -q pytest pytest-flask pytest-mock pytest-forked testcontainers; fi
    PYTHONPATH=/usr/src/app:/tmp/.local/lib/python3.12/site-packages python -m pytest -q -s -p no:cacheprovider -rfE $*
  " 2>&1 | grep -E "passed|failed|error|FAILED|ERROR|Error|assert|R[0-9]+::" | grep -v "Warning\|warn(" | tail -25 > "$RESULT"
cat "$RESULT"
pkill -P "$WATCH" 2>/dev/null; kill "$WATCH" 2>/dev/null
[ ! -e "$TIMEOUT_FLAG" ] || die 124 "ABORT: test chạy quá ${TESTS_RUN_TIMEOUT:-1500}s (không tính thời gian đợi khoá), đã dừng container $CNAME"
# The filter above hides everything but result lines, and the pipe loses pytest's status: a failed install or a crash before pytest started
# used to end here with empty output and exit 0, which reads as a pass. A run with no pytest summary is an infrastructure failure (125).
grep -qE "[0-9]+ (passed|failed|error)|no tests ran" "$RESULT" || die 125 "NO TEST RESULT: pytest did not print a summary (install or startup failed)"
