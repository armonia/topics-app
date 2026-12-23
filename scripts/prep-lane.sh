#!/usr/bin/env bash
# The lane of `prepare-e2e`, checked right before the job exists: a self-hosted lane with no
# runner online and idle for LANE_WAIT_S seconds sends it to GitHub.
#
#   prep-lane.sh '<placement JSON>'      prints the map, with "prep": "ubuntu-24.04" when the lane is closed
#
# WHY (review of card ba91c2b0, 17/12/2026): every e2e shard needs `prepare-e2e`, and so does
# `verdict`, the one check the merge queue reads. The shards and the light jobs leave a lane the
# ci-governor keeps paused (scripts/e2e-lane.sh, scripts/light-lane.sh), but `prepare-e2e` went
# on `<booking>-prep` (or the booking label `bundle`) with no such check: queued there while the
# governor holds the node over its load cap, it would hold the shards and the verdict for the
# whole pause, the same 45 minutes of 05:47-06:35Z. A job's `runs-on` is fixed when the job is
# created, and `prepare-e2e` is created as soon as `e2e placement` ends: so the check is the last
# step of `e2e placement` (hcloud-runner.yml), on the label ci.yml gives the job (`prep`, else
# `bundle`). Same rule as the other two lanes: OPEN when a runner with the label is online and
# idle (a paused Listener reads as offline, a busy runner is a queue of unknown length); closed
# for LANE_WAIT_S, the map says "prep": "ubuntu-24.04" and ci.yml's `.prep || .bundle` reads it.
# A `-prep` booking of the permanent node left unused is given back at once.
#
# Fails open to the map as it was: an unreadable runner list keeps it (it was just read by the
# booking), and hcloud-runner.yml keeps the booking's map when this step fails or times out.
#
# Env: GH_TOKEN (runners: repository admin), GITHUB_REPOSITORY. Knobs: LANE_WAIT_S (90), POLL_S (10).
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# lane_state, gh_api, now, pause: the same rule as the light jobs.
source "$here/light-lane.sh"
GITHUB_FALLBACK=${GITHUB_FALLBACK:-ubuntu-24.04}
release_booking() { bash "$here/ci-permanent-reserve.sh" release "$1"; }

prep_main() {
  local map=${1:-} lane t0 st
  jq -e 'type == "object"' <<<"$map" >/dev/null 2>&1 || { echo "$map"; return 0; }
  lane=$(jq -r '.prep // .bundle // ""' <<<"$map")
  # GitHub already (no prep runner, nothing booked): nothing to check.
  [ -n "$lane" ] && [ "$lane" != "$GITHUB_FALLBACK" ] || { echo "$map"; return 0; }
  t0=$(now)
  while :; do
    lane_state "$lane"; st=$?
    case $st in
      0) echo "prep lane: $lane open (a runner is online and idle)" >&2; echo "$map"; return 0 ;;
      2) echo "prep lane: runners unreadable, $lane kept" >&2; echo "$map"; return 0 ;;
    esac
    [ $(( $(now) - t0 )) -lt "$LANE_WAIT_S" ] || break
    pause "$POLL_S"
  done
  echo "::warning title=prep lane paused::no runner of $lane online and idle for ${LANE_WAIT_S}s (ci-governor pause or node down): prepare-e2e goes to GitHub" >&2
  # Only a `-prep` booking of the permanent node: the booking label itself still has the shards
  # and client-bundle, which `e2e lane check` looks at again before they exist.
  case $lane in pn-*-prep) release_booking "$lane" >&2 || true ;; esac
  jq -c --arg gh "$GITHUB_FALLBACK" '. + {prep: $gh}' <<<"$map"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  prep_main "$@"
fi
