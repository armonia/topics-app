#!/usr/bin/env bash
# The label of the light Linux jobs, checked once more before they exist: a merge group sent to a
# self-hosted label with no free runner falls back to GitHub after LANE_WAIT_S seconds.
#
#   light-lane.sh <label>        prints the label to use: the same one, or nothing for GitHub
#
# WHY (17/12/2026, 08:10-09:10Z, card ba91c2b0): scripts/light-placement.sh decides ONCE, and
# a job's `runs-on` never changes after the job is created. Merge group run 50007438443 (#3848)
# read `light=11/4 hosted=2 overflow-queued=1 hosted-running=33`, so the rule "a paused overflow
# runner counts as free" sent its light jobs to `permanent-overflow`. The ci-governor kept those
# runners paused (load over its cap): a paused runner is woken only for a queued job when the
# load allows it, so `changes` waited 12 minutes and unit 0-3, gates, gates-2 and process-groups
# were still queued an hour later, with only 2 hosted jobs queued on GitHub. Same for #3835
# (run 50007175162). The queue merged nothing meanwhile.
#
# So for a merge group the chosen lane must have a runner ONLINE AND IDLE: the governor keeps the
# runners it admits awake, and a paused Listener reads as offline (ci-permanent-reserve.sh has
# the measurements). Busy counts as closed, like scripts/e2e-lane.sh: a busy runner of a
# governed node is a queue of unknown length. Closed for LANE_WAIT_S seconds: GitHub. The wait
# is spent inside `light job placement`, right before `changes` and `growth` are created, so an
# open lane costs one API call and a closed one at most LANE_WAIT_S.
#
# Fails open to what light-placement.sh said: an unreadable runner list keeps the label (that
# list was just read by the placement), and ci.yml keeps the placement's label when this step
# fails or times out.
#
# The merge lane (18/12/2026): MERGE_POOL is reserved to merge groups (scripts/light-placement.sh), so a BUSY runner of
# it holds only merge group jobs, a short queue of the work main waits for: online counts as open there, busy or not.
# Paused (offline) still counts as closed, as for every other label.
#
# Env: GH_TOKEN (runners: repository admin), GITHUB_REPOSITORY, MERGE_POOL (permanent-merge; empty: no merge lane).
# Knobs: LANE_WAIT_S (90), POLL_S (10).
set -uo pipefail

LANE_WAIT_S=${LANE_WAIT_S:-90}
POLL_S=${POLL_S:-10}
MERGE_POOL=${MERGE_POOL-permanent-merge}

gh_api() {  # <method> <path in this repo>: the GitHub REST API, overridden by the test
  curl -fsS -X "$1" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY$2"
}
now() { date +%s; }
pause() { sleep "$1"; }

# 0 open (a runner with the label is online and idle), 1 closed, 2 unknown (API error).
lane_state() {  # <label>
  local all reserved=false
  all=$(gh_api GET "/actions/runners?per_page=100") || return 2
  jq -e '.runners | type == "array"' <<<"$all" >/dev/null 2>&1 || return 2
  [ -n "$MERGE_POOL" ] && [ "$1" = "$MERGE_POOL" ] && reserved=true
  jq -e --arg l "$1" --argjson reserved "$reserved" \
    'any(.runners[]; .status == "online" and ($reserved or (.busy | not)) and any(.labels[]; .name == $l))' \
    <<<"$all" >/dev/null 2>&1 && return 0
  return 1
}

main() {
  local label=${1:-} t0 st
  # GitHub already: nothing to check.
  [ -n "$label" ] || { echo ""; return 0; }
  t0=$(now)
  while :; do
    lane_state "$label"; st=$?
    case $st in
      0) echo "light lane: $label open (a runner is online and idle, or online in the merge lane)" >&2; echo "$label"; return 0 ;;
      2) echo "light lane: runners unreadable, $label kept" >&2; echo "$label"; return 0 ;;
    esac
    [ $(( $(now) - t0 )) -lt "$LANE_WAIT_S" ] || break
    pause "$POLL_S"
  done
  echo "::warning title=light lane paused::no runner of $label online and idle for ${LANE_WAIT_S}s (ci-governor pause or node down): the light jobs go to GitHub" >&2
  echo ""
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
