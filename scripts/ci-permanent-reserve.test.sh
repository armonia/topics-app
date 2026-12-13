#!/usr/bin/env bash
# Bar of scripts/ci-permanent-reserve.sh. Exit 0 = every case holds.
# @covers GATE-31, GATE-38
# A fake GitHub API (a JSON file under a lock) plays the runners; no network.
# The failure it guards: one runner booked by two runs (a shard waits in the
# queue behind another run) or a booking that outlives its run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
export STATE="$tmp/state.json" PERMANENT_SETTLE_S=1 PERMANENT_PUSH_WAIT_S=2 PERMANENT_PUSH_POLL_S=1
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got $2 want $3"; fail=1; fi; }

# Fake gh_api: GET runners / runs, POST and DELETE labels, on $STATE under a mkdir lock (macOS has no flock).
cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/ci-permanent-reserve.sh"
gh_api() {
  local m=$1 p=$2 body=${3:-}
  until mkdir "$STATE.lock" 2>/dev/null; do sleep 0.05; done
  echo "$m $p" >> "$STATE.calls"
  (
    case "$m $p" in
      "GET /actions/runners?"*) jq '{runners}' "$STATE" ;;
      "GET /actions/runners/"*) jq --argjson id "${p##*/}" '.runners[] | select(.id == $id)' "$STATE" ;;
      "GET /actions/runs/"*/jobs*) jq --arg r "$(basename "$(dirname "${p%%\?*}")")" '{jobs: (.jobs[$r] // [])}' "$STATE" ;;
      "GET /actions/runs/"*) jq --arg r "${p##*/}" '{status: (.runs[$r] // "in_progress")}' "$STATE" ;;
      "POST /actions/runs/"*/cancel)
        jq --arg r "$(basename "$(dirname "$p")")" '.runs[$r] = "completed"' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE" ;;
      "POST /actions/runs/"*/rerun)
        jq --arg r "$(basename "$(dirname "$p")")" '.reruns += [$r]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE" ;;
      "POST /actions/runners/"*/labels)
        id=${p#/actions/runners/}; id=${id%/labels}
        l=$(jq -r '.labels[0]' <<<"$body")
        jq --argjson id "$id" --arg l "$l" '(.runners[] | select(.id == $id) | .labels) += [{name: $l}]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
        # PUSH_WORKS: rewriting a prep label wakes the runner, so its queued prep job starts
        if [ -n "${PUSH_WORKS:-}" ] && [[ $l == pn-*-prep ]]; then
          jq --arg l "$l" '.jobs |= map_values(map(if (.labels | index($l)) then .status = "in_progress" else . end))' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
        fi
        # INJECT: another run books the same runner in the same instant
        if [ -n "${INJECT:-}" ]; then
          jq --argjson id "$id" --arg l "$INJECT" '(.runners[] | select(.id == $id) | .labels) += [{name: $l}]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
        fi ;;
      "DELETE /actions/runners/"*/labels/*)
        id=${p#/actions/runners/}; id=${id%%/*}; l=${p##*/}
        jq --argjson id "$id" --arg l "$l" '(.runners[] | select(.id == $id) | .labels) |= map(select(.name != $l))' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE" ;;
      "DELETE /actions/runners/"*)
        jq --argjson id "${p##*/}" '.runners |= map(select(.id != $id))' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE" ;;
    esac
  )
  rmdir "$STATE.lock"
}
EOS
export HERE=$here
run() { bash -c "source '$tmp/fake.sh'; $*"; }

seed() {  # <runners spec: "id:status:busy:label ..."> [runs json]
  local js='[]' id st b l
  for r in $1; do
    IFS=: read -r id st b l <<<"$r"
    js=$(jq --argjson id "$id" --arg st "$st" --argjson b "$b" --arg l "$l" \
      '. + [{id: $id, name: "topics-permanent-node-\($id)", status: $st, busy: $b, labels: ([$l] | map({name: .}))}]' <<<"$js")
  done
  jq -n --argjson r "$js" --argjson runs "${2:-{\}}" '{runners: $r, runs: $runs, reruns: [], jobs: ($ENV.JOBS // "{}" | fromjson)}' > "$STATE"
}
booked() { jq -r --arg l "$1" '[.runners[] | select(any(.labels[]; .name == $l))] | length' "$STATE"; }
double() { jq '[.runners[] | select([.labels[].name | select(startswith("pn-"))] | length > 1)] | length' "$STATE"; }

