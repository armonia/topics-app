#!/usr/bin/env bash
# TEMPORARY: one round per variant, in the order given.  base = main, shell = the branch as it is
# (the test server on the headless shell).
set -uo pipefail
base="$(git merge-base origin/main HEAD)"
server=tests/e2e/helpers/test-server.ts
rc=0
for v in $ORDER; do
  if [ "$v" = base ]; then git checkout -q "$base" -- "$server"; fi
  bash .github/perf-bench/run.sh "$v" || rc=1
  git checkout -q HEAD -- "$server"
  pkill -f topics-server-rs || true
  sleep 5
done
exit $rc
