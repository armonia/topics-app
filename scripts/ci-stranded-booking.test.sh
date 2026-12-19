#!/usr/bin/env bash
# Bar of scripts/ci-stranded-booking.sh. Exit 0 = every case holds.
# @covers GATE-41
# A fake GitHub API (JSON in the shape of the REST answers: /actions/runs, .../jobs,
# /actions/runners) plays the repository; no network, a fixed clock. This runs the script's
# REAL entrypoint (`main sweep`, sourced then called), with gh_api and now overridden.
# The failure it guards (18/12/2026): the head merge group's e2e shards queued 90 minutes on
# their booking label pn-<run>-1 while no runner carrying it was online and free.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

NOW=1797620400   # 2026-12-18T19:00:00Z
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

# The run list, in the shape of GET /actions/runs (trimmed to fields GitHub really returns).
cat > "$tmp/runs.json" <<EOF
{"total_count":1,"workflow_runs":[{"id":50354478819,"name":"CI","event":"merge_group","status":"in_progress",
 "conclusion":null,"run_attempt":1,"head_branch":"gh-readonly-queue/main/pr-4095-abc","workflow_id":7,
 "created_at":"$(iso $((NOW - 1500)))"}]}
EOF
echo '{"total_count":0,"workflow_runs":[]}' > "$tmp/none-runs.json"

# jobs <file> <queued for N seconds>: GET /actions/runs/{id}/attempts/1/jobs, two shards queued on
# the booking label, one job done, one shard running on a node runner.
jobs() {
  local c; c=$(iso $((NOW - $2)))
  cat > "$1" <<EOF
{"total_count":4,"jobs":[
 {"id":1,"run_id":50354478819,"run_attempt":1,"name":"prepare-e2e","status":"completed","conclusion":"success",
  "created_at":"$(iso $((NOW - 1400)))","started_at":"$(iso $((NOW - 1390)))","labels":["pn-50354478819-1-prep"],
  "runner_id":3,"runner_name":"topics-permanent-node-3"},
 {"id":2,"run_id":50354478819,"run_attempt":1,"name":"e2e (1)","status":"queued","conclusion":null,
  "created_at":"$c","started_at":"$c","labels":["pn-50354478819-1"],"runner_id":null,"runner_name":null},
 {"id":3,"run_id":50354478819,"run_attempt":1,"name":"e2e (2)","status":"queued","conclusion":null,
  "created_at":"$c","started_at":"$c","labels":["pn-50354478819-1"],"runner_id":null,"runner_name":null},
 {"id":4,"run_id":50354478819,"run_attempt":1,"name":"e2e (3)","status":"in_progress","conclusion":null,
  "created_at":"$c","started_at":"$c","labels":["ubuntu-24.04"],"runner_id":9,"runner_name":"GitHub Actions 9"}
]}
EOF
}

# runners <file> <"name:status:busy:label[,label]" ...>: GET /actions/runners.
runners() {
  local f=$1 js='[]' n st b l i=0; shift
  for r in "$@"; do
    IFS=: read -r n st b l <<<"$r"; i=$((i + 1))
    js=$(jq --argjson id "$i" --arg n "$n" --arg st "$st" --argjson b "$b" --arg l "$l" \
      '. + [{id: $id, name: $n, os: "Linux", status: $st, busy: $b,
             labels: ($l | split(",") | map({id: 0, name: ., type: (if . == "self-hosted" then "read-only" else "custom" end)}))}]' <<<"$js")
  done
  jq -n --argjson r "$js" '{total_count: ($r | length), runners: $r}' > "$f"
}

