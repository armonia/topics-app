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
# Why busy no longer ALWAYS counts (09/12/2026, 16:10): with every light job of every
# run pinned to the 2 light runners, 89 light jobs queued on them (~44 per runner,
# ~2 hours) while the hosted queue had 34 for 20 slots (~2 per slot). So the rule
# now compares the two queues: queued light jobs per online light runner against
# queued hosted jobs per hosted slot (HOSTED_SLOTS, the Free plan's 20), and picks
# the shorter. Ties go to the light pool (it spends no hosted minutes).
#
# Release lane: a pull request carrying the label `rilascio` (added by
# topics-pr-in-produzione, the release script, for the PR being shipped) gets
# RELEASE_POOL, a label only the prep runner node-0 carries besides permanent-prep:
# that runner is idle most of the time (one ~1.4 min job per run) so a release's
# light jobs skip both queues. PR_NUMBER comes from the workflow.
#
# Needs GH_TOKEN and GITHUB_REPOSITORY. LIGHT_POOL overrides the pool label (tests only).
set -uo pipefail

POOL=${LIGHT_POOL:-permanent-light}
RELEASE_POOL=${RELEASE_POOL:-permanent-release}
RELEASE_LABEL=${RELEASE_LABEL:-rilascio}
HOSTED_SLOTS=${HOSTED_SLOTS:-20}
MAX_RUNS=${MAX_RUNS:-40}

gh_api() {  # <method> <path>: the GitHub REST API, overridden by the test
  local m=$1 p=$2
  curl -fsS -X "$m" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY$p"
}

online_with() {  # <label>: online runners carrying it
  gh_api GET "/actions/runners?per_page=100" 2>/dev/null | jq --arg l "$1" '
    [.runners[] | select(.status == "online" and any(.labels[]; .name == $l))] | length' 2>/dev/null
}

is_release() {  # true when PR_NUMBER carries RELEASE_LABEL
  [ -n "${PR_NUMBER:-}" ] || return 1
  gh_api GET "/issues/$PR_NUMBER/labels" 2>/dev/null | jq -e --arg l "$RELEASE_LABEL" 'any(.[]?; .name == $l)' >/dev/null 2>&1
}

queued_counts() {  # prints "<queued on POOL> <queued hosted>" over the active runs of the repo
  local ids id
  ids=$( { gh_api GET "/actions/runs?status=queued&per_page=$MAX_RUNS"; gh_api GET "/actions/runs?status=in_progress&per_page=$MAX_RUNS"; } 2>/dev/null |
    jq -r '.workflow_runs[]?.id' 2>/dev/null | sort -u | head -n "$MAX_RUNS")
  # in parallel (~30 active runs one after the other took ~25 s), one file each: a shared
  # pipe would interleave the JSON of different responses
  local d; d=$(mktemp -d)
  export -f gh_api; export GH_TOKEN GITHUB_REPOSITORY d
  printf '%s\n' $ids | xargs -P 10 -I{} bash -c 'gh_api GET "/actions/runs/{}/jobs?per_page=100" > "$d/{}.json" 2>/dev/null || rm -f "$d/{}.json"'
  cat "$d"/*.json 2>/dev/null |
    jq -s --arg l "$POOL" '[.[].jobs[]? | select(.status == "queued")] |
      "\([.[] | select(any(.labels[]; . == $l))] | length) \([.[] | select(any(.labels[]; test("^(ubuntu|windows|macos)-")))] | length)"' -r 2>/dev/null
  rm -rf "$d"
}

idle_with() {  # <label>: online runners carrying it that are not busy
  gh_api GET "/actions/runners?per_page=100" 2>/dev/null | jq --arg l "$1" '
    [.runners[] | select(.status == "online" and (.busy | not) and any(.labels[]; .name == $l))] | length' 2>/dev/null
}

main() {  # the real entrypoint: scripts/light-placement.test.sh sources this file and calls it, gh_api overridden
  local n ql qh
  if is_release && [ "$(online_with "$RELEASE_POOL")" -gt 0 ] 2>/dev/null; then echo "$RELEASE_POOL"; return; fi
  n=$(online_with "$POOL")
  [[ $n =~ ^[0-9]+$ ]] || n=0
  [ "$n" -gt 0 ] || { echo ""; return; }
  # 10/12: queued_counts costs up to 2 + MAX_RUNS REST calls per CI run on the shared quota of
  # RUNNER_ADMIN_TOKEN. An idle online light runner means the light queue is empty in practice
  # (it takes the next job at once), so the comparison would pick the pool anyway: skip it.
  [ "$(idle_with "$POOL")" -gt 0 ] 2>/dev/null && { echo "$POOL"; return; }
  read -r ql qh <<<"$(queued_counts)"
  [[ $ql =~ ^[0-9]+$ && $qh =~ ^[0-9]+$ ]] || { echo "$POOL"; return; }  # API trouble: the old rule
  # ql/n <= qh/HOSTED_SLOTS, in integers
  if [ $((ql * HOSTED_SLOTS)) -le $((qh * n)) ]; then echo "$POOL"; else echo ""; fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main
fi
