#!/bin/bash
# run_review.sh <project> <PR>   One unattended review of a PR, steps 00 to 05, inside the agent pod. The project's GitHub token and a model credential come from the environment.
# The driver is ../src/agent/run_review.ts. In the image this file sits in /opt/agent and the driver in $ENGINE.
engine=${ENGINE:-$(dirname "$(realpath "$0")")/..}
exec node --experimental-strip-types --no-warnings "$engine/src/agent/run_review.ts" "$@"
