#!/usr/bin/env bash
#
# e2e-stop-on-red.test.sh: the contract of scripts/e2e-stop-on-red.sh, the
# shell that stops an e2e shard when check or gates is red. A fake `curl` first
# on PATH plays the jobs API; each case writes the answers it returns, call by
# call. Run: bash scripts/e2e-stop-on-red.test.sh
#
# The two halves that matter most are opposite. A red check or gates job must
# stop the step within one poll, with the job named in the log. And every
# other path must leave the step exactly as GitHub's default shell runs it:
# same exit code, same `bash -e`, no token in its environment, and no stop
# when the API is unreadable or the red is a copy left by a re-run of one shard.
#
# E2E_STOP_SCRIPT lets a mutant copy be tested instead of the real script.

set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="${E2E_STOP_SCRIPT:-$HERE/e2e-stop-on-red.sh}"
WORK="$(mktemp -d)"
trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$WORK"' EXIT
fails=0

mkdir -p "$WORK/bin"
# The fake curl: answer N comes from $FAKE_API/body.N (else $FAKE_API/body),
# with the status code of $FAKE_API/code and the rate limit left of
# $FAKE_API/left. $FAKE_API/down makes it fail like a dead connection.
cat >"$WORK/bin/curl" <<'EOF'
#!/usr/bin/env bash
n=$(($(cat "$FAKE_API/calls" 2>/dev/null || echo 0) + 1))
echo "$n" >"$FAKE_API/calls"
out="" hdr="" fmt="" url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -D) hdr="$2"; shift ;;
    -w) fmt="$2"; shift ;;
    -H) case "$2" in Authorization:*) echo "$2" >"$FAKE_API/auth" ;; esac; shift ;;
    --max-time) shift ;;
    -*) ;;
    *) url="$1" ;;
  esac
  shift
done
echo "$url" >"$FAKE_API/url"
if [ -e "$FAKE_API/down" ]; then
  echo "curl: (7) Failed to connect to api.github.com port 443" >&2
  exit 7
fi
body="$FAKE_API/body.$n"
[ -e "$body" ] || body="$FAKE_API/body"
cp "$body" "$out"
printf 'HTTP/2 %s\r\nx-ratelimit-limit: 1000\r\nx-ratelimit-remaining: %s\r\n\r\n' \
  "$(cat "$FAKE_API/code" 2>/dev/null || echo 200)" "$(cat "$FAKE_API/left" 2>/dev/null || echo 900)" >"$hdr"
[ "$fmt" = '%{http_code}' ] && printf '%s' "$(cat "$FAKE_API/code" 2>/dev/null || echo 200)"
exit 0
EOF
chmod +x "$WORK/bin/curl"

# The jobs of a run as the API lists them: check and gates with the given
# status/conclusion, plus the jobs that are not watched.
json_or_null() { [ "$1" = null ] && echo null || echo "\"$1\""; }
# One job as the API lists it: name status conclusion attempt started_at id.
job_json() {
  printf '{"name": "%s", "status": "%s", "conclusion": %s, "run_attempt": %s, "started_at": "%s", "html_url": "https://github.com/o/r/actions/runs/1/job/%s"}' \
    "$1" "$2" "$(json_or_null "$3")" "$4" "$5" "$6"
}
jobs_json() { # unit_status unit_conclusion gates_status gates_conclusion
  cat <<EOF
{"total_count": 4, "jobs": [
  $(job_json check "$1" "$2" 1 2026-10-25T10:00:01Z 11),
  $(job_json gates "$3" "$4" 1 2026-10-25T10:00:02Z 12),
  $(job_json verdict queued null 1 2026-10-25T10:00:03Z 13),
  $(job_json "e2e (1)" in_progress failure 1 2026-10-25T10:00:04Z 14)
]}
EOF
}

# A fresh case: its own API, RUNNER_TEMP and step script.
new_case() {
  CASE="$WORK/case-$1"
  mkdir -p "$CASE/api" "$CASE/tmp"
  export FAKE_API="$CASE/api"
  jobs_json in_progress null in_progress null >"$FAKE_API/body"
}