FOUR="1:online:false:permanent 2:online:false:permanent 3:online:false:permanent 4:online:false:permanent"

seed "$FOUR"
ok "four free, eight wanted: four booked" "$(run reserve permanent 8 pn-100-1)" 4
ok "a second run finds none: its shards go to GitHub" "$(run reserve permanent 8 pn-101-1)" 0
ok "the second run left no label behind" "$(booked pn-101-1)" 0
run release pn-100-1
ok "release frees all four" "$(booked pn-100-1)" 0
ok "freed runners serve the next run" "$(run reserve permanent 3 pn-102-1)" 3

seed "1:online:true:permanent 2:offline:false:permanent 3:online:false:permanent-prep 4:online:false:permanent"
ok "busy and other pools are skipped, a paused (offline) one on a live node is booked" "$(run reserve permanent 4 pn-103-1)" 2
ok "the prep pool books its own runner" "$(run reserve permanent-prep 1 pn-103-1-prep)" 1

# 11/12 23:17Z, merge group of #3161: the node over its load cap, the governor paused all four idle shard runners
# (offline, not busy) while busy runners kept the node "up". Booking them meant four shards timed out at 25 min.
seed "1:offline:false:permanent 2:offline:false:permanent 3:offline:false:permanent 4:offline:false:permanent 5:online:true:permanent-light 6:online:false:permanent-prep"
ok "node over its load cap (every idle shard runner paused): nothing booked, shards go to GitHub" "$(run reserve permanent 4 pn-105-1)" 0
ok "the overloaded node keeps no booking label" "$(booked pn-105-1)" 0
# Verifier C 12/12 (c2): a BUSY online runner of the pool is not an idle one; the node is over its cap, book nothing
seed "1:online:true:permanent 2:offline:false:permanent 3:offline:false:permanent"
ok "only a busy runner of the pool online: nothing booked, shards go to GitHub" "$(run reserve permanent 2 pn-107-1)" 0
seed "1:offline:false:permanent 2:offline:false:permanent 3:offline:false:permanent 4:online:false:permanent"
ok "under the cap (one idle shard runner awake) the paused ones are booked too" "$(run reserve permanent 4 pn-106-1)" 4

# Verifier 12/12 (GATE-38): runners 1 and 2 carry permanent-light and woke for light jobs, so they are busy when a merge
# group arrives. Runners 3 and 4 never carry it: the group still books both, and its shards stay on the node.
seed "1:online:true:permanent 2:online:true:permanent 3:online:false:permanent 4:offline:false:permanent"
ok "light jobs on runners 1 and 2, merge group arrives: runners 3 and 4 are still booked" "$(run reserve permanent 8 pn-108-1)" 2

# GATE-38: a free runner 1 or 2 booked by a merge group must drop permanent-light until the booking ends,
# otherwise a light job can start between the booking and the shard's arrival and the shard waits behind it.
seed "$FOUR"
jq '(.runners[] | select(.id <= 2) | .labels) += [{name: "permanent-light"}]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
labels_of() { jq -r --argjson id "$1" '[.runners[] | select(.id == $id) | .labels[].name] | sort | join(",")' "$STATE"; }
ok "free runners 1 and 2 carry permanent-light: all four booked" "$(run reserve permanent 4 pn-109-1)" 4
ok "...a booked light runner no longer takes light jobs" "$(labels_of 1)" "permanent,permanent-light-held,pn-109-1"
ok "...runner 3 never had the light label and gets no marker" "$(labels_of 3)" "permanent,pn-109-1"
run release pn-109-1
ok "...release gives permanent-light back to runner 1" "$(labels_of 1)" "permanent,permanent-light"
ok "...and only to the runners that had it" "$(labels_of 3)" "permanent"

seed "1:offline:false:permanent 2:offline:false:permanent 3:offline:false:permanent-prep"
ok "whole node offline: nothing booked, shards go to GitHub" "$(run reserve permanent 4 pn-104-1)" 0

seed "$FOUR" '{"200": "completed"}'
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-200-1\"]}"' >/dev/null
ok "a booking of a finished run is dropped and the runner reused" "$(run reserve permanent 4 pn-201-1)" 4
ok "the stale label is gone" "$(booked pn-200-1)" 0

