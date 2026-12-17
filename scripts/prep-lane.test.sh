#!/usr/bin/env bash
# Bar of scripts/prep-lane.sh. Exit 0 = every case holds.
# @covers GATE-41
# A fake GitHub API (JSON files) plays the runners; no network, no sleep (a fake clock that
# moves 10 s per pause). This runs the script's REAL entrypoint (`prep_main`, sourced then called).
# The failure it guards (review of 17/12/2026): `prepare-e2e` queued on `<booking>-prep` while the
# ci-governor keeps the node paused, holding every shard and the verdict of the merge group.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/prep-lane.sh"
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake POLL_S=10
CLOCK=$TMPD/clock; echo 0 > "$CLOCK"
now() { cat "$CLOCK"; }
pause() { echo $(( $(cat "$CLOCK") + $1 )) > "$CLOCK"; [ -n "${OPEN_AT:-}" ] && [ "$(cat "$CLOCK")" -ge "$OPEN_AT" ] && cp "$TMPD/open.json" "$RUNNERS"; true; }
release_booking() { echo "$1" >> "$TMPD/released"; }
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
lane() {  # <runners file> <map> [script]: the map the script prints
  rm -f "$tmp/calls" "$tmp/released"; cp "$1" "$tmp/live.json"
  RUNNERS=$tmp/live.json bash -c "source '$tmp/fake.sh'; ${3:+source '$3';} prep_main '$2'" 2>"$tmp/err"
}
clock() { cat "$tmp/clock"; }
prep() { jq -r '.prep // "-"' <<<"$1"; }

MAP='{"s1":"pn-9-1","s2":"pn-9-1","bundle":"pn-9-1","prep":"pn-9-1-prep"}'
NOPREP='{"s1":"pn-9-1","s2":"pn-9-1","bundle":"pn-9-1"}'
# The governor over its cap: the prep runner paused (offline), a shard runner online but busy.
runners "$tmp/paused.json" "offline:false:permanent-prep,pn-9-1-prep" "offline:false:permanent,pn-9-1" "online:true:permanent,pn-9-1"
runners "$tmp/open.json" "online:false:permanent-prep,pn-9-1-prep" "online:false:permanent,pn-9-1"
runners "$tmp/busy.json" "online:true:permanent-prep,pn-9-1-prep" "online:true:permanent,pn-9-1"

out=$(lane "$tmp/paused.json" "$MAP")
ok "prep lane paused past the threshold -> prepare-e2e on GitHub" "$(prep "$out")" "ubuntu-24.04"
ok "  ... within the threshold (90s on the fake clock)" "$(clock)" "90"
ok "  ... the shards' map is untouched (e2e lane check looks at it again)" "$(jq -c 'del(.prep)' <<<"$out")" "$(jq -c 'del(.prep)' <<<"$MAP")"
ok "  ... the unused -prep booking is given back" "$(cat "$tmp/released" 2>/dev/null)" "pn-9-1-prep"
ok "  ... and it says why" "$(grep -c 'prep lane paused' "$tmp/err")" "1"
ok "no prep runner, the booking label (bundle) paused -> GitHub, the booking kept for the shards" \
  "$(prep "$(lane "$tmp/paused.json" "$NOPREP")")/$(cat "$tmp/released" 2>/dev/null)" "ubuntu-24.04/"
ok "the prep runner online but busy -> GitHub" "$(prep "$(lane "$tmp/busy.json" "$MAP")")" "ubuntu-24.04"
ok "the prep runner online and idle -> map unchanged, at once" "$(lane "$tmp/open.json" "$MAP")/$(wc -l < "$tmp/calls" | tr -d ' ')/$(clock)" "$MAP/1/0"
ok "the lane reopens within the threshold -> map unchanged" "$(OPEN_AT=40 lane "$tmp/paused.json" "$MAP")" "$MAP"
: > "$tmp/empty.json"
ok "runners unreadable -> map unchanged" "$(lane "$tmp/empty.json" "$MAP")" "$MAP"
ok "nothing booked ({}) -> unchanged, no runner call" "$(lane "$tmp/paused.json" '{}')/$( [ -e "$tmp/calls" ] && echo called || echo none)" "{}/none"
ok "not a map -> echoed as is" "$(lane "$tmp/paused.json" 'garbage')" "garbage"
ok "the PC's prep runner (pc-*-prep) paused -> GitHub, no node booking to give back" \
  "$(prep "$(lane "$tmp/paused.json" '{"prep":"pc-9-1-prep"}')")/$(cat "$tmp/released" 2>/dev/null)" "ubuntu-24.04/"

# Mutation: the bar must go red when the rule it guards is broken.
cat > "$tmp/mut-offline.sh" <<'EOS'
lane_state() { local all; all=$(gh_api GET "/actions/runners?per_page=100") || return 2
  jq -e --arg l "$1" 'any(.runners[]; (.busy | not) and any(.labels[]; .name == $l))' <<<"$all" >/dev/null && return 0; return 1; }
EOS
[ "$(prep "$(lane "$tmp/paused.json" "$MAP" "$tmp/mut-offline.sh")")" = "ubuntu-24.04" ] &&
  { echo "FAIL mutation (paused counts as open) survived"; fail=1; } || echo "ok   mutation (paused counts as open) is caught"

# ci.yml reads the answer: `prepare-e2e` takes `.prep || .bundle`, so "ubuntu-24.04" wins over the booking.
grep -q "fromJSON(needs.hcloud.outputs.placement || '{}').prep || fromJSON(needs.hcloud.outputs.placement || '{}').bundle" \
  "$here/../.github/workflows/ci.yml" && echo "ok   prepare-e2e reads .prep before .bundle" || { echo "FAIL prepare-e2e no longer reads .prep first"; fail=1; }
exit $fail
