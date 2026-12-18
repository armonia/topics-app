#!/usr/bin/env bash
# Book runners of the permanent node (topics-permanent-node) for one CI run, and give them back.
#
#   ci-permanent-reserve.sh reserve <pool label> <how many> <run label>   prints how many it got
#   ci-permanent-reserve.sh release <run label>
#   ci-permanent-reserve.sh release-run <run id> <attempt>   pn-<run>-<attempt>, its -prep and the PC's idle pc-<run>-*
#
# The runners there are persistent and shared by every run. A run takes a runner by
# adding its own label to it (`pn-<run>-<attempt>`), and its shards target that label
# only, so a shard never waits for a runner another run is using: what is not booked
# goes to GitHub at once.
#
# Two runs can book at the same moment. The rule that keeps one runner from serving two:
# after adding its label a run waits, reads again, and keeps the runner only if its
# label is the ONLY booking on it; otherwise it takes its label back. If both added
# before either read, both give it up (the shard goes to GitHub, nothing hangs); if one
# read first, it sees only itself and keeps it, and the later one sees two and yields.
#
# A booking whose run is over (cancelled before `release`, a dead job) is dropped by the
# next `reserve`, so a runner is never held by a run that no longer exists.
#
# Why there is no per-run quota and no second pool (card 5d825e61, measured on the node,
# 16 vCPU, ci.slice MemoryMax 26 GB): one e2e run on the 4 shard runners averages ~12 cores
# (peak ~15.5) and ~7.6 GB of anonymous RAM. It is CPU bound, so two runs side by side
# would each lose far more than 30%, and a fixed 2+2 split makes the common case (one run)
# slower and pushes its other shards to the saturated GitHub queue. Parallel runs need a
# bigger node, not a different split: the first run takes the free runners, a second one
# takes what is left, the rest goes to GitHub.
# Needs GH_TOKEN (repository admin, to edit runner labels) and GITHUB_REPOSITORY.
set -uo pipefail

PREFIX=pn-
SETTLE_S=${PERMANENT_SETTLE_S:-4}
# A prepare-e2e job queued this long on its booked runner gets a push; if it still does not
# start after PUSH_WAIT_S, and has waited PREP_STUCK_S in all, the runner is quarantined.
# Cause measured 20/11 (card 698fd926): the runner's broker session never got the
# ForceTokenRefreshMessage that reloads its labels, so it was never offered the job carrying
# the booking label although it was online and idle. Rewriting its labels sends the message.
PREP_PUSH_S=${PERMANENT_PREP_PUSH_S:-120}
PUSH_WAIT_S=${PERMANENT_PUSH_WAIT_S:-90}
PUSH_POLL_S=${PERMANENT_PUSH_POLL_S:-5}
PREP_STUCK_S=${PERMANENT_PREP_STUCK_S:-300}
PREP_POOL=permanent-prep
# A quarantined runner rejoins the prep pool by itself after this long (card 06e7894c): it is
# the only prep runner, so a quarantine nobody lifts would switch the whole pool off.
QUARANTINE_S=${PERMANENT_QUARANTINE_S:-1800}
QUARANTINE_PREFIX=prep-quarantine-
RERUN_WAIT_TRIES=${PERMANENT_RERUN_WAIT_TRIES:-12}