# Run 600 is "queued" only because its give-back job waits on ubuntu-latest: e2e all done.
JOBS='{"600":[{"status":"completed","labels":["pn-600-1"]},{"status":"queued","labels":["ubuntu-latest"]}]}' seed "$FOUR"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-600-1\"]}"' >/dev/null
ok "booking of a queued run with every e2e job done is dropped" "$(run reserve permanent 4 pn-601-1)" 4
ok "...and its label is gone" "$(booked pn-600-1)" 0
JOBS='{"610":[{"status":"completed","labels":["pn-610-1"]},{"status":"queued","labels":["pn-610-1"]}]}' seed "$FOUR"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-610-1\"]}"' >/dev/null
ok "a run with an e2e job still queued keeps its booking" "$(run reserve permanent 4 pn-611-1)" 3
ok "...label kept" "$(booked pn-610-1)" 1
# Run 720: prepare-e2e is done, its shards are not created yet. The shard booking is
# judged by its own label only, so another run's reserve in that gap leaves it alone.
JOBS='{"720":[{"status":"completed","conclusion":"success","labels":["pn-720-1-prep"]}]}' seed "$FOUR"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-720-1\"]}"' >/dev/null
ok "the shard booking is kept while only the prep job is done" "$(run reserve permanent 4 pn-721-1)" 3
ok "...label kept" "$(booked pn-720-1)" 1
# Run 730: prepare-e2e failed, so its shards are skipped and will never run: the shard
# booking is over and the runners go to the next run.
JOBS='{"730":[{"status":"completed","conclusion":"failure","labels":["pn-730-1-prep"]}]}' seed "$FOUR"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-730-1\"]}"' >/dev/null
ok "a failed prep frees the shard booking" "$(run reserve permanent 4 pn-731-1)" 4
ok "...and its label is gone" "$(booked pn-730-1)" 0

# Run 740: its prepare-e2e has sat queued for 10 minutes on its booked runner. Both
# bookings are released and the run is cancelled; a prep queued 1 minute is left alone.
old=$(jq -rn 'now - 600 | todate'); new=$(jq -rn 'now - 60 | todate')
JOBS="{\"740\":[{\"status\":\"queued\",\"created_at\":\"$old\",\"labels\":[\"pn-740-1-prep\"]}],\"750\":[{\"status\":\"queued\",\"created_at\":\"$new\",\"labels\":[\"pn-750-1-prep\"]}]}" seed "$FOUR"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-prep\"]}"; gh_api POST /actions/runners/4/labels "{\"labels\":[\"permanent-prep\"]}"; gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-740-1-prep\"]}"; gh_api POST /actions/runners/2/labels "{\"labels\":[\"pn-740-1\"]}"; gh_api POST /actions/runners/3/labels "{\"labels\":[\"pn-750-1-prep\"]}"' >/dev/null
ok "a prep stuck in the queue frees the whole run" "$(run reserve permanent 4 pn-741-1 2>/dev/null)" 3
ok "...prep label gone" "$(booked pn-740-1-prep)" 0
ok "...shard label gone" "$(booked pn-740-1)" 0
ok "...run cancelled" "$(jq -r '.runs["740"]' "$STATE")" completed
ok "...and rerun" "$(jq -r '.reruns | join(",")' "$STATE")" 740
ok "...runner 1 quarantined out of the prep pool" "$(jq -r '.runners[0].labels | map(.name) | index("permanent-prep")' "$STATE")" null
ok "a prep queued only a minute keeps its booking" "$(booked pn-750-1-prep)" 1
# Next round (run 741 is over): the quarantined runner is not picked for a prep, runner 4 is.
run release pn-741-1
ok "the next prep booking skips the quarantined runner" "$(run reserve permanent-prep 1 pn-742-1-prep 2>/dev/null)" 1
ok "...it took runner 4" "$(jq -r '[.runners[] | select(any(.labels[]; .name == "pn-742-1-prep")) | .id] | join(",")' "$STATE")" 4

