#!/bin/bash
# gate_intake.sh <PR> [worktree]   Re-run before every long step: #19186 merged while its review was being prepared,
# openim #55 merged 26 s after approval, and #19092's ref kept the old head because fetch lacked "+".
set -u
N=$1
[ -n "${RV:-}" ] || { f="$(dirname "$0")/../.pipeline-env"; [ ! -f "$f" ] || . "$f"; }  # run by hand: the /review-pr extension wrote the environment next to the tools
RV=${RV:?set RV}
[ -f "${HANDBOOK:-}" ] || { echo "ABORT: set RV, HANDBOOK and REVIEWER (the /review-pr extension does)" >&2; exit 2; }
REPO=${REPO:?set REPO (owner/name)}
WT=${2:-$RV/.worktrees/${WT_PREFIX:?set WT_PREFIX}$N}
export GH_TOKEN="$(gh auth token -h github.com -u "$REVIEWER")" || { echo "INTAKE: ABORT no token"; exit 2; }
J=$(gh api "repos/$REPO/pulls/$N" --jq '"\(.state) \(.merged) \(.merged_at) \(.user.login) \(.head.sha) \(.base.ref)"') || { echo "INTAKE: ABORT GET failed"; exit 2; }
read -r STATE MERGED MERGED_AT AUTHOR HEAD BASE <<<"$J"
BB=${BASE_BRANCH:-develop}
DEV=$(gh api repos/$REPO/branches/$BB --jq .commit.sha) || exit 2
rc=0
check() { if [ "$2" = ok ]; then echo "INTAKE: PASS   $1"; else echo "INTAKE: FAIL   $1"; rc=1; fi; }
check "state=$STATE merged=$MERGED mergedAt=$MERGED_AT" "$([ "$STATE $MERGED" = "open false" ] && echo ok)"
BASE_NOTE=$("$(dirname "$0")/check_base.sh" "$REPO" "$N" "$BASE") && BASE_OK=ok || BASE_OK=
check "base=$BASE${BASE_NOTE:+ ($BASE_NOTE)}" "$BASE_OK"
if [ -n "${AUTHOR_PATTERN:-}" ]; then
  check "author=$AUTHOR (khớp authorPattern $AUTHOR_PATTERN)" "$([[ "$AUTHOR" =~ $AUTHOR_PATTERN ]] && echo ok)"
else
  echo "INTAKE: INFO   author=$AUTHOR (pipeline.json không có authorPattern, không kiểm tác giả)"
fi
# A review clone is read-only: black 26.10.1 rewrote 8 tracked files in the swag-server one on 2026-12-01 and nobody saw it. Untracked files are fine (evidence/, drafts).
CLONE_DIRTY=$(git -C "$RV" diff HEAD --name-only 2>&1) && [ -z "$CLONE_DIRTY" ] && CLONE_OK=ok || CLONE_OK=
check "review clone $RV không có file tracked bị sửa${CLONE_DIRTY:+ ($(printf '%s' "$CLONE_DIRTY" | head -3 | tr '\n' ' '))}" "$CLONE_OK"
LOCAL_PR=$(git -C "$RV" rev-parse "refs/remotes/pr/$N" 2>/dev/null)
check "refs/remotes/pr/$N=${LOCAL_PR:0:10} API head=${HEAD:0:10}" "$([ "$LOCAL_PR" = "$HEAD" ] && echo ok)"
WT_HEAD=$(git -C "$WT" rev-parse HEAD 2>/dev/null)
check "worktree $WT HEAD=${WT_HEAD:0:10}" "$([ "$WT_HEAD" = "$HEAD" ] && echo ok)"
LOCAL_DEV=$(git -C "$RV" rev-parse origin/$BB)
if [ "$LOCAL_DEV" = "$DEV" ]; then echo "INTAKE: PASS   origin/$BB=${DEV:0:10} khớp API"; else echo "INTAKE: WARN   origin/$BB=${LOCAL_DEV:0:10}, API ${DEV:0:10}: fetch với dấu + rồi trial lại"; fi
LABELS=$(gh api "repos/$REPO/issues/$N" --jq '[.labels[].name]|join(",")')
echo "INTAKE: INFO   labels=$LABELS head=$HEAD $BB=$DEV"
if [ "$rc" -eq 0 ] && [ -n "${WORK:-}" ]; then
  # The head this review starts from: check_head.sh stops later steps once GitHub has another one.
  # A failed intake must not move it, and a reuse keeps the head before the move in reuse-head.sha, once.
  mkdir -p "$WORK" || exit 2
  if [ -s "$WORK/head.sha" ] && [ "$(<"$WORK/head.sha")" != "$HEAD" ] && [ ! -e "$WORK/reuse-head.sha" ]; then
    (set -C; cat "$WORK/head.sha" > "$WORK/reuse-head.sha") 2>/dev/null || [ -e "$WORK/reuse-head.sha" ] || exit 2
  fi
  printf '%s\n' "$HEAD" > "$WORK/head.sha" || exit 2
fi
exit $rc