# Runs the shell on $CASE/step.sh as GitHub would on a pull request, with a
# fast poll. Leaves the exit code in $RC, the output in $CASE/out and the
# seconds it took in $SECS.
run_step() {
  local t0=$SECONDS
  env PATH="$WORK/bin:$PATH" \
    GITHUB_EVENT_NAME="${EVENT:-pull_request}" GITHUB_REPOSITORY=o/r GITHUB_RUN_ID=1 \
    GITHUB_RUN_ATTEMPT="${ATTEMPT:-1}" GITHUB_API_URL=https://api.github.test \
    RUNNER_TEMP="$CASE/tmp" E2E_STOP_TOKEN="${TOKEN-secret-token}" \
    E2E_STOP_POLL_SECONDS=0.3 E2E_STOP_GRACE_SECONDS="${GRACE:-2}" E2E_STOP_MAX_ERRORS=3 \
    bash "$SCRIPT" "$CASE/step.sh" >"$CASE/out" 2>&1
  RC=$?
  SECS=$((SECONDS - t0))
}

check() { # description, condition (a command)
  local what="$1"
  shift
  if "$@"; then
    echo "ok    $what"
  else
    echo "FAIL  $what"
    sed 's/^/        | /' "$CASE/out"
    fails=$((fails + 1))
  fi
}
calls() { cat "$FAKE_API/calls" 2>/dev/null || echo 0; }
said() { grep -qF -- "$1" "$CASE/out"; }

# 1. A red check stops a long step at the next poll, and the whole process
# group goes with it: the step's own background child included. The grace is
# long here, so a SIGTERM that reached only the step's shell (and left the
# child to the SIGKILL after the grace) shows up as a slow stop.
new_case red-check
jobs_json completed failure in_progress null >"$FAKE_API/body.3"
cat >"$CASE/step.sh" <<EOF
sleep 60 &
echo \$! >"$CASE/grandchild"
wait
EOF
GRACE=20 run_step
check "red check: exit 1" [ "$RC" -eq 1 ]
check "red check: stopped by the first SIGTERM, not after the 60 s step nor the 20 s grace ($SECS s)" [ "$SECS" -le 4 ]
check "red check: the log names the red job and where to look" said "fermato: check rosso, la e2e non è il guasto. Il rosso da guardare è qui: https://github.com/o/r/actions/runs/1/job/11"
check "red check: the line is an error annotation" said "::error title=E2E fermata::"
check "red check: the step's background child is gone too" bash -c '! kill -0 "$(cat "$1")" 2>/dev/null' _ "$CASE/grandchild"
check "red check: it asked the jobs of this run, with the token" bash -c 'grep -qx "https://api.github.test/repos/o/r/actions/runs/1/jobs?filter=all&per_page=100" "$1/url" && grep -qx "Authorization: Bearer secret-token" "$1/auth"' _ "$FAKE_API"

# 2. A red gates job stops it the same way.
new_case red-gates
jobs_json in_progress null completed failure >"$FAKE_API/body.2"
echo 'sleep 60' >"$CASE/step.sh"
run_step
check "red gates: exit 1, gates named" bash -c '[ "$1" -eq 1 ] && grep -qF "fermato: gates rosso" "$2"' _ "$RC" "$CASE/out"

# 2b. In the merge queue too: no pull request runs the e2e since 18/12/2026.
new_case red-gates-queue
jobs_json in_progress null completed failure >"$FAKE_API/body.2"
echo 'sleep 60' >"$CASE/step.sh"
EVENT=merge_group run_step
check "red gates in a merge group: exit 1, gates named" bash -c '[ "$1" -eq 1 ] && grep -qF "fermato: gates rosso" "$2"' _ "$RC" "$CASE/out"

