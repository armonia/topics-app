#!/usr/bin/env bash
# Bar of the merge-queue wait in scripts/bot-push-main.sh. Exit 0 = every case holds.
# @covers GATE-36
# A fake gh serves queue sizes from a list (one per call, the last one repeats), a fake
# git records the push and a fake sleep adds no delay. The failure it guards: a bump
# pushed while merge groups are in flight restarts them all from scratch.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'G'
#!/bin/bash
n=$(cat "$STATE/calls" 2>/dev/null || echo 0); echo $((n + 1)) > "$STATE/calls"
set -- $QUEUE_SIZES
[ "$#" -gt "$n" ] && shift "$n" || shift $(($# - 1))
echo "$1"
G
cat > "$tmp/bin/git" <<'G'
#!/bin/bash
echo pushed >> "$STATE/pushes"
G
printf '#!/bin/bash\necho "$1" >> "$STATE/sleeps"\n' > "$tmp/bin/sleep"
chmod +x "$tmp/bin/"*

# case <name> <want exit> <want pushes> <sizes> [wait flag]
case_() {
  local name=$1 d="$tmp/$1"
  mkdir -p "$d"
  out=$(STATE=$d QUEUE_SIZES="$4" PATH="$tmp/bin:$PATH" RUNNER_TEMP="$d" GITHUB_REPOSITORY=o/r \
    BOT_PUSH_WAIT_QUEUE="${5-1}" BOT_PUSH_QUEUE_POLL=30 BOT_PUSH_QUEUE_CAP=120 \
    bash "$here/bot-push-main.sh" 2>&1); rc=$?
  pushes=$( [ -f "$d/pushes" ] && wc -l < "$d/pushes" || echo 0); pushes=${pushes// /}
  if [ "$rc" = "$2" ] && [ "$pushes" = "$3" ]; then echo "ok   $name"
  else echo "FAIL $name: exit $rc (want $2), pushes $pushes (want $3): $out"; fail=1; fi
}

case_ empty-queue-pushes-now     0 1 "0"
case_ full-then-empty-waits      0 1 "3 2 0"
case_ always-full-hits-the-cap   3 0 "4"
case_ other-callers-do-not-wait  0 1 "9" ""
# The wait really slept between checks, and the cap error names the group count.
[ "$(wc -l < "$tmp/full-then-empty-waits/sleeps" | tr -d ' ')" = 2 ] || { echo "FAIL no sleep between checks"; fail=1; }
out=$(STATE="$tmp/cap-msg" QUEUE_SIZES=4 PATH="$tmp/bin:$PATH" RUNNER_TEMP="$tmp" GITHUB_REPOSITORY=o/r \
  BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_QUEUE_POLL=30 BOT_PUSH_QUEUE_CAP=120 bash "$here/bot-push-main.sh" 2>&1 || true)
case "$out" in *"::error::"*"last count: 4"*) ;; *) echo "FAIL cap error without the count: $out"; fail=1 ;; esac
exit $fail
