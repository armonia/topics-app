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
      merge) case "$*" in *--disable-auto*) echo off >> "$STATE/dequeued" ;; *) echo merge >> "$STATE/enqueued" ;; esac ;;
      close) echo close >> "$STATE/closed" ;;
      view)
        # The real gh has no such --json field: exit 1 with this message.
        case "$*" in *isInMergeQueue*) echo 'Unknown JSON field: "isInMergeQueue"' >&2; exit 1 ;; esac
        case "$*" in
        *headRefOid*) echo deadbeef ;;
        *"--json id"*) echo PR_node ;;
        *) echo "${PR_STATE:-MERGED abc123}" ;;
      esac ;;
    esac
    exit 0 ;;
  api)
    case "$*" in
      *pullRequest\(number*) # ENTRY: queue entry state, NONE = not queued, fail = unreadable
        [ "${ENTRY:-}" = fail ] && { echo "gh: GraphQL error" >&2; exit 1; }
        all="$*"; filter="${all#*--jq }"; e="${ENTRY:-AWAITING_CHECKS}"; in=true; q="{\"state\":\"$e\"}"
        [ "$e" = NONE ] && { in=false; q=null; }
        echo "{\"data\":{\"repository\":{\"pullRequest\":{\"isInMergeQueue\":$in,\"mergeQueueEntry\":$q}}}}" | jq -r "$filter"; exit 0 ;;
      *rerun-failed-jobs*) echo "$*" >> "$STATE/reruns"; exit "${RERUN_EXIT:-0}" ;;
      *workflows/ci.yml/runs*) # the CI run of the PR commit; a re-run moves it to attempt 2
        all="$*"; filter="${all#*--jq }"; attempt="${CI_ATTEMPT:-1}"; concl="${CI_CONCLUSION:-}"
        if [ -f "$STATE/reruns" ]; then attempt=2; concl="${CI_AFTER_RERUN-$concl}"; fi
        status=completed; [ -z "$concl" ] && status=in_progress
        echo "{\"workflow_runs\":[{\"id\":99,\"run_attempt\":$attempt,\"status\":\"$status\",\"conclusion\":\"$concl\"}]}" | jq -r "$filter"; exit 0 ;;
      *head_sha=*) # real shape of actions/runs: only a CI run on the PR commit, verdict never listed
        [ "${CI_RUNS:-}" = fail ] && { echo "gh: HTTP 502" >&2; exit 1; }
        all="$*"; filter="${all#*--jq }"; n="${CI_RUNS:-1}"; runs=""
        for ((i = 0; i < n; i++)); do runs="$runs{\"head_sha\":\"deadbeef\",\"event\":\"pull_request\",\"status\":\"in_progress\"},"; done
        echo "{\"total_count\":$n,\"workflow_runs\":[${runs%,}]}" | jq -r "$filter"; exit 0 ;;
      *actions/runs*) [ "${MG_RUNS:-}" = fail ] && { echo "gh: HTTP 502" >&2; exit 1; }
        echo "${MG_RUNS:-1}"; exit 0 ;;
      *dequeuePullRequest*) echo dq >> "$STATE/dequeued"; exit 0 ;;
    esac ;;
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
# The guard: a PR with no CI run on its commit, or queued with no merge_group run, is pulled out and closed.
guard_case() { # <name> <CI_RUNS> <MG_RUNS>
  local d="$tmp/$1"; mkdir -p "$d"
  out=$(STATE=$d QUEUE_SIZES=2 PR_STATE="OPEN " CI_RUNS="$2" MG_RUNS="$3" PATH="$tmp/bin:$PATH" RUNNER_TEMP="$d" GITHUB_REPOSITORY=o/r \
    BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_ENQUEUE=1 BOT_PUSH_POLL_SEC=0 BOT_PUSH_GUARD_MIN=0 BOT_PUSH_ENQUEUE_TIMEOUT_MIN=60 \
    timeout 20 bash "$here/bot-push-main.sh" 2>&1); rc=$?
  if [ "$rc" = 4 ] && [ -f "$d/closed" ] && [ -f "$d/dequeued" ]; then echo "ok   $1"
  else echo "FAIL $1: exit $rc, closed=$([ -f "$d/closed" ] && echo y || echo n), dequeued=$([ -f "$d/dequeued" ] && echo y || echo n): $out"; fail=1; fi
}
guard_case no-ci-run-in-guard-window-is-pulled-out 0 0
guard_case queued-without-merge-group-run-is-pulled-out 1 0
# The real case: the CI run exists, `verdict` (last job, 20-40 min) is not there yet. Guard window
# already expired (GUARD_MIN=0) = the PR must NOT be pulled out, the tick ends with exit 4 and resumes.
d="$tmp/ci-running-no-verdict"; mkdir -p "$d"
out=$(STATE=$d QUEUE_SIZES=2 PR_STATE="OPEN " CI_RUNS=1 MG_RUNS=1 PATH="$tmp/bin:$PATH" RUNNER_TEMP="$d" GITHUB_REPOSITORY=o/r \
  BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_ENQUEUE=1 BOT_PUSH_POLL_SEC=0 BOT_PUSH_GUARD_MIN=0 BOT_PUSH_ENQUEUE_TIMEOUT_MIN=0 \
  bash "$here/bot-push-main.sh" 2>&1); rc=$?
