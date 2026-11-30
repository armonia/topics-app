#!/usr/bin/env bash
# Where the light Linux CI jobs run (changes, unit, gates, gates-2, growth, check,
# client-bundle, living-doc, and the ubuntu leg of process-groups and tauri): a
# `permanent-light` runner of the permanent node when at least one is online AND
# FREE, GitHub (ubuntu-24.04) otherwise. GitHub is the reserve, not a second queue.
#
#   light-placement.sh            prints the label to use, or nothing for GitHub
#
# No per-run booking, unlike scripts/ci-permanent-reserve.sh: these runners are
# PERSISTENT (deploy/permanent-node/ci-runners.sh), so a label shared by every
# concurrent run is fine, each runner just takes the next queued job of its label
# once free. A run only decides once, at its own start: if the pool is off OR every
# runner carrying the label is already busy, a job stuck on
# `runs-on: [self-hosted, permanent-light]` would queue behind whatever those
# runners are already doing instead of running on GitHub right away, so this
# prints nothing and the caller falls back to ubuntu-24.04 before that happens.
# A runner that goes busy or offline AFTER this decision (several light jobs of
# the same run share one label) is the gap this leaves: the generous
# timeout-minutes already on every job using this label (15-30 min, ci.yml) is
# the backstop, not a per-job redecision. With only two `permanent-light`
# runners, redeciding per job would mean a placement step per job, for a race
# narrow enough (the decision runs once at this run's own start) not to earn that.
#
# Needs GH_TOKEN and GITHUB_REPOSITORY. LIGHT_POOL overrides the pool label (tests only).
set -uo pipefail

POOL=${LIGHT_POOL:-permanent-light}

gh_api() {  # <method> <path>: the GitHub REST API, overridden by the test
  local m=$1 p=$2
  curl -fsS -X "$m" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY$p"
}

free_count() {
  gh_api GET "/actions/runners?per_page=100" 2>/dev/null | jq --arg l "$POOL" '
    [.runners[] | select(.status == "online" and .busy == false and any(.labels[]; .name == $l))] | length' 2>/dev/null
}

main() {  # the real entrypoint: scripts/light-placement.test.sh sources this file and calls it, gh_api overridden
  local n
  n=$(free_count)
  [[ $n =~ ^[0-9]+$ ]] || n=0
  [ "$n" -gt 0 ] && echo "$POOL" || echo ""
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main
fi
