#!/bin/bash
# #19233 went out with build_payload.py's WARNING path unread and no table to look at; every gate here exits non-zero
# so a skipped step shows as FAIL instead of depending on the agent remembering it.
set -u
N=$1
[ -n "${RV:-}" ] || { f="$(dirname "$0")/.pipeline-env"; [ ! -f "$f" ] || . "$f"; }  # run by hand: the /review-pr extension wrote the environment next to the tools
RV=${RV:?set RV}
[ -f "${HANDBOOK:-}" ] || { echo "ABORT: set RV, HANDBOOK and REVIEWER (the /review-pr extension does)" >&2; exit 2; }
REPO=${REPO:?set REPO (owner/name)}
T=$(cd "$(dirname "$0")" && pwd)
DRAFT=${DRAFT:-$RV/reports/reviews/$N.md}
EVID=${EVID:-$RV/reports/reviews/evidence/$N}
WT=${WT:-$RV/.worktrees/${WT_PREFIX:?set WT_PREFIX}$N}
POST_DIR=${POST_DIR:-/tmp/rv/post}
WORK=${WORK:-$EVID/gates}
AS_OF=${AS_OF:-}
RV_BIN=${RV_BIN:-$T/rv}
ledger() { RV="$RV" "$RV_BIN" record --component gate --pr "$N" --repo "$REPO" "$@" >/dev/null 2>&1 || true; }  # the error ledger (rv errors); never changes the verdict
mkdir -p "$WORK" || exit 2
ROWS=()
gate() {
  local step=$1 name=$2; shift 2
  [ -z "${ONLY:-}" ] || [[ " $ONLY " == *" $step "* ]] || return 0
  [ -z "${GATES:-}" ] || [[ " $GATES " == *" $step "* ]] || return 0
  "$@" > "$WORK/$step-$name.log" 2>&1; local rc=$?
  local f; f=$(grep -c 'FAIL' "$WORK/$step-$name.log")
  local m; m=$(grep -c 'MANUAL' "$WORK/$step-$name.log")
  local st=PASS; [ $rc -ne 0 ] && st=FAIL; [ $rc -eq 2 ] && st=ABORT
  ROWS+=("$(printf '%-3s %-11s %-5s rc=%s FAIL=%-2s MANUAL=%s' "$step" "$name" "$st" "$rc" "$f" "$m")")
  [ "$st" = PASS ] || { echo "---- $step $name"; grep -E 'FAIL|ABORT|WARN|^  ' "$WORK/$step-$name.log" | head -14; }
}
if [ ! -d "$WT" ]; then  # a gate never changes the environment: it names the commands and stops
  MSG="ABORT: worktree $WT chưa có. Tạo bằng: git -C $RV fetch origin +pull/$N/head:refs/remotes/pr/$N && git -C $RV worktree add $WT refs/remotes/pr/$N"
  echo "$MSG" >&2
  [ -n "${CALLER_RECORDS:-}" ] || ledger --step 00 --exit 2 --message "$MSG"  # pipeline_step.py records the ABORT itself
  exit 2
fi
HEAD=$(git -C "$WT" rev-parse HEAD) || exit 2
BASE=$(git -C "$RV" merge-base "origin/${BASE_BRANCH:-develop}" "$HEAD") || exit 2
export GH_TOKEN="$(gh auth token -h github.com -u "$REVIEWER")"
LABELS=$(gh api "repos/$REPO/issues/$N" --jq '[.labels[].name]|join(",")') || exit 2

gate 00 intake "$T/gate_intake.sh" "$N" "$WT"
gate 01 comments env ${SEEN:+SEEN=$SEEN} "$T/gate_comments.sh" "$N" "$DRAFT" "$AS_OF"
gh api "repos/$REPO/pulls/$N" --jq .body > "$WORK/description.txt" || exit 2
if [ -z "${DRAFT_CHECK:-}" ] && { [ -z "${GATES:-}" ] || [[ " $GATES " == *" 02 "* ]] || [[ " $GATES " == *" 04 "* ]] || [[ " $GATES " == *" 05 "* ]]; }; then
  # A tools folder built before the scanners moved has no src/scan: fall back to the engine it links to.
  S="$T/src/scan"
  [ -d "$S" ] || S="$(node -p 'require("path").dirname(require("fs").realpathSync(process.argv[1]))' "$0")/src/scan"
  scan() {
    local name=$1 out=$2 run; shift 2
    run=(node "$S/$name.ts"); [ ! -f "$T/$name.py" ] || run=(python3.12 "$T/$name.py")  # a project's own scanner wins
    # A scanner always prints rows or NONE: a Node without import.meta.main would exit 0 having written nothing.
    "${run[@]}" "$@" > "$out" && [ -s "$out" ] || { echo "ABORT: $name failed" >&2; exit 2; }
  }
  scan scan_triggers "$WORK/triggers.tsv" "$WT" "$BASE" "$HEAD" "$WORK/description.txt"
  scan scan_expected "$WORK/expected.tsv" "$WT" "$BASE" "$HEAD"
