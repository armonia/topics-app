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
case "$1" in
  pr)
    case "$2" in
      list) echo "${PR_OPEN:-}" ;;
      create) echo "https://github.com/o/r/pull/7" ;;
      merge) echo merge >> "$STATE/enqueued" ;;
      view) echo "${PR_STATE:-MERGED abc123}" ;;
    esac
    exit 0 ;;
esac
[ "$QUEUE_SIZES" = fail ] && exit 1
echo "$QUEUE_SIZES"
G
cat > "$tmp/bin/git" <<'G'
#!/bin/bash
case "$1" in
  push) echo "$*" >> "$STATE/pushes" ;;
  log) echo "chore(release): bump v2.5.153 [skip ci]" ;;
esac
exit 0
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

# Busy queue + BOT_PUSH_ENQUEUE: the bump goes in as a PR, never as a push to main.
enqueue_case() { # <name> <want exit> <PR_STATE> <PR_OPEN> <want branch pushes> <want enqueued>
  local d="$tmp/$1"; mkdir -p "$d"
  out=$(STATE=$d QUEUE_SIZES=2 PR_STATE="$3" PR_OPEN="$4" PATH="$tmp/bin:$PATH" RUNNER_TEMP="$d" GITHUB_REPOSITORY=o/r \
    BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_ENQUEUE=1 BOT_PUSH_POLL_SEC=0 BOT_PUSH_ENQUEUE_TIMEOUT_MIN=0 \
    BOT_PUSH_RESULT_FILE="$d/result" bash "$here/bot-push-main.sh" 2>&1); rc=$?
  local pushes enq; pushes=$(grep -c . "$d/pushes" 2>/dev/null || true); enq=$(grep -c . "$d/enqueued" 2>/dev/null || true)
  if grep -q 'HEAD:refs/heads/main' "$d/pushes" 2>/dev/null; then echo "FAIL $1: pushed to main with groups in flight"; fail=1; return; fi
  if [ "$rc" = "$2" ] && [ "${pushes:-0}" = "$5" ] && [ "${enq:-0}" = "$6" ]; then echo "ok   $1"
  else echo "FAIL $1: exit $rc (want $2), pushes ${pushes:-0} (want $5), enqueued ${enq:-0} (want $6): $out"; fail=1; fi
}
enqueue_case busy-queue-bump-goes-through-the-queue 0 "MERGED abc123" "" 1 1
enqueue_case busy-queue-pr-already-open-no-second-push 0 "MERGED abc123" "7" 0 1
enqueue_case busy-queue-pr-still-queued-retries 4 "OPEN " "" 1 1
enqueue_case busy-queue-pr-dropped-retries 4 "CLOSED " "" 2 1
[ "$(cat "$tmp/busy-queue-bump-goes-through-the-queue/result" 2>/dev/null)" = abc123 ] || { echo "FAIL merge commit not reported"; fail=1; }
# An unreadable queue stays red even with the enqueue mode on.
out=$(STATE="$tmp/unr" QUEUE_SIZES=fail PATH="$tmp/bin:$PATH" RUNNER_TEMP="$tmp" GITHUB_REPOSITORY=o/r \
  BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_ENQUEUE=1 bash "$here/bot-push-main.sh" 2>&1); rc=$?
[ "$rc" = 1 ] || { echo "FAIL unreadable queue with enqueue: exit $rc"; fail=1; }
exit $fail
