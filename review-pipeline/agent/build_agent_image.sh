#!/bin/bash
# build_agent_image.sh [pi-guardrails dir]   Builds rv-agent:dev on the k3s node and imports it into k3s (no registry there).
# Unlike k3s/build_image.sh this ships the working tree, uncommitted changes included, so the image is what you tested.
# The Pi files come from ~/.pi/agent and ~/.agents; credentials (auth.json, mcp-env.json) and run state (sessions, logs, backups) stay out.
# Needs K3S_SSH (user@host of the k3s node). The driver is ../src/agent/build_agent_image.ts.
here=$(cd "$(dirname "$0")" && pwd)
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/../src/agent/build_agent_image.ts" "$here" "$@"