cat > "$tmp/fake.sh" <<'EOS'
source "$SCRIPT"
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake
now() { echo "$NOW"; }
gh_api() {
  echo "$1 $2" >> "$TMPD/calls"
  case "$1 $2" in
    "GET /actions/runners?"*) [ -s "$RUNNERS" ] || return 22; cat "$RUNNERS" ;;
    "GET /actions/runs?event=merge_group&status=in_progress"*) cat "$RUNS" ;;
    "GET /actions/runs?event=merge_group&status=queued"*) cat "$TMPD/none-runs.json" ;;
    "GET /actions/runs/50354478819/attempts/1/jobs"*) cat "$JOBS" ;;
    "POST /actions/runs/"*"/cancel") echo '{}' ;;
    *) return 22 ;;
  esac
}
EOS

# sweep <runners file> <jobs file> [script]: prints the cancels (POST calls) the sweep made.
sweep() {
  rm -f "$tmp/calls"
  RUNS=${RUNS:-$tmp/runs.json} RUNNERS=$1 JOBS=$2 SCRIPT=${3:-$here/ci-stranded-booking.sh} TMPD=$tmp NOW=$NOW \
    bash -c "source '$tmp/fake.sh'; main sweep" >"$tmp/out" 2>&1
  grep '^POST' "$tmp/calls" 2>/dev/null | tr '\n' ' ' | sed 's/ $//'
}

CANCEL="POST /actions/runs/50354478819/cancel"
jobs "$tmp/j12.json" 720
jobs "$tmp/j3.json" 180

# (a) The incident: shards queued 12 min on pn-X; the runner carrying pn-X is paused (offline),
# the other node runners are busy with the group behind and do not carry pn-X.
runners "$tmp/stranded.json" \
  "topics-permanent-node-1:offline:false:self-hosted,permanent,pn-50354478819-1" \
  "topics-permanent-node-2:online:true:self-hosted,permanent,pn-50359999999-1" \
  "topics-permanent-node-3:online:false:self-hosted,permanent"
ok "(a) queued 12 min on pn-X, no runner of pn-X online and free -> run cancelled" \
  "$(sweep "$tmp/stranded.json" "$tmp/j12.json")" "$CANCEL"
ok "    ... and the log says which job, which label, how long" \
  "$(grep -c 'e2e (1) queued 12 min on pn-50354478819-1' "$tmp/out")" "1"
ok "    ... and names the PR to put back in the queue" \
  "$(grep -c 'run 50354478819 (PR #4095) cancelled' "$tmp/out")" "2"

# (b) A runner carrying pn-X is online and free: it will take the job, no action.
runners "$tmp/free.json" \
  "topics-permanent-node-1:online:false:self-hosted,permanent,pn-50354478819-1" \
  "topics-permanent-node-2:online:true:self-hosted,permanent,pn-50359999999-1"
ok "(b) a runner of pn-X online and free -> no action" "$(sweep "$tmp/free.json" "$tmp/j12.json")" ""

# (c) Queued 3 minutes only: within the threshold, no action (even with the lane closed).
ok "(c) queued 3 min -> no action" "$(sweep "$tmp/stranded.json" "$tmp/j3.json")" ""

# Busy with a job of the SAME run (a long shard): it takes the next one when it ends, no action.
runners "$tmp/ownbusy.json" \
  "topics-permanent-node-1:online:true:self-hosted,permanent,pn-50354478819-1"
jq '.jobs[3].labels = ["pn-50354478819-1"] | .jobs[3].runner_name = "topics-permanent-node-1"' "$tmp/j12.json" > "$tmp/j12own.json"
ok "pn-X runner busy with a shard of the same run -> no action" "$(sweep "$tmp/ownbusy.json" "$tmp/j12own.json")" ""
# Busy with another run's job (the group behind): that is the incident, cancelled.
runners "$tmp/otherbusy.json" \
  "topics-permanent-node-1:online:true:self-hosted,permanent,pn-50354478819-1"
ok "pn-X runner busy with another run's job -> cancelled" "$(sweep "$tmp/otherbusy.json" "$tmp/j12.json")" "$CANCEL"

