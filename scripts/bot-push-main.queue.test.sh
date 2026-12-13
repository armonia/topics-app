#!/usr/bin/env bash
# Bar of the merge-queue check in scripts/bot-push-main.sh. Exit 0 = every case holds.
# @covers GATE-36
# A fake gh serves the queue size (or fails when QUEUE_SIZES is "fail") and a fake git
# records the push. The failure it guards: a bump
# pushed while merge groups are in flight restarts them all from scratch.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'G'
#!/bin/bash
n=$(cat "$STATE/calls" 2>/dev/null || echo 0); echo $((n + 1)) > "$STATE/calls"
[ "$QUEUE_SIZES" = fail ] && exit 1
echo "$QUEUE_SIZES"
G
cat > "$tmp/bin/git" <<'G'
#!/bin/bash
echo pushed >> "$STATE/pushes"
G
chmod +x "$tmp/bin/"*

# case <name> <want exit> <want pushes> <sizes> [wait flag]
case_() {
  local name=$1 d="$tmp/$1"
  mkdir -p "$d"
  out=$(STATE=$d QUEUE_SIZES="$4" PATH="$tmp/bin:$PATH" RUNNER_TEMP="$d" GITHUB_REPOSITORY=o/r \
    BOT_PUSH_WAIT_QUEUE="${5-1}" bash "$here/bot-push-main.sh" 2>&1); rc=$?
  pushes=$( [ -f "$d/pushes" ] && wc -l < "$d/pushes" || echo 0); pushes=${pushes// /}
  if [ "$rc" = "$2" ] && [ "$pushes" = "$3" ]; then echo "ok   $name"
  else echo "FAIL $name: exit $rc (want $2), pushes $pushes (want $3): $out"; fail=1; fi
}

case_ empty-queue-pushes-now     0 1 "0"
case_ busy-queue-skips-the-tick  4 0 "3"
case_ unreadable-queue-is-red    1 0 "fail"
case_ other-callers-do-not-check 0 1 "9" ""
# The skip says how many groups are in flight, the unreadable queue is an ::error::.
out=$(STATE="$tmp/msg" QUEUE_SIZES=3 PATH="$tmp/bin:$PATH" RUNNER_TEMP="$tmp" GITHUB_REPOSITORY=o/r \
  BOT_PUSH_WAIT_QUEUE=1 bash "$here/bot-push-main.sh" 2>&1 || true)
case "$out" in *"3 group(s)"*) ;; *) echo "FAIL skip without the count: $out"; fail=1 ;; esac
out=$(STATE="$tmp/err" QUEUE_SIZES=fail PATH="$tmp/bin:$PATH" RUNNER_TEMP="$tmp" GITHUB_REPOSITORY=o/r \
  BOT_PUSH_WAIT_QUEUE=1 bash "$here/bot-push-main.sh" 2>&1 || true)
case "$out" in *"::error::"*) ;; *) echo "FAIL unreadable queue without ::error::: $out"; fail=1 ;; esac
exit $fail
