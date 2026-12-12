#!/usr/bin/env bash
# Bar of scripts/light-placement.sh. Exit 0 = every case holds.
# A fake GitHub API (a JSON file) plays the runners; no network. This runs the
# script's REAL entrypoint (`main`, sourced then called), not a reimplementation:
# a change to the real logic that is not mirrored here would be caught.
# The failures it guards: a job sent to our label while the pool is off (it
# queues forever, no self-hosted runner ever claims it), and a job sent to
# GitHub while the pool is online but busy (it then waits behind the account's
# 20-hosted-job cap, the long queue under a burst: see the script header).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/light-placement.sh"
gh_api() {
  local m=$1 p=$2
  [ -n "${CALLS:-}" ] && echo "$m $p" >> "$CALLS"
  case "$m $p" in
    "GET /actions/runners?"*) echo x >> "$STATE.reads"; jq '{runners}' "$STATE" ;;
    "GET /issues/"*"/labels") jq '.prlabels // []' "$STATE" ;;
    "GET /actions/runs?status=queued"*) jq '{workflow_runs: [{id: 1}]}' "$STATE" ;;
    "GET /actions/runs?"*) echo '{"workflow_runs":[]}' ;;
    "GET /actions/runs/1/jobs"*) jq '{jobs: (.jobs // [])}' "$STATE" ;;
  esac
}
EOS
export HERE=$here
place() { STATE="$1" PR_NUMBER="${PR:-}" EVENT_NAME="${EVENT:-}" bash -c "source '$tmp/fake.sh'; main"; }
queue() {  # <json file> <queued light> <queued hosted> [queued release]: add fake queued jobs
  jq --argjson a "$2" --argjson b "$3" --argjson c "${4:-0}" '.jobs = ([range($a)] | map({status: "queued", labels: ["permanent-light"]})) + ([range($b)] | map({status: "queued", labels: ["ubuntu-24.04"]})) + ([range($c)] | map({status: "queued", labels: ["permanent-overflow"]}))' "$1" > "$1.q" && mv "$1.q" "$1"
}

seed() {  # <"status:busy:label[,label...]" ...>
  local js='[]' st b l
  for r in $1; do
    IFS=: read -r st b l <<<"$r"
    js=$(jq --arg st "$st" --argjson b "$b" --arg l "$l" '. + [{status: $st, busy: $b, labels: ($l | split(",") | map({name: .}))}]' <<<"$js")
  done
  jq -n --argjson r "$js" '{runners: $r}' > "$2"
}

# One online, free light runner: pick it.
seed "online:false:permanent-light" "$tmp/one.json"
ok "one free runner -> label" "$(place "$tmp/one.json")" "permanent-light"

# Pool entirely offline: GitHub.
seed "offline:false:permanent-light offline:false:permanent-light" "$tmp/off.json"
ok "pool offline -> GitHub" "$(place "$tmp/off.json")" ""

# No light runner registered at all (fresh node): GitHub.
seed "online:false:permanent" "$tmp/none.json"
ok "no light runner -> GitHub" "$(place "$tmp/none.json")" ""

# One free, one busy: the free one claims the job.
seed "online:false:permanent-light online:true:permanent-light" "$tmp/mixed.json"
ok "one free, one busy -> label" "$(place "$tmp/mixed.json")" "permanent-light"

# Both online but busy: still our label, a short queue beats the hosted cap.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/full.json"
ok "pool online but busy -> label" "$(place "$tmp/full.json")" "permanent-light"

# A runner carrying another repo's label of the same name does not count: the
# pool filter is only the label, scoped per-repo by GITHUB_REPOSITORY already.
seed "online:false:permanent" "$tmp/wrong-label.json"
ok "wrong label -> GitHub" "$(place "$tmp/wrong-label.json")" ""

# Light queue far longer than the hosted one (09/12 16:10: 89 on 2 runners vs 34 on 20): GitHub.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/long.json"; queue "$tmp/long.json" 89 34
ok "light queue longer -> GitHub" "$(place "$tmp/long.json")" ""

# A free light runner: the pool, without reading the queues (they cost up to 2 + MAX_RUNS calls per CI run).
seed "online:false:permanent-light online:true:permanent-light" "$tmp/idle.json"; queue "$tmp/idle.json" 89 34
ok "free runner -> label" "$(CALLS=$tmp/calls place "$tmp/idle.json")" "permanent-light"
ok "free runner -> no queue read" "$(grep -c 'actions/runs' "$tmp/calls")" 0

# Hosted queue longer per slot: our label.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/hlong.json"; queue "$tmp/hlong.json" 3 60
ok "hosted queue longer -> label" "$(place "$tmp/hlong.json")" "permanent-light"

# A release PR goes to the release runner, whatever the queues.
seed "online:true:permanent-light online:false:permanent-release" "$tmp/rel.json"; queue "$tmp/rel.json" 89 34
jq '.prlabels = [{name: "rilascio"}]' "$tmp/rel.json" > "$tmp/rel2.json"
ok "release PR -> release runner" "$(PR=2768 place "$tmp/rel2.json")" "permanent-release"
# Without the label the queues decide: light longer, so GitHub. The idle release runner
# (node-0 here) is no overflow place: it carries no permanent-overflow.
ok "PR without the label -> queues decide" "$(PR=2768 place "$tmp/rel.json")" ""

