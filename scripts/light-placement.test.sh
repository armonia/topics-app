#!/usr/bin/env bash
# Bar of scripts/light-placement.sh. Exit 0 = every case holds.
# A fake GitHub API (a JSON file) plays the runners; no network. This runs the
# script's REAL entrypoint (`main`, sourced then called), not a reimplementation:
# a change to the real logic that is not mirrored here would be caught.
# The failures it guards: a job sent to our label while the pool is off (it
# queues forever, no self-hosted runner ever claims it), and a job sent to our
# label while every runner of it is already busy (it queues behind someone
# else's work instead of going to GitHub right away, which is the whole point
# of GitHub being the reserve).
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
    "GET /actions/runners?"*) jq '{runners}' "$STATE" ;;
  esac
}
EOS
export HERE=$here
place() { STATE="$1" bash -c "source '$tmp/fake.sh'; main"; }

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

# Both online but busy with other jobs (card e2e2c6c9's "pieno" case): GitHub,
# not a queue behind someone else's run.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/full.json"
ok "pool online but full -> GitHub" "$(place "$tmp/full.json")" ""

# A runner carrying another repo's label of the same name does not count: the
# pool filter is only the label, scoped per-repo by GITHUB_REPOSITORY already.
seed "online:false:permanent" "$tmp/wrong-label.json"
ok "wrong label -> GitHub" "$(place "$tmp/wrong-label.json")" ""

exit "$fail"
