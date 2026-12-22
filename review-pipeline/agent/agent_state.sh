#!/bin/bash
# agent_state.sh   What the k3s review agent knows about each pull request, as JSON on stdout:
#   {"<owner/repo>": {"<PR>": {"state": "reviewing"|"draft"|"posted", "at": <epoch seconds>,
#                              "event": "APPROVE", "gates": ["00 intake PASS", ...], "summary": ["...", ...]}}}
# "reviewing" is a Job still running, "draft" a draft on the volume that nobody posted, "posted" a step 06 that passed; event, gates and
# summary come from the newest draft, so plugboard can show what that draft will post without a second round trip.
# Read-only: it lists files in the pod and Jobs on the node, and writes nothing. PROJECTS names another agent-projects.json.
# Launcher kept under this name: plugboard is set up to call it. The driver is ../src/agent/agent_state.ts.
# plugboard is a launchd app whose PATH does not have nvm's node.
command -v node >/dev/null 2>&1 || { newest=$(ls -d "$HOME"/.nvm/versions/node/v*/bin 2>/dev/null | sort -V | tail -1); export PATH="$PATH${newest:+:$newest}"; }
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/../src/agent/agent_state.ts" "$@"
