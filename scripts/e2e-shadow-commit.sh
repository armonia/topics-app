#!/usr/bin/env bash
# Append a run's records to one file on the `ci-state` branch and push, retrying on a race. It touches
# NO other file there (never quarantine.json). Usage: EVENTS_DIR [MERGE_SCRIPT STATE_FILE]
# Defaults to the e2e shadow (scripts/e2e-shadow.ts, e2e-shadow.json); the queue selection observation
# (scripts/e2e-queue/observe.ts, e2e-selection.json) has the same `merge --state --events`.
set -euo pipefail
events=$1
merge=${2:-scripts/e2e-shadow.ts}
file=${3:-e2e-shadow.json}
[ -n "$(ls "$events" 2>/dev/null)" ] || { echo "nothing seen"; exit 0; }
git config user.name "${QUARANTINE_GIT_NAME:?}"; git config user.email "${QUARANTINE_GIT_EMAIL:?}"
state="${RUNNER_TEMP:-/tmp}/ci-state-shadow"
for attempt in 1 2 3 4 5; do
  # A second caller in the same job finds the first one's worktree registered: drop it first.
  rm -rf "$state"; git worktree prune
  if git fetch --no-tags --depth=1 origin ci-state; then
    git worktree add -f "$state" FETCH_HEAD
  else
    git worktree add -f --orphan -b ci-state "$state"
  fi
  bun run "$merge" merge --state "$state/$file" --events "$events"
  git -C "$state" add "$file"
  git -C "$state" diff --cached --quiet && exit 0
  git -C "$state" commit -qm "${file%.json}: ${GITHUB_RUN_ID:-run}"
  git -C "$state" push origin HEAD:refs/heads/ci-state && exit 0
  git worktree remove -f "$state"; git branch -D ci-state 2>/dev/null || true
  sleep $((attempt * 3))
done
exit 1