# A job queued 12 min on a GitHub label: GitHub's own queue, not a booking, no action.
jq '.jobs[1].labels = ["ubuntu-24.04"] | .jobs[2].labels = ["ubuntu-24.04"]' "$tmp/j12.json" > "$tmp/j12gh.json"
ok "queued 12 min on a GitHub label -> no action" "$(sweep "$tmp/stranded.json" "$tmp/j12gh.json")" ""

# Runners unreadable: never a cancel on a guess.
: > "$tmp/unreadable.json"
ok "runners unreadable -> no action" "$(sweep "$tmp/unreadable.json" "$tmp/j12.json")" ""

# A partial page (total_count above what was read): the runner of pn-X may be on the next page.
jq '.total_count = 150' "$tmp/stranded.json" > "$tmp/partial.json"
ok "runners list partial -> no action" "$(sweep "$tmp/partial.json" "$tmp/j12.json")" ""
jq '.total_count = 150' "$tmp/j12.json" > "$tmp/j12partial.json"
ok "jobs list partial -> no action" "$(sweep "$tmp/stranded.json" "$tmp/j12partial.json")" ""

# No active merge group: no jobs read, no action.
ok "no active merge group -> no action" "$(RUNS=$tmp/none-runs.json sweep "$tmp/stranded.json" "$tmp/j12.json")" ""

# Thresholds come from the configuration.
ok "STRANDED_MIN=2 -> the 3 min queue is stranded" \
  "$(STRANDED_MIN=2 sweep "$tmp/stranded.json" "$tmp/j3.json")" "$CANCEL"
ok "DRY_RUN=1 -> logged, not cancelled" \
  "$(DRY_RUN=1 sweep "$tmp/stranded.json" "$tmp/j12.json")$(grep -c 'would be cancelled' "$tmp/out")" "1"

# Mutation: without the STRANDED_MIN threshold, (c) must go red.
# shellcheck disable=SC2016 # the jq expression is matched literally, not expanded
sed 's/| select(\$now - \$t >= \$min \* 60)//' "$here/ci-stranded-booking.sh" > "$tmp/mut-min.sh"
if cmp -s "$here/ci-stranded-booking.sh" "$tmp/mut-min.sh"; then echo "FAIL mutation (no threshold) did not apply"; fail=1
elif [ "$(sweep "$tmp/stranded.json" "$tmp/j3.json" "$tmp/mut-min.sh")" = "" ]; then echo "FAIL mutation (no threshold) survived (c)"; fail=1
else echo "ok   mutation (no threshold) turns (c) red"; fi

# Mutation: a busy runner counted as free, (a) must go red.
sed 's/((.busy | not) or/(true or/' "$here/ci-stranded-booking.sh" > "$tmp/mut-busy.sh"
if cmp -s "$here/ci-stranded-booking.sh" "$tmp/mut-busy.sh"; then echo "FAIL mutation (busy is free) did not apply"; fail=1
elif [ "$(sweep "$tmp/otherbusy.json" "$tmp/j12.json" "$tmp/mut-busy.sh")" = "$CANCEL" ]; then echo "FAIL mutation (busy is free) survived"; fail=1
else echo "ok   mutation (busy is free) is caught"; fi

# Mutation: the partial-list guard removed, the partial runners case must go red.
# shellcheck disable=SC2016 # the shell line is matched literally, not expanded
sed '/complete "\$runners" runners/d' "$here/ci-stranded-booking.sh" > "$tmp/mut-partial.sh"
if cmp -s "$here/ci-stranded-booking.sh" "$tmp/mut-partial.sh"; then echo "FAIL mutation (partial is whole) did not apply"; fail=1
elif [ "$(sweep "$tmp/partial.json" "$tmp/j12.json" "$tmp/mut-partial.sh")" = "" ]; then echo "FAIL mutation (partial is whole) survived"; fail=1
else echo "ok   mutation (partial is whole) is caught"; fi

exit $fail