gh_api() {  # <method> <path> [json body]: the GitHub REST API, overridden by the test
  local m=$1 p=$2
  if [ $# -ge 3 ]; then
    curl -fsS -X "$m" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/$GITHUB_REPOSITORY$p" -d "$3"
  else
    curl -fsS -X "$m" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/$GITHUB_REPOSITORY$p"
  fi
}

runners() { gh_api GET "/actions/runners?per_page=100"; }

bookings_of() {  # <runners json> <runner id>: the pn- labels on that runner
  jq -r --argjson id "$2" --arg p "$PREFIX" '.runners[] | select(.id == $id) | .labels[].name | select(startswith($p))' <<<"$1"
}

# A booked runner must not take release-lane jobs (ci.yml, light-placement.sh target
# `permanent-release`) nor the light jobs sent to the node when the hosted cap is full
# (`permanent-overflow`, light-placement.sh, 10/12): one could start between the booking and
# the shard's arrival and the shard would wait behind it. So booking lifts each of these
# labels and leaves its marker (<label>-held), and the last booking to go puts it back, only
# on runners that had it.
RELEASE_LABEL=permanent-release
RELEASE_HELD=permanent-release-held
# Only the overflow pool is lifted. The release lane is never lifted: its own placement job runs on
# `permanent-release` (ci.yml) with no fallback, so a lane with every runner held strands every
# release PR (10/12: 2 h 37). A release job that slips onto a booked runner costs the shard the
# few minutes of a light job; an empty lane costs everything.
HELD_LABELS=${HELD_LABELS:-"permanent-overflow permanent-light"}  # each one gets the marker <label>-held

hold_release() {  # <runners json> <runner id>: marker first, so a crash never loses the label
  # Only a runner that carries both the label and a booking: callers pass a
  # snapshot read after their own booking, so a concurrent restore_release that put the
  # label back in between is caught by the next read (see reserve and push_prep).
  local l
  for l in $HELD_LABELS; do
    jq -e --argjson id "$2" --arg l "$l" --arg p "$PREFIX" '.runners[] | select(.id == $id)
      | any(.labels[]; .name == $l) and any(.labels[]; .name | startswith($p))' <<<"$1" >/dev/null 2>&1 || continue
    gh_api POST "/actions/runners/$2/labels" "{\"labels\":[\"$l-held\"]}" >/dev/null 2>&1 || true
    gh_api DELETE "/actions/runners/$2/labels/$l" >/dev/null 2>&1 || true
  done
  return 0
}

restore_release() {  # <runner id>: give the held labels back once no booking is left
  local all l
  all=$(runners) || return 0
  # Every marker on the runner, not only today's HELD_LABELS: a label no longer lifted
  # (permanent-release, 10/12) still gets back what an older version took.
  for l in $(jq -r --argjson id "$1" '.runners[] | select(.id == $id) | .labels[].name | select(endswith("-held")) | sub("-held$"; "")' <<<"$all"); do
    jq -e --argjson id "$1" --arg h "$l-held" --arg p "$PREFIX" '.runners[] | select(.id == $id)
      | any(.labels[]; .name == $h) and all(.labels[]; .name | startswith($p) | not)' <<<"$all" >/dev/null 2>&1 || continue
    # The marker goes only once the label is back: a failed POST must not lose both.
    gh_api POST "/actions/runners/$1/labels" "{\"labels\":[\"$l\"]}" >/dev/null 2>&1 &&
      gh_api DELETE "/actions/runners/$1/labels/$l-held" >/dev/null 2>&1
  done
  return 0
}

# Orphan markers: <label>-held on a runner with no pn- booking left. restore_release gives
# up when its own read of the runners fails (`all=$(runners) || return 0`), and by then
# unbook has already dropped the booking, so nobody ever looked again: on 10/12 runners
# 1-4 stayed out of the release lane for good while the REST quota was low. Every sweep
# (drop_stale) heals them.
# The snapshot only says WHERE to look: it can be seconds old, and a run that booked the
# runner since then finds no label to lift (only the marker), so writing from the snapshot
# would leave a booked runner in the release lane with no marker, for good. So, per orphan:
# read that runner again and write only if it still has the marker and no booking; give the
# label back, drop the marker, then read once more. A booking that landed before that read
# is caught here (hold it again); one that lands after it sees the label on its own
# post-SETTLE read and holds it itself. If that read fails, go back to marker-only: the next
# sweep retries. Cost: 0 calls with no orphans, 1 GET per marker found, 2 more to fix it.
heal_orphans() {  # <runners json>
  local id l one
  jq -r --arg p "$PREFIX" '.runners[] | select(.name | startswith("topics-permanent-node-"))
    | select(all(.labels[]; .name | startswith($p) | not))
    | .id as $id | .labels[].name | select(endswith("-held")) | "\($id) \(.)"' <<<"$1" |
    while read -r id l; do
      l=${l%-held}
      # Any marker, not only today's HELD_LABELS: permanent-release is no longer lifted (10/12),
      # but markers an older version left must still give it back.
      one=$(gh_api GET "/actions/runners/$id" 2>/dev/null) || continue
      jq -e --arg h "$l-held" --arg p "$PREFIX" 'any(.labels[]; .name == $h)
        and all(.labels[]; .name | startswith($p) | not)' <<<"$one" >/dev/null 2>&1 || continue
      # The marker goes only once the label is back: a failed POST must not lose both.
      gh_api POST "/actions/runners/$id/labels" "{\"labels\":[\"$l\"]}" >/dev/null 2>&1 || continue
      gh_api DELETE "/actions/runners/$id/labels/$l-held" >/dev/null 2>&1 || continue
      if one=$(gh_api GET "/actions/runners/$id" 2>/dev/null) &&
          jq -e --arg p "$PREFIX" 'all(.labels[]; .name | startswith($p) | not)' <<<"$one" >/dev/null 2>&1; then
        echo "::warning::runner $id: orphan marker $l-held (no booking), $l given back" >&2
      else  # booked meanwhile, or unknown: marker first, then the label off again
        gh_api POST "/actions/runners/$id/labels" "{\"labels\":[\"$l-held\"]}" >/dev/null 2>&1 &&
          gh_api DELETE "/actions/runners/$id/labels/$l" >/dev/null 2>&1
      fi
    done
  return 0
}

unbook() {  # <runner id> <label> [runners json]: every path that drops a pn- label comes here
  gh_api DELETE "/actions/runners/$1/labels/$2" >/dev/null 2>&1 || true
  # With a snapshot, a runner without the RELEASE_HELD marker has nothing to restore: skip the
  # extra read of the runners (one per label otherwise, on the shared quota). A marker added
  # after the snapshot belongs to a newer booking, whose own release restores it.
  if [ -n "${3:-}" ] && ! jq -e --argjson id "$1" --arg h "$RELEASE_HELD" \
      '.runners[] | select(.id == $id) | any(.labels[]; .name == $h)' <<<"$3" >/dev/null 2>&1; then
    return 0
  fi
  [[ $2 == "$PREFIX"* ]] && restore_release "$1"
  return 0
}

drop_stale() {  # bookings of runs that are over
  local all=$1 id lab run
  heal_orphans "$all"
  jq -r --arg p "$PREFIX" '.runners[] | .id as $id | .labels[].name | select(startswith($p)) | "\($id) \(.)"' <<<"$all" |
    while read -r id lab; do
      run=${lab#"$PREFIX"}; run=${run%%-*}
      [[ $run =~ ^[0-9]+$ ]] || continue
      if [[ $lab == *-prep ]] && prep_queued_over "$run" "$lab" "$PREP_PUSH_S" && ! push_prep "$run" "$id" "$lab" \
          && prep_queued_over "$run" "$lab" "$PREP_STUCK_S"; then
        # The push did not start it. Hand every runner of the run back, take the runner that
        # did not serve the prep out of the prep pool for QUARANTINE_S (its label carries the start time, and the
        # first reserve after that puts it back), then cancel the run and start it again so it places itself anew.
        unbook "$id" "$lab"
        for sid in $(jq -r --arg l "${lab%-prep}" '.runners[] | select(any(.labels[]; .name == $l)) | .id' <<<"$all"); do
          unbook "$sid" "${lab%-prep}"
        done
        unbook "$id" "$PREP_POOL"
        gh_api POST "/actions/runners/$id/labels" "{\"labels\":[\"$QUARANTINE_PREFIX$(date +%s)\"]}" >/dev/null 2>&1 || true
        echo "::warning::runner $id removed from the $PREP_POOL pool for ${QUARANTINE_S}s: prep of run $run queued over ${PREP_STUCK_S}s on it; run $run cancelled and rerun" >&2
        restart_run "$run"
      elif [ "$(gh_api GET "/actions/runs/$run" | jq -r '.status // empty' 2>/dev/null)" = completed ] || run_done_with "$run" "$lab"; then
        unbook "$id" "$lab" "$all"
      fi
    done
}

# Put runners whose quarantine has run out back into the prep pool. The pool label goes
# back first, so a crash between the two calls never strands the runner outside it.
rejoin_quarantined() {  # <runners json>
  local id lab
  jq -r --arg p "$QUARANTINE_PREFIX" '.runners[] | .id as $id | .labels[].name | select(startswith($p)) | "\($id) \(.)"' <<<"$1" |
    while read -r id lab; do
      [[ ${lab#"$QUARANTINE_PREFIX"} =~ ^[0-9]+$ ]] || continue
      [ $(($(date +%s) - ${lab#"$QUARANTINE_PREFIX"})) -ge "$QUARANTINE_S" ] || continue
      gh_api POST "/actions/runners/$id/labels" "{\"labels\":[\"$PREP_POOL\"]}" >/dev/null 2>&1 || true
      unbook "$id" "$lab"
      echo "::warning::runner $id back in the $PREP_POOL pool after ${QUARANTINE_S}s of quarantine" >&2
    done
}

# Cancel a run and start it again, so its PR is not left with a cancelled CI. A rerun is
# refused while the run is still winding down, hence the wait for it to complete.
restart_run() {  # <run id>
  local i
  gh_api POST "/actions/runs/$1/cancel" >/dev/null 2>&1 || true
  for i in $(seq 1 "$RERUN_WAIT_TRIES"); do
    [ "$(gh_api GET "/actions/runs/$1" 2>/dev/null | jq -r '.status // empty')" = completed ] && break
    sleep 5
  done
  gh_api POST "/actions/runs/$1/rerun" >/dev/null 2>&1 || true
}

# Take the prep label off the runner and put it back: the label write makes the broker send
# the runner a ForceTokenRefreshMessage, so it reloads its labels and is offered the job.
# Waits up to PUSH_WAIT_S; succeeds when the prep job is no longer queued.
push_prep() {  # <run id> <runner id> <prep label>
  local waited=0 all
  # Direct DELETE/POST, not unbook: unbook would see no booking left and put the runner
  # back in the release lane while it is still booked for the prep.
  gh_api DELETE "/actions/runners/$2/labels/$3" >/dev/null 2>&1 || true
  gh_api POST "/actions/runners/$2/labels" "{\"labels\":[\"$3\"]}" >/dev/null 2>&1 || true
  # A concurrent restore_release could still slip in between the two calls.
  all=$(runners) && hold_release "$all" "$2"
  echo "::warning::prep of run $1 queued over ${PREP_PUSH_S}s on runner $2: label rewritten to refresh its session" >&2
  while [ "$waited" -lt "$PUSH_WAIT_S" ]; do
    sleep "$PUSH_POLL_S"; waited=$((waited + PUSH_POLL_S))
    prep_queued_over "$1" "$3" 0 || return 0
  done
  return 1
}

# True when the run's prepare-e2e job on this prep label has sat queued for more than <seconds>.
prep_queued_over() {  # <run id> <prep label> <seconds>
  gh_api GET "/actions/runs/$1/jobs?per_page=100" 2>/dev/null | jq -e --arg l "$2" --argjson max "$3" '
    any(.jobs[]?; .status == "queued" and any(.labels[]?; . == $l)
      and (now - (.created_at | fromdateiso8601)) > $max)' >/dev/null 2>&1
}

# True when the run has jobs on this exact booking label and none is still queued or
# running. The run itself stays "queued" while any other job of it waits, and would hold
# the booking behind a queue it should relieve. A run with no listed job on the label
# (not created yet) keeps its booking. Only the exact label counts: the shard runners'
# `pn-<run>-<n>` judged by the finished `-prep` job would be dropped in the seconds
# between the end of prepare-e2e and the creation of the shards, stranding them on a
# label nobody serves. A prep job that ended without success means the shards will never
# be created (skipped shards list no label), so then the shard booking is over too.
run_done_with() {  # <run id> <booking label>
  gh_api GET "/actions/runs/$1/jobs?per_page=100" 2>/dev/null | jq -e --arg l "$2" '
    [.jobs[]? | select(any(.labels[]?; . == $l))] as $j
    | [.jobs[]? | select(any(.labels[]?; . == ($l + "-prep")))] as $p
    | (($j | length) > 0 and all($j[]; .status == "completed"))
      or (($j | length) == 0 and ($p | length) > 0
          and all($p[]; .status == "completed"
               and (.conclusion | IN("failure", "cancelled", "skipped", "timed_out"))))' >/dev/null 2>&1
}

reserve() {
  local pool=$1 want=$2 mine=$3 all ids kept=0 id
  [[ $want =~ ^[0-9]+$ ]] && [ "$want" -gt 0 ] || { echo 0; return 0; }
  all=$(runners) || { echo 0; return 0; }
  drop_stale "$all"
  rejoin_quarantined "$all"
  all=$(runners) || { echo 0; return 0; }
  # Free = idle, one of ours by name (a runner registered by anybody else with
  # the same label is never booked), in the pool, booked by nobody, and online OR
  # offline while the node itself is up (some runner of ours online).
  # Why offline counts (09/12/2026): the node's ci-governor caps concurrent jobs by
  # pausing idle Listeners with SIGSTOP, and a paused Listener reads as OFFLINE here.
  # Booking only online runners meant 3 of 4 idle e2e runners were never booked and
  # every shard went to GitHub, behind the 20-hosted-job cap (69 jobs queued, the
  # node at load 4). The governor reads GitHub's queue and wakes the runner a queued
  # job's label points at, within its cap. With the whole node down nothing is online
  # and nothing is booked, so shards still go to GitHub.
  # Node over its load cap (11/12 23:17Z, merge group of #3161: load1 48-85, 4 shards booked on paused runners timed
  # out at 25 min): the governor then pauses EVERY idle runner it governs, so no idle runner of the pool is online.
  # Under the cap it keeps its free places awake. No idle online runner in the pool = book nothing, shards go to
  # GitHub (fail open towards GitHub: a wrong guess costs hosted minutes, a wrong booking costs a timed-out run).
  jq -e --arg pool "$pool" 'any(.runners[]; .status == "online" and (.busy | not)
    and (.name | startswith("topics-permanent-node-")) and any(.labels[]; .name == $pool))' <<<"$all" >/dev/null 2>&1 || {
    echo "::warning::permanent node: no idle runner of $pool online (node over its load cap or full), shards go to GitHub" >&2
    echo 0; return 0; }
  ids=$(jq -r --arg pool "$pool" --arg p "$PREFIX" --argjson n "$want" '
    (any(.runners[]; .status == "online" and (.name | startswith("topics-permanent-node-")))) as $up
    | [.runners[] | select((.status == "online" or $up) and (.busy | not) and (.name | startswith("topics-permanent-node-"))
      and any(.labels[]; .name == $pool)
      and all(.labels[]; .name | startswith($p) | not)) | .id] | sort | .[:$n][]' <<<"$all")
  [ -n "$ids" ] || { echo 0; return 0; }
  for id in $ids; do
    gh_api POST "/actions/runners/$id/labels" "{\"labels\":[\"$mine\"]}" >/dev/null 2>&1 || true
  done
  # Fresh read after booking: a restore_release racing an older snapshot could have put
  # the release label back on a runner we just booked.
  all=$(runners) && for id in $ids; do hold_release "$all" "$id"; done
  sleep "$SETTLE_S"
  all=$(runners) || { for id in $ids; do unbook "$id" "$mine"; done; echo 0; return 0; }
  for id in $ids; do
    if [ "$(bookings_of "$all" "$id" | xargs)" = "$mine" ]; then
      kept=$((kept + 1))
      # Second read after SETTLE_S: a restore_release that read before our booking and
      # wrote after the first read (or a DELETE that failed) is caught here.
      hold_release "$all" "$id"
    else
      unbook "$id" "$mine"
    fi
  done
  echo "$kept"
}

release() {
  local mine=$1 all
  all=$(runners) || return 0
  jq -r --arg l "$mine" '.runners[] | select(any(.labels[]; .name == $l)) | .id' <<<"$all" |
    while read -r id; do unbook "$id" "$mine"; done
  all=$(runners) && heal_orphans "$all"
  return 0
}

# Everything a finished run held, from ONE read of the runners (10/12: it was three GETs per run,
# ~80-160 calls/h on the shared quota): its permanent-node bookings, its prep booking, and the
# PC's runners named pc-<run>-* that took no shard (removed), plus what finished runs evicted from
# the release queue left behind (#2927). An API hiccup is left to the sweeper.
release_run() {  # <run id> <attempt>
  local lab="$PREFIX$1-$2" all id l
  all=$(runners) || { echo "::warning::runners not read: the sweeper releases run $1" >&2; return 0; }
  jq -r --arg a "$lab" --arg b "$lab-prep" '.runners[] | .id as $id | .labels[].name | select(. == $a or . == $b) | "\($id) \(.)"' <<<"$all" |
    while read -r id l; do unbook "$id" "$l" "$all"; done
  # Bookings of runs whose own release was evicted by the concurrency queue (#2927), from the
  # same read, without this run's labels just dropped.
  drop_stale "$(jq --arg a "$lab" --arg b "$lab-prep" '.runners[].labels |= map(select(.name != $a and .name != $b))' <<<"$all")"
  # The PC's idle runners of this run and of any other finished run (#2927): one GET per other run.
  local run st
  jq -r '.runners[] | select((.name | test("^pc-[0-9]+-")) and (.busy | not)) | "\(.name | split("-")[1]) \(.id)"' <<<"$all" | sort -n |
    while read -r run id; do
      if [ "$run" = "$1" ]; then st=completed
      elif [ "$run" != "${seen:-}" ]; then st=$(gh_api GET "/actions/runs/$run" 2>/dev/null | jq -r '.status // empty' 2>/dev/null); fi
      seen=$run
      [ "$st" = completed ] || continue
      gh_api DELETE "/actions/runners/$id" >/dev/null 2>&1 && echo "removed runner $id"
    done
  return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    reserve) reserve "${2:?pool}" "${3:?how many}" "${4:?run label}" ;;
    release) release "${2:?run label}" ;;
    release-run) release_run "${2:?run id}" "${3:?attempt}" ;;
    *) echo "uso: $0 reserve <pool> <n> <run label> | release <run label>" >&2; exit 2 ;;
  esac
fi
