#!/usr/bin/env bash
# TEMPORARY: one round per variant, in the order given.  base = main, shell = only the server
# on the headless shell, heap = only the worker ceiling, both = the branch as it is.
set -uo pipefail
base="$(git merge-base origin/main HEAD)"
server=tests/e2e/helpers/test-server.ts
config=playwright.config.ts
rc=0
for v in $ORDER; do
  case "$v" in
    base) git checkout -q "$base" -- "$server" "$config" ;;
    shell) git checkout -q "$base" -- "$config" ;;
    heap) git checkout -q "$base" -- "$server" ;;
    both) ;;
  esac
  bash .github/perf-bench/run.sh "$v" || rc=1
  git checkout -q HEAD -- "$server" "$config"
  pkill -f topics-server-rs || true
  sleep 5
done
exit $rc
