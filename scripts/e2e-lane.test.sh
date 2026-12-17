#!/usr/bin/env bash
# Bar of scripts/e2e-lane.sh. Exit 0 = every case holds.
# @covers GATE-41
# A fake GitHub API (JSON files) plays the runners and the run's jobs; no network, no sleep
# (POLL_S=0, a fake clock). This runs the script's REAL entrypoint (`main`, sourced then
# called), with gh_api, now and pause overridden.
# The failure it guards (17/12/2026): merge-group shards queued on the booking label of the
# permanent node while the ci-governor kept those runners paused for 48 minutes.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

MAP='{"s1":"pn-9-1","s2":"pn-9-1","s3":"pn-9-1","s4":"pn-9-1","bundle":"pn-9-1","prep":"pn-9-1-prep"}'
GH_MAP='{"bundle":"pn-9-1","prep":"pn-9-1-prep"}'

cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/e2e-lane.sh"
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake RUN_ID=9 RUN_ATTEMPT=1 POLL_S=0
CLOCK=$TMPD/clock; echo 0 > "$CLOCK"
now() { cat "$CLOCK"; }
pause() { echo $(( $(cat "$CLOCK") + 10 )) > "$CLOCK"; [ -n "${OPEN_AT:-}" ] && [ "$(cat "$CLOCK")" -ge "$OPEN_AT" ] && cp "$TMPD/open.json" "$RUNNERS"; true; }
gh_api() {
  echo "$1 $2" >> "$TMPD/calls"
  case "$1 $2" in
    "GET /actions/runners?"*) [ -s "$RUNNERS" ] || return 22; cat "$RUNNERS" ;;
    "GET /actions/runs/9/attempts/1/jobs"*) [ -s "$JOBS" ] || return 22
      # The jobs the shards need end at JOBS_DONE_AT on the fake clock.
      if [ -n "${JOBS_DONE_AT:-}" ] && [ "$(cat "$CLOCK")" -ge "$JOBS_DONE_AT" ]; then jq '.jobs |= map(.status = "completed")' "$JOBS"; else cat "$JOBS"; fi ;;
    *) return 22 ;;
  esac
}
release_booking() { echo "$1" >> "$TMPD/released"; }
EOS
export TMPD=$tmp HERE=$here

runners() {  # <file> <"status:busy:label[,label]" ...>
  local f=$1 js='[]' st b l i=0; shift
  for r in "$@"; do
    IFS=: read -r st b l <<<"$r"; i=$((i + 1))
    js=$(jq --argjson id "$i" --arg st "$st" --argjson b "$b" --arg l "$l" '. + [{id: $id, name: "topics-permanent-node-\($id)", status: $st, busy: $b, labels: ($l | split(",") | map({name: .}))}]' <<<"$js")
  done
  jq -n --argjson r "$js" '{runners: $r}' > "$f"
}
jobs() {  # <file> <"name:status:label" ...>
  local f=$1 js='[]' n s l; shift
  for j in "$@"; do
    IFS=: read -r n s l <<<"$j"
    js=$(jq --arg n "$n" --arg s "$s" --arg l "$l" '. + [{name: $n, status: $s, labels: [$l]}]' <<<"$js")
  done
  jq -n --argjson j "$js" '{jobs: $j}' > "$f"
}
lane() {  # <runners file> <jobs file> [map]: the map the script prints
  rm -f "$tmp/calls" "$tmp/released"
  RUNNERS=$1 JOBS=$2 bash -c "source '$tmp/fake.sh'; main '${3-$MAP}' pn-9-1" 2>"$tmp/err"
}

jobs "$tmp/done.json" "prepare-e2e:completed:pn-9-1-prep" "client-bundle:completed:pn-9-1"

