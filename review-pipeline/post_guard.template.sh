# Post guard template. Instantiate by replacing __REPO__ (owner/name) __REVIEWER__ (GitHub login) __PR__ __DRAFT__ __DEV10__ __EVENT__ __FILES_SHA16__ __DESC_SHA16__ and copy to /tmp/rv/post/<draft>-guard.sh.
# __DESC_SHA16__ is `shasum -a 256 <description file> | cut -c1-16` of `gh api repos/<repo>/pulls/<N> --jq .body` (raw bytes: a description written on the web has CRLF line ends).
# __FILES_SHA16__ is `gh api --paginate 'repos/<repo>/pulls/<N>/files?per_page=100' --jq '.[].filename' | LC_ALL=C sort | shasum -a 256 | cut -c1-16`.
# A hash, because file names come from the PR: none of them may ever be written into this script.
# Needs <POST_DIR>/<draft>.review.json, .approved.sha256 and .seen written by `rv seen_from_table <draft>.md` (never `rv comments_seen --ids`).
# The POST below is a separate command that runs AFTER this script finishes, so the export here does not reach it: start that command with
#   export GH_TOKEN="$(gh auth token -h github.com -u __REVIEWER__)"; gh api ... -X POST --input <payload>
# or pi's identity guard blocks it (a gh write must pin its own token; the keyring's active account is shared with other sessions).
# Stop cases to run before use: unseen comment, bot-only unseen comment, wrong event, description changed, other token, payload not the pin, payload cites a local path, the base branch on the watchlist, file list changed, API error, head moved.
set -u
RV=${RV:?set RV to the review checkout}
TOOLS_DIR=${TOOLS_DIR:-$RV/reports/reviews/tools}
if [ -z "${BASE_BRANCH:-}" ] || [ -z "${WATCH_PATHS+x}" ]; then f="$RV/reports/reviews/tools/.pipeline-env"; [ ! -f "$f" ] || . "$f"; fi  # the project's base branch and watchlist, written by /review-pr
WATCH=${WATCH_PATHS:-}  # `watchPaths` of pipeline.json: an ERE over paths of the base branch's moves that make the draft stale
export RV TOOLS_DIR WATCH_PATHS="$WATCH"
exec "$TOOLS_DIR/rv" post_guard --repo __REPO__ --reviewer __REVIEWER__ --pr __PR__ --draft __DRAFT__ --dev10 __DEV10__ --event __EVENT__ --files-sha __FILES_SHA16__ --desc __DESC_SHA16__
