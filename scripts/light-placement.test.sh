#!/usr/bin/env bash
# Bar of scripts/light-placement.sh. Exit 0 = every case holds.
# A fake GitHub API (a JSON file) plays the runners; no network. The failure it
# guards: a job sent to our label while the pool is off, which queues forever
# since no self-hosted runner ever claims it.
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
run() { STATE="$1" bash -c "source '$tmp/fake.sh'; online_count"; }
place() { STATE="$1" bash -c "source '$tmp/fake.sh'; n=\$(online_count); [[ \$n =~ ^[0-9]+\$ ]] || n=0; [ \"\$n\" -gt 0 ] && echo permanent-light || echo ''"; }

seed() {  # <"status:label" ...>
  local js='[]' st l
  for r in $1; do
    IFS=: read -r st l <<<"$r"
    js=$(jq --arg st "$st" --arg l "$l" '. + [{status: $st, labels: ([$l] | map({name: .}))}]' <<<"$js")
  done
  jq -n --argjson r "$js" '{runners: $r}' > "$2"
}

# One online light runner: pick it.
seed "online:permanent-light" "$tmp/one.json"
ok "one online runner online" "$(run "$tmp/one.json")" "1"
ok "one online runner -> label" "$(place "$tmp/one.json")" "permanent-light"

# Pool entirely offline: GitHub.
seed "offline:permanent-light offline:permanent-light" "$tmp/off.json"
ok "pool offline -> none online" "$(run "$tmp/off.json")" "0"
ok "pool offline -> GitHub" "$(place "$tmp/off.json")" ""

# No light runner registered at all (fresh node): GitHub.
seed "online:permanent" "$tmp/none.json"
ok "no light runner -> none online" "$(run "$tmp/none.json")" "0"
ok "no light runner -> GitHub" "$(place "$tmp/none.json")" ""

# One online, one offline: still usable (the online one claims jobs).
seed "online:permanent-light offline:permanent-light" "$tmp/mixed.json"
ok "mixed pool -> one online" "$(run "$tmp/mixed.json")" "1"
ok "mixed pool -> label" "$(place "$tmp/mixed.json")" "permanent-light"

# A runner carrying another repo's label of the same name does not count: the
# pool filter is only the label, scoped per-repo by GITHUB_REPOSITORY already.
seed "online:permanent" "$tmp/wrong-label.json"
ok "wrong label -> GitHub" "$(place "$tmp/wrong-label.json")" ""

exit "$fail"
