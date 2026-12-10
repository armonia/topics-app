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
    "GET /actions/runners?"*) jq '{runners}' "$STATE" ;;
    "GET /issues/"*"/labels") jq '.prlabels // []' "$STATE" ;;
    "GET /actions/runs?status=queued"*) jq '{workflow_runs: [{id: 1}]}' "$STATE" ;;
    "GET /actions/runs?"*) echo '{"workflow_runs":[]}' ;;
    "GET /actions/runs/1/jobs"*) jq '{jobs: (.jobs // [])}' "$STATE" ;;
  esac
}
EOS
export HERE=$here
place() { STATE="$1" PR_NUMBER="${PR:-}" bash -c "source '$tmp/fake.sh'; main"; }
queue() {  # <json file> <queued light> <queued hosted>: add fake queued jobs
  jq --argjson a "$2" --argjson b "$3" '.jobs = ([range($a)] | map({status: "queued", labels: ["permanent-light"]})) + ([range($b)] | map({status: "queued", labels: ["ubuntu-24.04"]}))' "$1" > "$1.q" && mv "$1.q" "$1"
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
ok "PR without the label -> queues decide" "$(PR=2768 place "$tmp/rel.json")" ""

# Release runner offline: the release falls back to the normal rule.
seed "online:true:permanent-light offline:false:permanent-release" "$tmp/reloff.json"
jq '.prlabels = [{name: "rilascio"}]' "$tmp/reloff.json" > "$tmp/reloff2.json"
ok "release runner offline -> normal rule" "$(PR=2768 place "$tmp/reloff2.json")" "permanent-light"

exit "$fail"
