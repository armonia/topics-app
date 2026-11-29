#!/usr/bin/env bash
# Where the light Linux CI jobs run (changes, unit, gates, gates-2, growth, check,
# client-bundle, living-doc, and the ubuntu leg of process-groups and tauri): a
# `permanent-light` runner of the permanent node when at least one is online,
# GitHub (ubuntu-24.04) otherwise.
#
#   light-placement.sh            prints the label to use, or nothing for GitHub
#
# No per-run booking, unlike scripts/ci-permanent-reserve.sh: these runners are
# PERSISTENT (deploy/permanent-node/ci-runners.sh), so a label shared by every
# concurrent run is fine, each runner just takes the next queued job of its label
# once free. A run only has to know whether the pool is online at all: if it is
# off, a job stuck on `runs-on: [self-hosted, permanent-light]` would queue on
# GitHub forever (no self-hosted runner ever claims it), so this prints nothing
# and the caller falls back to ubuntu-24.04 before that can happen.
#
# Needs GH_TOKEN and GITHUB_REPOSITORY. LIGHT_POOL overrides the pool label (tests only).
set -uo pipefail

POOL=${LIGHT_POOL:-permanent-light}

gh_api() {  # <method> <path>: the GitHub REST API, overridden by the test
  local m=$1 p=$2
  curl -fsS -X "$m" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY$p"
}

online_count() {
  gh_api GET "/actions/runners?per_page=100" 2>/dev/null | jq --arg l "$POOL" '
    [.runners[] | select(.status == "online" and any(.labels[]; .name == $l))] | length' 2>/dev/null
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  n=$(online_count)
  [[ $n =~ ^[0-9]+$ ]] || n=0
  [ "$n" -gt 0 ] && echo "$POOL" || echo ""
fi
