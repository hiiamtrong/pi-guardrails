#!/bin/bash
# rvctl.sh sync | secrets | memory-diff | review <project> <PR> [model] | fetch <project> <PR> [--force] | draft | ask | post | status
# Drives the review agent on the k3s node (namespace review-agent): starts reviews, brings their drafts back, and posts one on request.
# Projects come from $REVIEW_PIPELINE_HOME/agent-projects.json (shape: projects.example.json), kept beside the rules and out of the repo.
# Launcher kept under this name: plugboard is set up to call it. The driver is ../src/agent/rvctl.ts.
# plugboard is a launchd app whose PATH has neither nvm's node nor pi, and the tools this calls are node scripts.
command -v node >/dev/null 2>&1 || { newest=$(ls -d "$HOME"/.nvm/versions/node/v*/bin 2>/dev/null | sort -V | tail -1); export PATH="$PATH${newest:+:$newest}"; }
here=$(cd "$(dirname "$0")" && pwd)
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/../src/agent/rvctl.ts" "$here" "$@"