# The incident: every booked runner paused (offline, idle) by the governor.
runners "$tmp/paused.json" "offline:false:permanent,pn-9-1" "offline:false:permanent,pn-9-1" "online:true:permanent"
ok "lane paused past the threshold -> the shards go to GitHub" "$(lane "$tmp/paused.json" "$tmp/done.json")" "$GH_MAP"
ok "  ... and it says why" "$(grep -c 'e2e lane paused' "$tmp/err")" "1"
ok "  ... and the booking is given back (nothing of the run left on it)" "$(cat "$tmp/released" 2>/dev/null)" "pn-9-1"
ok "  ... within the threshold: it gave up at LANE_WAIT_S on the fake clock" \
  "$(grep -c 'GET /actions/runners' "$tmp/calls")" "$(( 90 / 10 + 1 ))"

# A booked runner online and idle: the lane is open, the map is unchanged.
runners "$tmp/open.json" "online:false:permanent,pn-9-1" "offline:false:permanent,pn-9-1"
ok "booked runner online and idle -> map unchanged" "$(lane "$tmp/open.json" "$tmp/done.json")" "$MAP"
ok "  ... and the booking is kept" "$(cat "$tmp/released" 2>/dev/null | wc -l | tr -d ' ')" "0"

# Busy is not open: the only online booked runner is running somebody's job, the rest paused.
runners "$tmp/busy.json" "online:true:permanent,pn-9-1" "offline:false:permanent,pn-9-1"
ok "only a busy booked runner online -> GitHub" "$(lane "$tmp/busy.json" "$tmp/done.json")" "$GH_MAP"

# A pause shorter than the threshold: the governor wakes a runner at t=40 s, the map stays.
cp "$tmp/paused.json" "$tmp/brief.json"
ok "lane reopens within the threshold -> map unchanged" \
  "$(OPEN_AT=40 lane "$tmp/brief.json" "$tmp/done.json")" "$MAP"

# Runners unreadable (API error): fail open to the old behaviour, the map of `e2e placement`.
: > "$tmp/none.json"
ok "runners unreadable -> map unchanged" "$(lane "$tmp/none.json" "$tmp/done.json")" "$MAP"

# Nothing on the booking label (the PC took every shard, or GitHub did): the wait for the jobs
# (this job is the shards' gate), then no runner call at all.
ok "no shard on the booking label -> map unchanged, no runner call" \
  "$(lane "$tmp/paused.json" "$tmp/done.json" '{"s1":"pc-9-1","bundle":"pn-9-1"}')$(grep -c runners "$tmp/calls" 2>/dev/null)" \
  '{"s1":"pc-9-1","bundle":"pn-9-1"}0'
ok "empty map -> printed as is" "$(lane "$tmp/paused.json" "$tmp/done.json" '{}')" '{}'
ok "garbage map -> empty (ci.yml then reads the map of e2e placement)" "$(lane "$tmp/paused.json" "$tmp/done.json" 'nope')" ''

# The check waits for the jobs the shards need: it decides when they end, not before.
jobs "$tmp/running.json" "prepare-e2e:in_progress:pn-9-1-prep" "client-bundle:completed:pn-9-1"
cp "$tmp/paused.json" "$tmp/late.json"
ok "decides after prepare-e2e: the lane reopened while the prep ran -> unchanged" \
  "$(JOBS_DONE_AT=200 OPEN_AT=150 lane "$tmp/late.json" "$tmp/running.json")" "$MAP"

# A client-bundle still queued on the paused label: the shards leave, the booking stays
# (released, the bundle would wait on a label nobody serves).
jobs "$tmp/bundleq.json" "prepare-e2e:completed:pn-9-1-prep" "client-bundle:queued:pn-9-1"
ok "bundle still on the label -> shards to GitHub, booking kept" \
  "$(WAIT_JOBS_S=30 lane "$tmp/paused.json" "$tmp/bundleq.json")$(cat "$tmp/released" 2>/dev/null | wc -l | tr -d ' ')" "${GH_MAP}0"