else
  : > "$WORK/triggers.tsv"; : > "$WORK/expected.tsv"
fi
map_check() {
  python3.12 "$T/check_impact.py" "$EVID/impact-map.txt" --head "$HEAD" --base "$BASE" --sections "${IMPACT_SECTIONS:-8}" || return $?
  # A tools folder built before this script was installed has no consumer_impact.py link: fall back to the engine it links to, never skip the check.
  local c="$T/consumer_impact.py"
  [ -f "$c" ] || c="$(python3.12 -c 'import os,sys;print(os.path.dirname(os.path.realpath(sys.argv[1])))' "$0")/consumer_impact.py"
  if cut -f1 "$WORK/triggers.tsv" | grep -qx 'CONSUMER_CONTRACT'; then
    python3.12 "$c" "$EVID/consumer-impact.json" --head "$HEAD" --wt "$WT" --changed "$WORK/changed.txt" --required
  else
    python3.12 "$c" "$EVID/consumer-impact.json" --head "$HEAD" --wt "$WT" --changed "$WORK/changed.txt"
  fi
}
# quotepath=false: git otherwise writes "t\303\255nh.py" for a non-ASCII name, which matches no cited path and hides the extension from check_runs.py
git -C "$WT" -c core.quotepath=false diff --name-only "$BASE" "$HEAD" > "$WORK/changed.txt" || exit 2
gate 02 impact-map map_check
gate 03 runs python3.12 "$T/check_runs.py" --head "$HEAD" --changed "$WORK/changed.txt" "$EVID"/runs*.txt
outside_check() {
  python3.12 "$T/check_draft.py" "$DRAFT" --step 04 --triggers "$WORK/triggers.tsv" --expected "$WORK/expected.tsv" --wt "$WT" --labels "$LABELS" --rv "$RV" --evid-root "$(dirname "$(dirname "$EVID")")" --pr "$N" --changed "$WORK/changed.txt"
}
[ -n "${DRAFT_CHECK:-}" ] || gate 04 outside outside_check
draft_check() {
  if [ -n "${DRAFT_CHECK:-}" ]; then python3.12 "$T/$DRAFT_CHECK" "$DRAFT" --wt "$WT" --head "$HEAD"; return; fi
  python3.12 "$T/check_draft.py" "$DRAFT" --triggers "$WORK/triggers.tsv" --expected "$WORK/expected.tsv" --wt "$WT" --labels "$LABELS" --rv "$RV" --evid-root "$(dirname "$(dirname "$EVID")")" --pr "$N" --changed "$WORK/changed.txt"
}
gate 05 draft draft_check
pin_ok() {
  local d; d=$(basename "$DRAFT" .md)
  [ -f "$POST_DIR/$d.approved.sha256" ] || { echo "PIN: FAIL chưa có $POST_DIR/$d.approved.sha256 (người review chưa OK)"; return 1; }
  (cd "$POST_DIR" && shasum -a 256 -c "$d.approved.sha256" >/dev/null) && echo "PIN: PASS payload trùng pin" || { echo "PIN: FAIL payload khác pin"; return 1; }
  echo "PIN: MANUAL người review đã nói OK post"
}
gate 06 pin pin_ok
after_skipped() {
  local why='gate 07 không chạy vì draft chưa có dòng "- Trạng thái: **đã post": thêm dòng đó sau khi post rồi chạy lại bước 07'
  echo "AFTER: FAIL $why"
  ledger --step 07 --message "$why" --head "$HEAD"
  return 1
}
if grep -q '^- Trạng thái: \*\*đã post' "$DRAFT"; then
  [ -n "$AS_OF" ] || gate 07 after "$T/after_post.sh" "$N" "$DRAFT"
elif [ -n "${ONLY:-}" ]; then  # step 07 was asked for; a full run before posting stays quiet
  gate 07 after after_skipped
fi
echo "==== #$N head ${HEAD:0:10} base ${BASE:0:10} draft $(basename "$DRAFT")${AS_OF:+ as-of $AS_OF} | triggers: $(cut -f1 "$WORK/triggers.tsv" | sort | uniq -c | tr -s ' ' | tr '\n' ' ')| tests cần xếp loại: $(grep -vc NONE "$WORK/expected.tsv")"
printf '%s\n' "${ROWS[@]}"
printf '%s\n' "${ROWS[@]}" | grep -qE ' (FAIL|ABORT) ' && exit 1 || exit 0