# Run 770: same stuck prep, but rewriting the label wakes the runner and the job starts:
# no quarantine, no cancel, no rerun, and the bookings stay.
JOBS="{\"770\":[{\"status\":\"queued\",\"created_at\":\"$old\",\"labels\":[\"pn-770-1-prep\"]}]}" seed "$FOUR"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-prep\"]}"; gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-770-1-prep\"]}"' >/dev/null
PUSH_WORKS=1 run reserve permanent 4 pn-771-1 >/dev/null 2>&1
ok "a push that starts the prep keeps its booking" "$(booked pn-770-1-prep)" 1
ok "...no cancel" "$(jq -r '.runs["770"] // "none"' "$STATE")" none
ok "...no rerun" "$(jq -r '.reruns | length' "$STATE")" 0
ok "...runner stays in the prep pool" "$(jq -r '.runners[0].labels | map(.name) | index("permanent-prep") != null' "$STATE")" true
# Quarantine over: runner 1 carries a quarantine label from 31 minutes ago, runner 2 one from
# 5 minutes ago (both out of the pool). The next reserve puts runner 1 back, runner 2 stays out.
seed "$FOUR"
t=$(date +%s)
run "for i in 1 2; do gh_api DELETE /actions/runners/\$i/labels/permanent; done; gh_api POST /actions/runners/1/labels '{\"labels\":[\"prep-quarantine-$((t - 1860))\"]}'; gh_api POST /actions/runners/2/labels '{\"labels\":[\"prep-quarantine-$((t - 300))\"]}'" >/dev/null
run reserve permanent 1 pn-760-1 >/dev/null 2>&1
ok "an expired quarantine puts the runner back in the prep pool" "$(jq -r '.runners[0].labels | map(.name) | index("permanent-prep") != null' "$STATE")" true
ok "...and its quarantine label is gone" "$(jq -r '[.runners[0].labels[].name | select(startswith("prep-quarantine-"))] | length' "$STATE")" 0
ok "a quarantine of 5 minutes holds" "$(jq -r '.runners[1].labels | map(.name) | index("permanent-prep")' "$STATE")" null
ok "...the next prep booking takes the rejoined runner" "$(run reserve permanent-prep 1 pn-761-1-prep 2>/dev/null)" 1
ok "...it is runner 1" "$(booked pn-761-1-prep)" 1

# The release lane is never lifted (10/12: with every runner held its own placement job had
# nowhere to start and release PRs queued 2 h 37). A booked runner keeps it.
seed "1:online:false:permanent 2:online:false:permanent 3:online:false:permanent"
run 'for i in 1 2; do gh_api POST /actions/runners/$i/labels "{\"labels\":[\"permanent-release\"]}"; done' >/dev/null
rel() { jq -r '[.runners[] | select(any(.labels[]; .name == "permanent-release")) | .id] | join(",")' "$STATE"; }
ok "a booked runner stays in the release lane" "$(run reserve permanent 2 pn-800-1)/$(rel)" "2/1,2"
run release pn-800-1
ok "...and no marker is ever left" "$(jq '[.runners[].labels[].name | select(endswith("-held"))] | length' "$STATE")" 0
# Same for `permanent-overflow` (light jobs sent to the node when the hosted cap is full).
seed "1:online:false:permanent 2:online:false:permanent"
run 'for i in 1 2; do gh_api POST /actions/runners/$i/labels "{\"labels\":[\"permanent-overflow\"]}"; done' >/dev/null
ovf() { jq -r '[.runners[] | select(any(.labels[]; .name == "permanent-overflow")) | .id] | join(",")' "$STATE"; }
ok "a booked runner leaves the overflow pool" "$(run reserve permanent 2 pn-801-1)/$(ovf)" "2/"
run release pn-801-1
ok "...and rejoins it on release" "$(ovf)" "1,2"
ok "...no overflow marker left" "$(jq '[.runners[].labels[].name | select(. == "permanent-overflow-held")] | length' "$STATE")" 0
# Run 820: its prep, the runner's only booking, sits queued and gets pushed. Rewriting the
# label must not hand the still-booked runner back to the overflow pool.
JOBS="{\"820\":[{\"status\":\"queued\",\"created_at\":\"$old\",\"labels\":[\"pn-820-1-prep\"]}]}" seed "1:online:false:permanent-prep 2:online:false:permanent"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-overflow-held\"]}"; gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-820-1-prep\"]}"' >/dev/null
PUSH_WORKS=1 run reserve permanent 1 pn-821-1 >/dev/null 2>&1
ok "a pushed prep keeps its runner out of the overflow pool" "$(booked pn-820-1-prep)/$(ovf)" "1/"
ok "...marker kept" "$(booked permanent-overflow-held)" 1
# A restore from an old snapshot put the label back on a booked runner: the fresh read lifts it.
seed "1:online:false:permanent"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-830-1\"]}"; gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-overflow\"]}"' >/dev/null
run 'hold_release "$(runners)" 1' >/dev/null
ok "a booked runner holding the overflow label is lifted on a fresh read" "$(ovf)" ""
# Markers left with no booking (the restore read a stale label list, or an older version
# lifted permanent-release) heal on the next reserve and on the next release.
seed "1:online:false:permanent-prep 2:online:false:permanent"
run 'gh_api POST /actions/runners/2/labels "{\"labels\":[\"permanent-release-held\"]}"' >/dev/null
run reserve nopool 1 pn-841-1 >/dev/null
ok "an orphan release marker gets its label back on the next reserve" "$(rel)/$(booked permanent-release-held)" "2/0"
run 'gh_api POST /actions/runners/2/labels "{\"labels\":[\"permanent-overflow-held\"]}"' >/dev/null
run release pn-nothing-1
ok "...and an orphan overflow marker on the next release" "$(ovf)/$(booked permanent-overflow-held)" "2/0"

