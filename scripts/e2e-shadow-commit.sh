#!/usr/bin/env bash
# Append a main run's e2e shadow events to `e2e-shadow.json` on the `ci-state` branch and push,
# retrying on a race. It touches NO other file there (never quarantine.json). Usage: EVENTS_DIR
set -euo pipefail
events=$1
[ -n "$(ls "$events" 2>/dev/null)" ] || { echo "nothing seen"; exit 0; }
git config user.name "${QUARANTINE_GIT_NAME:?}"; git config user.email "${QUARANTINE_GIT_EMAIL:?}"
state="${RUNNER_TEMP:-/tmp}/ci-state-shadow"
for attempt in 1 2 3 4 5; do
  rm -rf "$state"
  if git fetch --no-tags ${CI:+--depth=1} origin ci-state; then
    git worktree add -f "$state" FETCH_HEAD
  else
    git worktree add -f --orphan -b ci-state "$state"
  fi
  bun run scripts/e2e-shadow.ts merge --state "$state/e2e-shadow.json" --events "$events"
  git -C "$state" add e2e-shadow.json
  git -C "$state" diff --cached --quiet && exit 0
  git -C "$state" commit -qm "e2e-shadow: ${GITHUB_RUN_ID:-run}"
  git -C "$state" push origin HEAD:refs/heads/ci-state && exit 0
  git worktree remove -f "$state"; git branch -D ci-state 2>/dev/null || true
  sleep $((attempt * 3))
done
exit 1