# Release runner offline: the release falls back to the normal rule.
seed "online:true:permanent-light offline:false:permanent-release" "$tmp/reloff.json"
jq '.prlabels = [{name: "rilascio"}]' "$tmp/reloff.json" > "$tmp/reloff2.json"
ok "release runner offline -> normal rule" "$(PR=2768 place "$tmp/reloff2.json")" "permanent-light"

# Release runners online but all busy (10/12 15:45, #2819: node at the governor cap, 60+ min queued): the normal rule,
# here the hosted queue is empty so GitHub.
seed "online:true:permanent-light online:true:permanent-release online:true:permanent-prep,permanent-release" "$tmp/relbusy.json"; queue "$tmp/relbusy.json" 30 0
jq '.prlabels = [{name: "rilascio"}]' "$tmp/relbusy.json" > "$tmp/relbusy2.json"
ok "release runners busy, node full -> hosted" "$(PR=2819 place "$tmp/relbusy2.json")" ""

# OVERFLOW (10/12 10:16: 62 hosted jobs queued on the full 20-job cap while node-0 and
# node-1 sat online and idle): when the hosted queue wins over the light one but is not
# empty (the cap is full), a governed node runner that is not busy (permanent-overflow, carried
# only by runners 1..N, online or paused by the governor) takes the job. The governor still
# picks when it starts, so #2896's client priority holds.
G=online:false:permanent,permanent-release,permanent-overflow   # an idle governed runner 1..N
P0=online:false:permanent-prep,permanent-release                # node-0, idle
seed "online:true:permanent-light online:true:permanent-light $G" "$tmp/ovf.json"; queue "$tmp/ovf.json" 30 62
ok "hosted full, governed runner idle -> overflow" "$(place "$tmp/ovf.json")" "permanent-overflow"
# node-0 is exempt from the governor and prepares main: never an overflow place, even idle.
seed "online:true:permanent-light online:true:permanent-light $P0" "$tmp/ovf0.json"; queue "$tmp/ovf0.json" 30 62
ok "hosted full, only node-0 idle -> GitHub" "$(place "$tmp/ovf0.json")" ""
# As many jobs already queued on the overflow label as idle runners: no free place left.
seed "online:true:permanent-light online:true:permanent-light $G $P0" "$tmp/ovf1.json"; queue "$tmp/ovf1.json" 30 62 1
ok "governed place already claimed -> GitHub" "$(place "$tmp/ovf1.json")" ""
# Busy governed runners are not free places.
seed "online:true:permanent-light online:true:permanent-light online:true:permanent,permanent-overflow $P0" "$tmp/ovf2.json"; queue "$tmp/ovf2.json" 30 62
ok "governed runners busy -> GitHub" "$(place "$tmp/ovf2.json")" ""
# Paused (offline) and idle IS a free place (11/12 01:26: nodes 1, 2, 4 paused and free, the hosted queue full): the governor wakes a paused runner only for a job queued on its own label.
seed "online:true:permanent-light online:true:permanent-light offline:false:permanent,permanent-overflow $P0" "$tmp/ovf4.json"; queue "$tmp/ovf4.json" 30 62
ok "governed runner paused, hosted full -> overflow" "$(place "$tmp/ovf4.json")" "permanent-overflow"
# The node down (no light runner online, governed ones offline too): GitHub, never a label nobody claims.
seed "offline:false:permanent-light offline:false:permanent,permanent-overflow" "$tmp/ovf5.json"; queue "$tmp/ovf5.json" 30 62
ok "node down, governed runner offline -> GitHub" "$(place "$tmp/ovf5.json")" ""
# Hosted not full (nothing queued there): GitHub starts it at once, the node stays free.
seed "online:true:permanent-light online:true:permanent-light $G" "$tmp/ovf3.json"; queue "$tmp/ovf3.json" 30 0
ok "hosted has room -> GitHub" "$(place "$tmp/ovf3.json")" ""
# MAIN NEVER BEHIND A PR (11/12, push run 48867280335): the overflow runners are the ones a push
# and a merge group book for their e2e shards, so a pull request never takes them, while a push
# and a merge group still do.
ok "pull request, hosted full, governed runner idle -> GitHub" "$(EVENT=pull_request place "$tmp/ovf.json")" ""
ok "push, hosted full, governed runner idle -> overflow" "$(EVENT=push place "$tmp/ovf.json")" "permanent-overflow"
ok "merge group, hosted full, governed runner idle -> overflow" "$(EVENT=merge_group place "$tmp/ovf.json")" "permanent-overflow"
# ci.yml must hand the event over, or every PR silently counts as a push.
ok "ci.yml passes EVENT_NAME to the placement" "$(grep -c 'EVENT_NAME: \${{ github.event_name }}' "$here/../.github/workflows/ci.yml")" "1"

# The runner list is read ONCE per decision, whatever the path (REST quota of RUNNER_ADMIN_TOKEN).
reads() { rm -f "$1.reads"; place "$1" >/dev/null 2>&1; wc -l < "$1.reads" | tr -d ' '; }
# The overflow path asks online_with twice (POOL, then OVERFLOW_POOL idle): a cache filled inside
# $(online_with ...) dies with the subshell and costs a second read. Decision and reads together,
# so the check fails both without the overflow path and with a cache lost in $(...).
dreads() { rm -f "$1.reads"; local d; d=$(place "$1" 2>/dev/null); echo "$d/$(wc -l < "$1.reads" | tr -d ' ')"; }
ok "one runner read: overflow path" "$(dreads "$tmp/ovf.json")" "permanent-overflow/1"
ok "one runner read: release PR" "$(PR=2768 reads "$tmp/rel2.json")" "1"

exit "$fail"