# 10/12: restore_release could not read the runners (REST quota) after unbook dropped the
# booking, so the marker stayed with no booking and nobody looked again. The next sweep heals it.
seed "1:online:false:permanent 2:online:false:permanent 3:online:false:permanent"
run 'for i in 1 2; do gh_api POST /actions/runners/$i/labels "{\"labels\":[\"permanent-release-held\"]}"; done
  gh_api POST /actions/runners/2/labels "{\"labels\":[\"pn-850-1\"]}"
  gh_api POST /actions/runners/3/labels "{\"labels\":[\"permanent-release\"]}"' >/dev/null
jq '.runners += [{id: 9, name: "topics-permanent-node-0", status: "online", busy: true, labels: [{name: "permanent-prep"}, {name: "permanent-release"}]},
  {id: 10, name: "topics-permanent-node-light-1", status: "online", busy: true, labels: [{name: "permanent-light"}]}]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
before0=$(jq -c '.runners[] | select(.id == 9 or .id == 10)' "$STATE")
run 'drop_stale "$(runners)"' 2>/dev/null
ok "an orphan marker (no booking) gives the release label back" "$(rel)" "1,3,9"
ok "...and the orphan marker is gone, the booked runner keeps its own" "$(jq -r '[.runners[] | select(any(.labels[]; .name == "permanent-release-held")) | .id] | join(",")' "$STATE")" "2"
ok "...node-0 and light untouched" "$(jq -c '.runners[] | select(.id == 9 or .id == 10)' "$STATE")" "$before0"
# A failed restore POST must not drop the marker too (the label would be lost with no trace).
seed "1:online:false:permanent"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-release-held\"]}"' >/dev/null
run 'gh_api() { [ "$1" = POST ] && return 22; command -v jq >/dev/null; case "$1 $2" in "GET /actions/runners?"*) jq "{runners}" "$STATE";; "DELETE "*) id=${2#/actions/runners/}; id=${id%%/*}; l=${2##*/}; jq --argjson id "$id" --arg l "$l" "(.runners[] | select(.id == \$id) | .labels) |= map(select(.name != \$l))" "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE";; esac; }; restore_release 1'
ok "a failed restore keeps the marker" "$(booked permanent-release-held)" 1

# The sweep's snapshot is old: run B booked runner 1 after it was read. Healing from the
# snapshot would put the release label on a booked runner and drop its marker, for good.
seed "1:online:false:permanent"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-release-held\"]}"' >/dev/null
run 'snap=$(runners); gh_api POST /actions/runners/1/labels "{\"labels\":[\"pn-860-1\"]}" >/dev/null; heal_orphans "$snap"' 2>/dev/null
ok "a booking after the sweep's snapshot keeps the runner out of the release lane" "$(rel)/$(booked permanent-release-held)" "/1"
# Run B books in the very instant the label goes back: the read after the write holds it again.
seed "1:online:false:permanent"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-release-held\"]}"' >/dev/null
INJECT=pn-870-1 run 'heal_orphans "$(runners)"' 2>/dev/null
ok "a booking that lands with the heal write is held again" "$(rel)/$(booked permanent-release-held)/$(booked pn-870-1)" "/1/1"
# A failed heal POST keeps the marker, so the next sweep retries.
seed "1:online:false:permanent"
run 'gh_api POST /actions/runners/1/labels "{\"labels\":[\"permanent-release-held\"]}"' >/dev/null
run 'eval "real_$(declare -f gh_api)"; gh_api() { [ "$1" = POST ] && return 22; real_gh_api "$@"; }; heal_orphans "$(runners)"' 2>/dev/null
ok "a failed heal POST keeps the marker" "$(rel)/$(booked permanent-release-held)" "/1"

