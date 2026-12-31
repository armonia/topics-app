#!/usr/bin/env bash
# Apply a main run's quarantine events to the `ci-state` branch and push, retrying on a race with
# another run. Shared by ci.yml (push to main) and quarantine-daily.yml. Usage: EVENTS_DIR SHA RUN_URL
set -euo pipefail
events=$1 sha=$2 run=$3
[ -n "$(ls "$events" 2>/dev/null)" ] || { echo "nothing seen"; exit 0; }
# The identity of the actor that started the run (GitHub noreply), passed by the workflow.
git config user.name "${QUARANTINE_GIT_NAME:?}"; git config user.email "${QUARANTINE_GIT_EMAIL:?}"
state="${RUNNER_TEMP:-/tmp}/ci-state"
for attempt in 1 2 3 4 5; do
  rm -rf "$state"
  if git fetch --no-tags ${CI:+--depth=1} origin ci-state; then
    git worktree add -f "$state" FETCH_HEAD
  else
    git worktree add -f --orphan -b ci-state "$state"
  fi
  bun run scripts/ci-quarantine.ts update --state "$state/quarantine.json" --events "$events" --sha "$sha" --run "$run" --main
  git -C "$state" add quarantine.json
  git -C "$state" diff --cached --quiet && exit 0
  git -C "$state" commit -qm "quarantine: $run"
  git -C "$state" push origin HEAD:refs/heads/ci-state && exit 0
  git worktree remove -f "$state"; git branch -D ci-state 2>/dev/null || true
  sleep $((attempt * 3))
done
exit 1
