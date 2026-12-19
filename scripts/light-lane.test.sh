#!/usr/bin/env bash
# Bar of scripts/light-lane.sh. Exit 0 = every case holds.
# @covers GATE-43
# A fake GitHub API (JSON files) plays the runners; no network, no sleep (a fake clock that
# moves 10 s per pause). This runs the script's REAL entrypoint (`main`, sourced then called).
# The failure it guards (17/12/2026): the light jobs of merge groups #3848 and #3835 queued on
# `permanent-overflow` for an hour while the ci-governor kept those runners paused.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/light-lane.sh"
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake POLL_S=10
CLOCK=$TMPD/clock; echo 0 > "$CLOCK"
now() { cat "$CLOCK"; }
pause() { echo $(( $(cat "$CLOCK") + $1 )) > "$CLOCK"; [ -n "${OPEN_AT:-}" ] && [ "$(cat "$CLOCK")" -ge "$OPEN_AT" ] && cp "$TMPD/open.json" "$RUNNERS"; true; }
gh_api() {
  echo "$1 $2" >> "$TMPD/calls"
  case "$1 $2" in
    "GET /actions/runners?"*) [ -s "$RUNNERS" ] || return 22; cat "$RUNNERS" ;;
    *) return 22 ;;
  esac
}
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
lane() {  # <runners file> <label> [script]: the label the script prints
  rm -f "$tmp/calls"; cp "$1" "$tmp/live.json"
  RUNNERS=$tmp/live.json bash -c "source '$tmp/fake.sh'; ${3:+source '$3';} main '$2'" 2>"$tmp/err"
}
clock() { cat "$tmp/clock"; }

# 17/12 08:10Z: overflow runners paused (offline, not busy), the light ones online and busy.
runners "$tmp/paused.json" "online:true:permanent-light" "online:true:permanent-light" \
  "offline:false:permanent-overflow,permanent-light" "offline:false:permanent-overflow,permanent-light" \
  "online:true:permanent-overflow,permanent-light"
runners "$tmp/open.json" "online:true:permanent-light" "online:false:permanent-overflow,permanent-light"
runners "$tmp/busy.json" "online:true:permanent-overflow" "online:true:permanent-light"

ok "lane paused past the threshold -> GitHub" "$(lane "$tmp/paused.json" permanent-overflow)" ""
ok "  ... within the threshold (90s on the fake clock)" "$(clock)" "90"
ok "  ... and it says why" "$(grep -c 'light lane paused' "$tmp/err")" "1"
ok "only busy runners online -> GitHub" "$(lane "$tmp/busy.json" permanent-light)" ""
ok "a runner online and idle -> label kept, at once" "$(lane "$tmp/open.json" permanent-overflow)" "permanent-overflow"
ok "  ... with one API call, no wait" "$(wc -l < "$tmp/calls" | tr -d ' ')/$(clock)" "1/0"
ok "lane reopens within the threshold -> label kept" "$(OPEN_AT=40 lane "$tmp/paused.json" permanent-overflow)" "permanent-overflow"
: > "$tmp/empty.json"
ok "runners unreadable -> label kept (the placement's answer)" "$(lane "$tmp/empty.json" permanent-light)" "permanent-light"
echo '{"message":"Bad credentials"}' > "$tmp/garbage.json"
ok "runner list not a list -> label kept" "$(lane "$tmp/garbage.json" permanent-light)" "permanent-light"
ok "GitHub already -> GitHub, no runner call" "$(lane "$tmp/paused.json" "")/$( [ -e "$tmp/calls" ] && echo called || echo none)" "/none"
ok "LANE_WAIT_S knob: closed 30s -> GitHub at 30s" "$(LANE_WAIT_S=30 lane "$tmp/paused.json" permanent-overflow)/$(clock)" "/30"

# Mutations: the bar must go red when the rule it guards is broken.
cat > "$tmp/mut-busy.sh" <<'EOS'
lane_state() { local all; all=$(gh_api GET "/actions/runners?per_page=100") || return 2
  jq -e --arg l "$1" 'any(.runners[]; .status == "online" and any(.labels[]; .name == $l))' <<<"$all" >/dev/null && return 0; return 1; }
EOS
[ "$(lane "$tmp/busy.json" permanent-light "$tmp/mut-busy.sh")" = "" ] &&
  { echo "FAIL mutation (busy counts as open) survived"; fail=1; } || echo "ok   mutation (busy counts as open) is caught"
cat > "$tmp/mut-offline.sh" <<'EOS'
lane_state() { local all; all=$(gh_api GET "/actions/runners?per_page=100") || return 2
  jq -e --arg l "$1" 'any(.runners[]; (.busy | not) and any(.labels[]; .name == $l))' <<<"$all" >/dev/null && return 0; return 1; }
EOS
[ "$(lane "$tmp/paused.json" permanent-overflow "$tmp/mut-offline.sh")" = "" ] &&
  { echo "FAIL mutation (paused counts as open) survived"; fail=1; } || echo "ok   mutation (paused counts as open) is caught"

# The workflow must run the lane check for every event, pull requests included (18/12/2026, card 3e3dda94).
ci="$here/../.github/workflows/ci.yml"
cond=$(awk '/name: Light lane still served\?/{f=1} f&&/if: /{print; exit}' "$ci")
ok "ci.yml lane step is not limited to merge groups" "$(grep -c "merge_group" <<<"$cond")" "0"
ok "ci.yml lane step still needs a self-hosted label" "$(grep -c "place.outputs.label != ''" <<<"$cond")" "1"
# PR path through the real script: paused or busy lane -> '' (GitHub), idle -> the node label.
ok "pull request, lane paused -> GitHub" "$(EVENT_NAME=pull_request lane "$tmp/paused.json" permanent-light)" ""
ok "pull request, lane busy -> GitHub" "$(EVENT_NAME=pull_request lane "$tmp/busy.json" permanent-light)" ""
ok "pull request, runner idle -> node label" "$(EVENT_NAME=pull_request lane "$tmp/open.json" permanent-overflow)" "permanent-overflow"
# The merge lane (18/12/2026): reserved to merge groups, so a busy runner of it is open; paused is still closed.
runners "$tmp/merge-busy.json" "online:true:permanent-merge" "online:true:permanent-light"
runners "$tmp/merge-paused.json" "offline:false:permanent-merge" "online:true:permanent-light"
ok "merge lane busy -> label kept, at once" "$(lane "$tmp/merge-busy.json" permanent-merge)/$(clock)" "permanent-merge/0"
ok "merge lane paused past the threshold -> GitHub" "$(lane "$tmp/merge-paused.json" permanent-merge)" ""
ok "busy still closed for any other label" "$(lane "$tmp/merge-busy.json" permanent-light)" ""
ok "MERGE_POOL renames the lane" "$(MERGE_POOL=permanent-light lane "$tmp/merge-busy.json" permanent-light)" "permanent-light"
ok "empty MERGE_POOL: busy merge runner closed" "$(MERGE_POOL= lane "$tmp/merge-busy.json" permanent-merge)" ""

exit $fail
