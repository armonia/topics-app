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
place() { STATE="$1" PR_NUMBER="${PR:-}" bash -c "source '$tmp/fake.sh'; main"; }
queue() {  # <json file> <queued light> <queued hosted> [queued release]: add fake queued jobs
  jq --argjson a "$2" --argjson b "$3" --argjson c "${4:-0}" '.jobs = ([range($a)] | map({status: "queued", labels: ["permanent-light"]})) + ([range($b)] | map({status: "queued", labels: ["ubuntu-24.04"]})) + ([range($c)] | map({status: "queued", labels: ["permanent-release"]}))' "$1" > "$1.q" && mv "$1.q" "$1"
}

seed() {  # <"status:busy:label" ...>
  local js='[]' st b l
  for r in $1; do
    IFS=: read -r st b l <<<"$r"
    js=$(jq --arg st "$st" --argjson b "$b" --arg l "$l" '. + [{status: $st, busy: $b, labels: ([$l] | map({name: .}))}]' <<<"$js")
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

# Hosted queue longer per slot: our label.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/hlong.json"; queue "$tmp/hlong.json" 3 60
ok "hosted queue longer -> label" "$(place "$tmp/hlong.json")" "permanent-light"

# A release PR goes to the release runner, whatever the queues.
seed "online:true:permanent-light online:false:permanent-release" "$tmp/rel.json"; queue "$tmp/rel.json" 89 34
jq '.prlabels = [{name: "rilascio"}]' "$tmp/rel.json" > "$tmp/rel2.json"
ok "release PR -> release runner" "$(PR=2768 place "$tmp/rel2.json")" "permanent-release"
# Without the label the queues decide: light longer, hosted full (34 queued), and the
# release runner is online and idle, so the node's free place beats both queues.
ok "PR without the label -> free node runner" "$(PR=2768 place "$tmp/rel.json")" "permanent-release"

# Release runner offline: the release falls back to the normal rule.
seed "online:true:permanent-light offline:false:permanent-release" "$tmp/reloff.json"
jq '.prlabels = [{name: "rilascio"}]' "$tmp/reloff.json" > "$tmp/reloff2.json"
ok "release runner offline -> normal rule" "$(PR=2768 place "$tmp/reloff2.json")" "permanent-light"

# OVERFLOW (10/12 10:16: 62 hosted jobs queued on the full 20-job cap while node-0 and
# node-1 sat online and idle): when the hosted queue wins over the light one but is not
# empty (the cap is full), an idle node runner (permanent-release, carried by every node
# runner) takes the job. Only places the governor left awake count, so #2896's client
# priority holds: a paused runner is offline here.
seed "online:true:permanent-light online:true:permanent-light online:false:permanent-release" "$tmp/ovf.json"; queue "$tmp/ovf.json" 30 62
ok "hosted full, node runner idle -> node" "$(place "$tmp/ovf.json")" "permanent-release"
# As many jobs already queued on the release label as idle runners: no free place left.
seed "online:true:permanent-light online:true:permanent-light online:false:permanent-release" "$tmp/ovf1.json"; queue "$tmp/ovf1.json" 30 62 1
ok "node place already claimed -> GitHub" "$(place "$tmp/ovf1.json")" ""
# Busy or paused (offline) node runners are not free places.
seed "online:true:permanent-light online:true:permanent-light online:true:permanent-release offline:false:permanent-release" "$tmp/ovf2.json"; queue "$tmp/ovf2.json" 30 62
ok "node runners busy or paused -> GitHub" "$(place "$tmp/ovf2.json")" ""
# Hosted not full (nothing queued there): GitHub starts it at once, the node stays free.
seed "online:true:permanent-light online:true:permanent-light online:false:permanent-release" "$tmp/ovf3.json"; queue "$tmp/ovf3.json" 30 0
ok "hosted has room -> GitHub" "$(place "$tmp/ovf3.json")" ""

# The runner list is read ONCE per decision, whatever the path (REST quota of RUNNER_ADMIN_TOKEN).
reads() { rm -f "$1.reads"; place "$1" >/dev/null 2>&1; wc -l < "$1.reads" | tr -d ' '; }
ok "one runner read: overflow path" "$(reads "$tmp/ovf.json")" "1"
ok "one runner read: release PR" "$(PR=2768 reads "$tmp/rel2.json")" "1"

exit "$fail"