seed "$FOUR"
ok "zero wanted books nothing" "$(run reserve permanent 0 pn-300-1)" 0
ok "garbage count books nothing" "$(run reserve permanent abc pn-300-1)" 0

seed "$FOUR"
jq '.runners[0].name = "intruso-1"' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
ok "a runner not named topics-permanent-node-* is never booked" "$(run reserve permanent 4 pn-500-1)" 3

# release-run: the run's bookings, its prep booking and the PC's idle runners, from one GET of the runners.
seed "1:online:false:pn-200-1 2:online:false:pn-200-1-prep 3:online:false:pn-201-1"
jq '.runners += [{id: 8, name: "pc-200-a", status: "online", busy: false, labels: []}, {id: 9, name: "pc-200-b", status: "online", busy: true, labels: []}]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
rm -f "$STATE.calls"; run release_run 200 1 >/dev/null
ok "release-run frees the run's bookings and its prep, not another run's" "$(booked pn-200-1)/$(booked pn-200-1-prep)/$(booked pn-201-1)" 0/0/1
ok "release-run removes the PC's idle runner of the run, not the busy one" "$(jq -c '[.runners[].id | select(. >= 8)]' "$STATE")" "[9]"
ok "release-run reads the runners once" "$(grep -c '^GET /actions/runners' "$STATE.calls")" 1

# release-run also sweeps what releases evicted by the concurrency queue left (#2927):
# bookings and idle PC runners of finished runs, with one GET per other run.
seed "1:online:false:pn-200-1 2:online:false:pn-300-1 3:online:false:pn-301-1" '{"300":"completed"}'
jq '.runners += [{id: 8, name: "pc-300-a", status: "online", busy: false, labels: []}, {id: 9, name: "pc-300-b", status: "online", busy: false, labels: []}, {id: 10, name: "pc-301-a", status: "online", busy: false, labels: []}]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
rm -f "$STATE.calls"; run release_run 200 1 >/dev/null
ok "release-run drops a finished run's booking, not a live one's" "$(booked pn-200-1)/$(booked pn-300-1)/$(booked pn-301-1)" 0/0/1
ok "release-run removes idle PC runners of finished runs only" "$(jq -c '[.runners[].id | select(. >= 8)]' "$STATE")" "[10]"
ok "release-run reads a finished run once per pass (bookings, PC)" "$(grep -c '^GET /actions/runs/300$' "$STATE.calls")" 2

# A runner holding the release lane still gets it back after release-run.
seed "1:online:false:pn-200-1"
jq '.runners[0].labels += [{name: "permanent-release-held"}]' "$STATE" > "$STATE.n" && mv "$STATE.n" "$STATE"
run release_run 200 1 >/dev/null
ok "release-run gives permanent-release back to a held runner" "$(jq -c '[.runners[0].labels[].name]' "$STATE")" '["permanent-release"]'

# Both runs added their label before either read: this one gives every runner up.
seed "1:online:false:permanent 2:online:false:permanent"
ok "a runner booked by two runs at once is given up" "$(INJECT=pn-other-1 run reserve permanent 2 pn-400-1)" 0
ok "...and its label taken back, the other run's left" "$(booked pn-400-1)/$(booked pn-other-1)" 0/2

# Two runs at the same moment, ten times: never one runner kept by both.
for i in $(seq 1 10); do
  seed "$FOUR"
  run reserve permanent 3 pn-a-1 > "$tmp/a" & sleep "0.$((RANDOM % 9))"
  run reserve permanent 3 pn-b-1 > "$tmp/b"; wait
  a=$(cat "$tmp/a"); b=$(cat "$tmp/b")
  [ "$(double)" = 0 ] || { echo "FAIL race $i: a runner with two bookings"; fail=1; }
  [ "$a" = "$(booked pn-a-1)" ] && [ "$b" = "$(booked pn-b-1)" ] || { echo "FAIL race $i: count $a/$b, labels $(booked pn-a-1)/$(booked pn-b-1)"; fail=1; }
done
[ "$fail" = 0 ] && echo "ok   two runs at once: never a runner booked twice (10 rounds)"

exit "$fail"
