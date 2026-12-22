#!/bin/bash
# rv_k3s.sh run <profile> <PR> <worktree> <command>
# Launcher kept under the old name. The driver is ../src/runner/rv_k3s.ts.
# Runs <command> (a shell snippet) on a pod of its own on the k3s node: the PR's code and its databases live and die together, so two
# reviews never share a database, a lock or a container. The reviewer's agent stays on this machine; only the test run goes to the node.
#   queue:  the pod waits (Pending) until the node has room for it. Waiting is free: RV_QUEUE_WAIT (default 1200 s) only caps how long we are willing to wait, so a slot is found well inside an agent tool call.
#   setup:  starts databases, builds the schema. Capped by RV_SETUP_TIMEOUT (default 600 s).
#   run:    <command> in the pod. RV_RUN_TIMEOUT (default 1500 s) starts only here, once the pod is ready and set up.
#   kept:   the pod stays for the next run of the same PR from this machine (name rv-<profile>-<PR>-<host>-keep): a fresh pod cost 2 s to start, 1 s to ship the code and
#           5 s to build the databases on every run, and most runs of a review are under 5 s of tests. A run reuses it only while it is Running,
#           has RV_RUN_TIMEOUT left before the node's deadline, and was set up with the same migration files (RV_SCHEMA_DIRS of the profile,
#           hashed into the label rv/schema); otherwise the old pod goes and a new one is built. The databases keep what earlier runs left.
#   ship:   the code is wiped (all but the dependencies) and shipped on every run, in a fresh pod too: the image holds the tree it was built
#           from, and a file this tree does not have must not be there to import or apply. RV_FRESH_POD=1 asks for
#           a throwaway pod (a probe that counts rows wants empty databases); a second run of the same PR at the same time gets one by itself.
#   gone:   a throwaway pod is deleted on exit and on a signal; a kept pod when its setup or run broke (exit 124/125), and every pod by the
#           node itself after RV_POD_DEADLINE (default 5400 s) from its creation.
# Needs K3S_SSH (user@host of the node, set by "k3sHost" in pipeline.json). Output of <command> goes to stdout, our own messages to stderr.
# K3S_SSH=local is for a caller that already runs in the cluster (the review agent's pod): kubectl is run directly with the pod's service account, there is no node to
# ssh into and no image store to refill (the image is on the node already). RV_HOST then names the kept pod, since a Job's pod gets a new host name every run.
# Exit: the command's own status, or 123 the PR head moved while we waited, 124 a timeout, 125 the node or the pod could not be used.
exec node --experimental-strip-types --no-warnings "$(dirname "$(realpath "$0")")/../src/runner/rv_k3s.ts" "$(cd "$(dirname "$0")" && pwd)" "$@"