# 3. A step that ignores SIGTERM is killed after the grace.
new_case deaf
jobs_json completed failure in_progress null >"$FAKE_API/body"
echo "trap '' TERM; sleep 60 & wait; sleep 60" >"$CASE/step.sh"
run_step
check "deaf step: killed after the grace ($SECS s), exit 1" bash -c '[ "$1" -eq 1 ] && [ "$2" -le 6 ]' _ "$RC" "$SECS"

# 4. Unit and gates green: the step's own exit code, a red one included, and
# the watch ends so the next step of the shard does not ask again.
new_case green
jobs_json in_progress null completed success >"$FAKE_API/body.1"
jobs_json completed success completed success >"$FAKE_API/body"
echo 'sleep 2; exit 7' >"$CASE/step.sh"
run_step
check "green siblings: the step's own exit code (7)" [ "$RC" -eq 7 ]
check "green siblings: no stop line" bash -c '! grep -q "fermato" "$1"' _ "$CASE/out"
check "green siblings: the watch ends at the green answer (2 calls, not one per poll)" [ "$(calls)" -eq 2 ]
check "green siblings: and says so, with the requests left" said "check success, gates success: not red, watch over (900/1000 API requests left)"
# Long enough for a few polls: without the mark it would ask again.
echo 'sleep 1.5; exit 0' >"$CASE/step.sh"
run_step
check "next step after green: exit 0 and no further API call" bash -c '[ "$1" -eq 0 ] && [ "$2" -eq 2 ]' _ "$RC" "$(calls)"

# 5. The step fails on its own while check and gates are still running: its
# exit code, and nothing about a stop.
new_case own-red
echo 'sleep 1; exit 3' >"$CASE/step.sh"
run_step
check "own red: exit 3, no stop line" bash -c '[ "$1" -eq 3 ] && ! grep -q "fermato" "$2"' _ "$RC" "$CASE/out"

# 6. `bash -e`, as GitHub's default shell: the first failing command ends it.
new_case bash-e
printf 'false\necho after-false\n' >"$CASE/step.sh"
run_step
check "bash -e: exit 1 at the first failing command" bash -c '[ "$1" -eq 1 ] && ! grep -q after-false "$2"' _ "$RC" "$CASE/out"

# 7. The token reaches the API and never the step.
new_case token
echo 'echo "token=[${E2E_STOP_TOKEN:-}]"' >"$CASE/step.sh"
run_step
check "token: not in the step's environment" said "token=[]"

# 8. Re-runs. GitHub lists the jobs it did not re-run as copies in the new
# attempt: same run_attempt as the shard, the started_at of the original.
# "Re-run failed jobs" after a red check re-runs check, and a red again stops
# the shard; "Re-run job" on one shard copies the red check, and the copy is a
# verdict someone chose to look past.
new_case rerun-failed
rerun_failed() { # conclusion of the re-run check
  cat <<EOF
{"total_count": 4, "jobs": [
  $(job_json check completed failure 1 2026-10-25T10:00:01Z 11),
  $(job_json gates completed success 1 2026-10-25T10:00:02Z 12),
  $(job_json check "$([ "$1" = null ] && echo in_progress || echo completed)" "$1" 2 2026-10-25T11:00:01Z 21),
  $(job_json gates completed success 2 2026-10-25T10:00:02Z 22)
]}
EOF
}
rerun_failed null >"$FAKE_API/body"
rerun_failed failure >"$FAKE_API/body.3"
echo 'sleep 60' >"$CASE/step.sh"
ATTEMPT=2 run_step
check "re-run failed jobs: the re-run check red again stops the shard" bash -c '[ "$1" -eq 1 ] && [ "$2" -ge 3 ] && grep -qF "job/21" "$3"' _ "$RC" "$(calls)" "$CASE/out"
new_case rerun-one-shard
cat >"$FAKE_API/body" <<EOF
{"total_count": 4, "jobs": [
  $(job_json check completed failure 1 2026-10-25T10:00:01Z 11),
  $(job_json gates completed success 1 2026-10-25T10:00:02Z 12),
  $(job_json check completed failure 2 2026-10-25T10:00:01Z 21),
  $(job_json gates completed success 2 2026-10-25T10:00:02Z 22)
]}
EOF
echo 'sleep 2; exit 0' >"$CASE/step.sh"
ATTEMPT=2 run_step
check "re-run of one shard: the copied red check does not stop it, exit 0" bash -c '[ "$1" -eq 0 ] && ! grep -q "fermato" "$2"' _ "$RC" "$CASE/out"
check "re-run of one shard: says why it is not watching" said "check and gates did not run in attempt 2"