if [ "$rc" = 4 ] && [ ! -f "$d/closed" ] && [ ! -f "$d/dequeued" ]; then echo "ok   ci-running-no-verdict-is-not-aborted"
else echo "FAIL ci-running-no-verdict: exit $rc, closed=$([ -f "$d/closed" ] && echo y || echo n): $out"; fail=1; fi
# The guard leaves a PR alone when it waits its turn (no group yet, so no run is
# due) or when a read fails; a failed read is in the log. GUARD_MIN=0 = window expired.
spared_case() { # <name> <ENTRY> <CI_RUNS> <MG_RUNS> <want in the log, or "">
  local d="$tmp/$1"; mkdir -p "$d"
  out=$(STATE=$d QUEUE_SIZES=2 PR_STATE="OPEN " ENTRY="$2" CI_RUNS="$3" MG_RUNS="$4" PATH="$tmp/bin:$PATH" RUNNER_TEMP="$d" GITHUB_REPOSITORY=o/r \
    BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_ENQUEUE=1 BOT_PUSH_POLL_SEC=0 BOT_PUSH_GUARD_MIN=0 BOT_PUSH_ENQUEUE_TIMEOUT_MIN=0 \
    bash "$here/bot-push-main.sh" 2>&1); rc=$?
  if [ "$rc" = 4 ] && [ ! -f "$d/closed" ] && [ ! -f "$d/dequeued" ] && [[ "$out" == *"$5"* ]]; then echo "ok   $1"
  else echo "FAIL $1: exit $rc, closed=$([ -f "$d/closed" ] && echo y || echo n): $out"; fail=1; fi
}
spared_case waiting-its-turn-is-not-aborted QUEUED 1 0 ""
spared_case not-in-the-queue-is-not-aborted NONE 1 0 ""
spared_case unreadable-queue-entry-is-logged fail 1 0 "merge queue entry cannot be read"
spared_case unreadable-merge-group-runs-is-logged AWAITING_CHECKS 1 fail "merge_group runs cannot be read"
spared_case unreadable-ci-runs-is-logged AWAITING_CHECKS fail 0 "CI runs of its commit cannot be read"
# A red CI on the version PR (card ead35dda): re-run once, then close. The deadline is
# 60 min away: a case that waits for it does not end here (timeout 20 = FAIL).
red_case() { # <name> <CI_CONCLUSION> <CI_AFTER_RERUN> <CI_ATTEMPT> <RERUN_EXIT> <want reruns> <want closed y|n> <PR_OPEN>
  local d="$tmp/$1"; mkdir -p "$d"
  out=$(STATE=$d QUEUE_SIZES=2 PR_STATE="OPEN " PR_OPEN="$8" CI_CONCLUSION="$2" CI_AFTER_RERUN="$3" CI_ATTEMPT="$4" RERUN_EXIT="$5" \
    PATH="$tmp/bin:$PATH" RUNNER_TEMP="$d" GITHUB_REPOSITORY=o/r BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_ENQUEUE=1 \
    BOT_PUSH_POLL_SEC=1 BOT_PUSH_ENQUEUE_TIMEOUT_MIN=60 timeout 20 bash "$here/bot-push-main.sh" 2>&1); rc=$?
  local reruns closed=n; reruns=$(grep -c . "$d/reruns" 2>/dev/null || true); [ -f "$d/closed" ] && closed=y
  # A green re-run keeps waiting for the merge: only the timeout of this test ends it.
  local want_rc=4; [ "$7" = n ] && want_rc=124
  if [ "$rc" = "$want_rc" ] && [ "${reruns:-0}" = "$6" ] && [ "$closed" = "$7" ]; then echo "ok   $1"
  else echo "FAIL $1: exit $rc (want $want_rc), reruns ${reruns:-0} (want $6), closed $closed (want $7): $out"; fail=1; fi
}
red_case red-pr-is-rerun-then-closed failure failure 1 0 1 y ""
red_case red-open-pr-from-an-earlier-tick-is-rerun failure failure 1 0 1 y 7
red_case red-pr-already-rerun-is-closed timed_out "" 2 0 0 y 7
red_case refused-rerun-closes-the-pr failure failure 1 1 1 y ""
red_case green-after-the-rerun-keeps-waiting failure success 1 0 1 n ""
enqueue_case busy-queue-pr-dropped-retries 4 "CLOSED " "" 2 1
[ "$(cat "$tmp/busy-queue-bump-goes-through-the-queue/result" 2>/dev/null)" = abc123 ] || { echo "FAIL merge commit not reported"; fail=1; }
# An unreadable queue stays red even with the enqueue mode on.
out=$(STATE="$tmp/unr" QUEUE_SIZES=fail PATH="$tmp/bin:$PATH" RUNNER_TEMP="$tmp" GITHUB_REPOSITORY=o/r \
  BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_ENQUEUE=1 bash "$here/bot-push-main.sh" 2>&1); rc=$?
[ "$rc" = 1 ] || { echo "FAIL unreadable queue with enqueue: exit $rc"; fail=1; }
exit $fail