# STRANDED (second pass): client-bundle queued on the paused label holds the shards for the whole
# pause unless the wait lets go. Default WAIT_JOBS_S (1500 s): the shards must leave once the
# lane has been closed for LANE_WAIT_S (90 s), not after the 1500 s wait.
ok "bundle stranded on the paused lane -> shards to GitHub" \
  "$(lane "$tmp/paused.json" "$tmp/bundleq.json")" "$GH_MAP"
t=$(cat "$tmp/clock")
if [ "$t" -ge 90 ] && [ "$t" -le 120 ]; then echo "ok   ... and within the threshold (${t}s on the fake clock)"; else echo "FAIL stranded bundle let go after ${t}s, want 90-120"; fail=1; fi
ok "... the booking stays (the bundle still waits on it)" "$(cat "$tmp/released" 2>/dev/null | wc -l | tr -d ' ')" "0"

# The lane reopens while the bundle is queued: the wait goes on, the bundle runs, map unchanged.
ok "bundle queued, lane reopens -> wait goes on, map unchanged" \
  "$(OPEN_AT=50 JOBS_DONE_AT=200 lane "$tmp/paused.json" "$tmp/bundleq.json")" "$MAP"
runners "$tmp/paused.json" "offline:false:self-hosted,pn-9-1" "offline:false:self-hosted,pn-9-1"

# A bundle queued on GitHub (no booking of the node): never stranded, the wait is the gate.
jobs "$tmp/hostedq.json" "prepare-e2e:completed:ubuntu-24.04" "client-bundle:queued:ubuntu-24.04"
ok "no booking: waits for the bundle however long, then the map as is" \
  "$(JOBS_DONE_AT=600 lane "$tmp/paused.json" "$tmp/hostedq.json" '{"s1":"pc-9-1"}')" '{"s1":"pc-9-1"}'
t=$(cat "$tmp/clock")
if [ "$t" -ge 600 ]; then echo "ok   ... it waited for the bundle (${t}s)"; else echo "FAIL no-booking gate let go at ${t}s, before the bundle"; fail=1; fi
ok "no placement at all (e2e placement skipped): waits, prints nothing" \
  "$(JOBS_DONE_AT=100 lane "$tmp/paused.json" "$tmp/hostedq.json" '')$(cat "$tmp/clock")" "100"

# Mutation: without the stranded exit, the stranded case waits the whole WAIT_JOBS_S.
mut=$(sed 's/stranded=1; break/stranded=0/' "$here/e2e-lane.sh")
echo "$mut" > "$tmp/mut2.sh"
WAIT_JOBS_S=300 RUNNERS="$tmp/paused.json" JOBS="$tmp/bundleq.json" bash -c "$(sed "s#\$HERE/e2e-lane.sh#$tmp/mut2.sh#" "$tmp/fake.sh"); main '$MAP' pn-9-1" >/dev/null 2>&1
t=$(cat "$tmp/clock")
if [ "$t" -gt 120 ]; then echo "ok   mutation (no stranded exit) is caught (${t}s)"; else echo "FAIL mutation (no stranded exit) survived: ${t}s"; fail=1; fi

# Mutation: if the lane check accepted any online runner, busy or not, the busy case goes red.
mut=$(sed 's/(.busy | not) and any(.labels\[\]; .name == \$l)/any(.labels[]; .name == $l)/' "$here/e2e-lane.sh")
echo "$mut" > "$tmp/mut.sh"
got=$(RUNNERS="$tmp/busy.json" JOBS="$tmp/done.json" bash -c "$(sed "s#\$HERE/e2e-lane.sh#$tmp/mut.sh#" "$tmp/fake.sh"); main '$MAP' pn-9-1" 2>/dev/null)
if [ "$got" = "$MAP" ]; then echo "ok   mutation (busy counts as open) is caught"; else echo "FAIL mutation survived: $got"; fail=1; fi
exit $fail
