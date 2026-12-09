#!/usr/bin/env bash
# Where the light Linux CI jobs run (changes, unit, gates, gates-2, growth, check,
# client-bundle, living-doc, and the ubuntu leg of process-groups and tauri): a
# `permanent-light` runner of the permanent node whenever at least one is ONLINE,
# busy or not; GitHub (ubuntu-24.04) only when the whole pool is off.
#
#   light-placement.sh            prints the label to use, or nothing for GitHub
#
# No per-run booking, unlike scripts/ci-permanent-reserve.sh: these runners are
# PERSISTENT (deploy/permanent-node/ci-runners.sh), so a label shared by every
# concurrent run is fine, each runner just takes the next queued job of its label
# once free.
#
# Why busy still counts (09/12/2026): this used to fall back to GitHub when both
# light runners were busy, on the idea that GitHub is an empty reserve. It is not:
# the Free plan caps hosted jobs at 20 concurrent for the whole account, and at
# 13:05 that day 20 hosted jobs were running with 69 more queued behind them (CI
# runs waiting 30-120 minutes) while the light runners finished a job every few
# minutes. A busy light runner is a short queue; the hosted queue under a burst
# is the long one. An OFFLINE pool still goes to GitHub: nothing would ever claim
# a job queued on a label no live runner carries.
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
    [.runners[] | select(.status == "online" and any(.labels[]; .name == $l))] | length' 2>/dev/null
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