# 8b. On a first attempt a run without check and gates means they were renamed:
# the shard cannot stop any more, and that is said on every shard.
new_case renamed
printf '{"jobs": [%s]}' "$(job_json "unit tests" completed failure 1 2026-10-25T10:00:01Z 11)" >"$FAKE_API/body"
echo 'sleep 1; exit 0' >"$CASE/step.sh"
run_step
check "renamed jobs: exit 0 and a warning" bash -c '[ "$1" -eq 0 ] && grep -qF "no job named check or gates" "$2"' _ "$RC" "$CASE/out"

# 9. The API unreadable: the step runs to the end, with a warning.
new_case api-down
: >"$FAKE_API/down"
echo 'sleep 2; exit 0' >"$CASE/step.sh"
run_step
check "API down: runs to the end, exit 0" [ "$RC" -eq 0 ]
check "API down: warns that this shard will not stop" said "::warning title=E2E senza fermata::the jobs API was unreadable 3 times in a row"
new_case api-500
echo 500 >"$FAKE_API/code"
jobs_json completed failure in_progress null >"$FAKE_API/body"
echo 'sleep 2; exit 0' >"$CASE/step.sh"
run_step
check "API 500 with a red-looking body: not trusted, exit 0" bash -c '[ "$1" -eq 0 ] && ! grep -q "fermato" "$2"' _ "$RC" "$CASE/out"

# 10. Few requests left on the token: the watch gives them back.
new_case rate
echo 100 >"$FAKE_API/left"
echo 'sleep 2; exit 0' >"$CASE/step.sh"
run_step
check "rate limit: stops asking after one call, exit 0" bash -c '[ "$1" -eq 0 ] && [ "$2" -eq 1 ]' _ "$RC" "$(calls)"
check "rate limit: says so" said "100 API requests left on the token (reserve 250)"

# 11. A push: no API call at all, the plain shell.
new_case push
jobs_json completed failure completed failure >"$FAKE_API/body"
echo 'sleep 1; exit 5' >"$CASE/step.sh"
EVENT=push run_step
check "push: exit 5, never asked the API" bash -c '[ "$1" -eq 5 ] && [ "$2" -eq 0 ]' _ "$RC" "$(calls)"
check "push: no watch line" bash -c '! grep -q "e2e-stop" "$1"' _ "$CASE/out"

# 12. No token on a pull request: the plain shell, with a warning.
new_case no-token
jobs_json completed failure completed failure >"$FAKE_API/body"
echo 'exit 0' >"$CASE/step.sh"
TOKEN="" run_step
check "no token: exit 0, warning, no API call" bash -c '[ "$1" -eq 0 ] && [ "$2" -eq 0 ] && grep -qF "E2E_STOP_TOKEN is empty" "$3"' _ "$RC" "$(calls)" "$CASE/out"

# 13. A step that answers the stop with exit 0 did not run the e2e to the end:
# it is reported stopped, never green.
new_case term-zero
jobs_json completed failure in_progress null >"$FAKE_API/body.2"
echo "trap 'exit 0' TERM; sleep 60 & wait" >"$CASE/step.sh"
run_step
check "step exiting 0 on SIGTERM: still exit 1, stopped" bash -c '[ "$1" -eq 1 ] && grep -qF "fermato: check rosso" "$2"' _ "$RC" "$CASE/out"

if [ "$fails" -gt 0 ]; then
  echo "$fails check(s) failed"
  exit 1
fi
echo "all checks passed"
