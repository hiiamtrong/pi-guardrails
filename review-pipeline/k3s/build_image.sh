#!/bin/bash
# build_image.sh <profile> <checkout> [ref]   Builds the runner image of a profile on the k3s node (the node is amd64, this machine may not be, and
# k3s has no registry), then imports it into k3s. Run again when the checkout's dependencies change; the pods use the image, not the PR's lock file.
# Needs K3S_SSH like rv_k3s.sh. The build runs on the node in the background: follow it with the log path this prints.
# The driver is ../src/runner/build_image.ts.
here=$(cd "$(dirname "$0")" && pwd)
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/../src/runner/build_image.ts" "$here" "$@"
