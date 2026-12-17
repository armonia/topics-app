#!/usr/bin/env bash
# The e2e shard map, checked again right before the shards are created: a booked lane the
# ci-governor has paused since `e2e placement` booked it falls back to GitHub.
#
#   e2e-lane.sh '<placement JSON>' <booking label>      prints the map the shards must use
#
# WHY (17/12/2026, 05:47-06:35Z, card ba91c2b0): the governor paused the runners of the
# permanent node (load 27 over a cap of 16), as designed. But the shards of the merge groups
# had been sent to the node's booking label `pn-<run>-<attempt>` by `e2e placement`, which
# decides ONCE, at the start of the run, minutes before the shards exist. A job's `runs-on`
# is fixed when the job is created, and a job queued on a label whose runners are paused just
# waits: the merge queue merged nothing for ~45 minutes.
#
# So the map is read again at the last moment it can still change: when `prepare-e2e` and
# `client-bundle` are over (the shards need both, so they are created right after). The
# lane is OPEN when a booked runner is online and idle: the governor keeps the runners it
# admits awake, and a paused Listener reads as offline (ci-permanent-reserve.sh has the
# measurements). A lane that stays closed for LANE_WAIT_S seconds is dropped: every shard of
# the booking label leaves the map (a shard missing from the map runs on ubuntu-24.04, see
# ci.yml) and the booking is given back when no job of the run is left on it.
#
# Fails open in both directions that cost nothing: anything unreadable leaves the map as it
# was (the old behaviour), and the job running this continues on error (ci.yml), so its
# empty output also means "the map of `e2e placement`".
#
# Env: GH_TOKEN (runners: repository admin), JOBS_TOKEN (this run's jobs, github.token is
# enough; GH_TOKEN when unset), GITHUB_REPOSITORY, RUN_ID, RUN_ATTEMPT.
# Knobs: LANE_WAIT_S (90), POLL_S (10), WAIT_JOBS_S (1500: how long to wait for the jobs the
# shards need), WAIT_JOBS (the job names, "prepare-e2e client-bundle").
set -uo pipefail

LANE_WAIT_S=${LANE_WAIT_S:-90}
POLL_S=${POLL_S:-10}
WAIT_JOBS_S=${WAIT_JOBS_S:-1500}
WAIT_JOBS=${WAIT_JOBS:-"prepare-e2e client-bundle"}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

gh_api() {  # <method> <path in this repo> [token]: the GitHub REST API, overridden by the test
  curl -fsS -X "$1" -H "Authorization: Bearer ${3:-$GH_TOKEN}" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY$2"
}
now() { date +%s; }
pause() { sleep "$1"; }
release_booking() { bash "$here/ci-permanent-reserve.sh" release "$1"; }

run_jobs() { gh_api GET "/actions/runs/$RUN_ID/attempts/${RUN_ATTEMPT:-1}/jobs?per_page=100" "${JOBS_TOKEN:-$GH_TOKEN}"; }

# True when every job the shards need is over, or is not part of this run (skipped jobs are
# listed as completed; a job never created is not listed at all and waits for nothing). The
# first one must be listed: it is created with this job, so an empty list is a read too early.
needs_done() {  # <jobs json>
  local name first=${WAIT_JOBS%% *}
  jq -e --arg n "$first" 'any(.jobs[]?; .name == $n)' <<<"$1" >/dev/null 2>&1 || return 1
  for name in $WAIT_JOBS; do
    jq -e --arg n "$name" '[.jobs[]? | select(.name == $n)] | all(.status == "completed")' <<<"$1" >/dev/null 2>&1 || return 1
  done
}

# 0 open (a runner with the label is online and idle), 1 closed, 2 unknown (API error).
lane_state() {  # <booking label>
  local all
  all=$(gh_api GET "/actions/runners?per_page=100") || return 2
  jq -e --arg l "$1" 'any(.runners[]; .status == "online" and (.busy | not) and any(.labels[]; .name == $l))' \
    <<<"$all" >/dev/null 2>&1 && return 0
  jq -e '.runners | type == "array"' <<<"$all" >/dev/null 2>&1 || return 2
  return 1
}

main() {
  local map=${1:-} hz=${2:-} jobs t0 st
  jq -e 'type == "object"' <<<"$map" >/dev/null 2>&1 || { echo ""; return 0; }
  # Nothing of the map on the booking label: nothing to check.
  if [ -z "$hz" ] || ! jq -e --arg l "$hz" 'any(to_entries[]; (.key | test("^s[0-9]+$")) and .value == $l)' <<<"$map" >/dev/null; then
    echo "$map"; return 0
  fi
  t0=$(now)
  while :; do
    jobs=$(run_jobs 2>/dev/null) && needs_done "$jobs" && break
    [ $(( $(now) - t0 )) -lt "$WAIT_JOBS_S" ] || { echo "lane: jobs the shards need not over after ${WAIT_JOBS_S}s, checking the lane anyway" >&2; break; }
    pause "$POLL_S"
  done
  t0=$(now)
  while :; do
    lane_state "$hz"; st=$?
    case $st in
      0) echo "lane: $hz open (a booked runner is online and idle), map unchanged" >&2; echo "$map"; return 0 ;;
      2) echo "lane: runners unreadable, map unchanged" >&2; echo "$map"; return 0 ;;
    esac
    [ $(( $(now) - t0 )) -lt "$LANE_WAIT_S" ] || break
    pause "$POLL_S"
  done
  echo "::warning title=e2e lane paused::no runner of $hz online and idle for ${LANE_WAIT_S}s (ci-governor pause or node down): its shards go to GitHub" >&2
  # The booking goes back only when no job of this run is still on it (a queued or running
  # client-bundle, or prepare-e2e on the booked runners, would be stranded on a label nobody serves).
  jobs=$(run_jobs 2>/dev/null) || jobs=""
  if [ -n "$jobs" ] && ! jq -e --arg l "$hz" 'any(.jobs[]?; .status != "completed" and any(.labels[]?; . == $l))' <<<"$jobs" >/dev/null 2>&1; then
    release_booking "$hz" >&2 || true
  fi
  jq -c --arg l "$hz" 'with_entries(select(((.key | test("^s[0-9]+$")) and .value == $l) | not))' <<<"$map"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
