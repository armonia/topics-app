#!/usr/bin/env bash
# Push HEAD to main from a workflow: the release bump (auto-bump.yml), the shard
# durations (e2e-nightly.yml) and the mutation baseline (mutation.yml).
#
# WHY A DEPLOY KEY. main sits behind a merge queue ruleset, and a direct push is
# refused unless the pusher is a bypass actor. GitHub refuses the GitHub Actions
# app as a bypass actor (422 "Actor GitHub Actions integration must be part of
# the ruleset source or owner organization"), so the bots push over SSH with a
# write deploy key of this repo only, and the ruleset bypasses `DeployKey`.
#
# WITHOUT THE KEY, TODAY'S PUSH. When MAIN_PUSH_DEPLOY_KEY is unset or empty the
# push goes through `origin` with the GITHUB_TOKEN of actions/checkout, exactly
# as before. That lets this land before the ruleset is switched on.
#
# A push with the deploy key DOES start `on: push` workflows (the GITHUB_TOKEN
# one does not): every caller writes a skip-ci marker in its commit message, so
# a bot commit starts no CI. The release gate refuses a bump tip anyway.
#
# OTHER CALLERS OF THE PR ROUTE (the screen baselines, visual-refresh.sh) set
# BOT_PUSH_BRANCH (the PR's head), BOT_PUSH_WHAT (its name in the log) and BOT_PUSH_BODY.
# BOT_PUSH_RESUME=1 only waits on the PR already open on that branch, whatever the
# queue holds: it never pushes and never opens one (exit 4 when there is none).
#
# THE MERGE QUEUE MUST BE EMPTY. Every push to main restarts all the merge groups
# in flight from scratch. With BOT_PUSH_WAIT_QUEUE=1 (the release bump only) the
# script checks the queue of main once: with groups in it, it pushes nothing and
# exits 4, and the caller's next tick tries again. It does not wait: the queue
# empties when its last group merges, which moves main, so a push after a wait
# would be refused as non-fast-forward anyway (a tick lost for nothing). A queue
# that cannot be read is an ::error:: and exit 1, never a push and never a quiet
# skip, so a token without access shows up on the first tick. Needs GH_TOKEN and
# GITHUB_REPOSITORY for the GraphQL query.
#
# A QUEUE THAT IS NEVER EMPTY (card 52dd6442). On 21/12/2026 the gate said green four
# times in five hours and every time 1-5 groups were in flight: no bump, no release
# for the features already on main. With BOT_PUSH_ENQUEUE=1 (the release bump) a busy
# queue is no longer a skipped tick: the bump goes in as a PR (branch
# `release-bump/<version>`) and joins the queue like any other change, so the queue
# serializes it and no group restarts. The script then waits (BOT_PUSH_ENQUEUE_TIMEOUT_MIN,
# default 120) for the PR to merge and writes the merge commit to
# $BOT_PUSH_RESULT_FILE: that is the commit the queue CI judged, and the one to release.
# The merge commit title carries no skip-ci marker (it would skip the group's CI), the
# `chore(release):` prefix still stops the release gate loop. Timeout: the PR stays queued,
# exit 4, and the next tick finds it and keeps waiting (never a second PR). A PR with no
# `verdict` check, or awaiting checks in the queue with no merge_group run, after
# BOT_PUSH_GUARD_MIN (15; time spent waiting its turn does not count) is taken out of the
# queue and closed (exit 4): the bump never parks the queue. PR closed without merging:
# branch deleted, exit 4, the next tick starts over. Unreadable queue: still exit 1.
#
# A RED PR (card ead35dda). On 25/12/2026 the bump PR #5643 stayed open for hours on a
# download that timed out: out of the queue, nobody re-ran it, and every tick waited 120
# minutes on it. So a ci.yml run of the PR commit that completed red gets its failed jobs
# re-run ONCE (the run's `run_attempt` remembers it across ticks; needs actions: write).
# Red again, or the re-run refused: the PR is closed, exit 4, the next tick rebuilds it.
#
# Exit codes: 4 groups in the merge queue, nothing pushed (next tick). 0 pushed. 2 a real non-fast-forward (main moved under us): the
# caller gives up quietly and the next tick retries. 1 anything else (GH013 from
# the ruleset, revoked key, missing secret, auth): that never heals by retrying,
# so it is an `::error::` and a red job, not a silent "main moved".
set -uo pipefail

out="$(mktemp "${RUNNER_TEMP:-/tmp}/main-push-out.XXXXXX")"
dir=""
trap 'rm -rf "$out" ${dir:+"$dir"}' EXIT
what="${BOT_PUSH_WHAT:-release bump}"

# Runs the push, echoes git's output, and maps the failure to the codes above.
push() {
  "$@" > "$out" 2>&1
  local rc=$?
  cat "$out"
  [ "$rc" -eq 0 ] && return 0
  if grep -qE 'GH013|[Pp]ermission denied|[Aa]uthentication failed|denied to|Could not read from remote|protected branch' "$out"; then
    echo "::error::push to main refused by the ruleset or auth (MAIN_PUSH_DEPLOY_KEY secret missing, key revoked, or DeployKey not a bypass actor): nothing shipped, fix the key or the ruleset."
    return 1
  fi
  if grep -qE 'non-fast-forward|\(fetch first\)' "$out"; then
    return 2
  fi
  echo "::error::push to main failed for an unknown reason (output above): nothing shipped."
  return 1
}

# Prints the number of entries in the merge queue of main, "0" when the repo has
# no queue, and fails when the answer cannot be read.
queue_size() {
  local n
  n="$(gh api graphql \
    -f owner="${GITHUB_REPOSITORY%%/*}" -f name="${GITHUB_REPOSITORY#*/}" \
    -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){mergeQueue(branch:"main"){entries{totalCount}}}}' \
    --jq '.data.repository.mergeQueue.entries.totalCount // 0' 2>/dev/null)" || return 1
  case "$n" in ''|*[!0-9]*) return 1 ;; esac
  echo "$n"
}

# Pushes HEAD to <dest ref> over the deploy key when set, over origin otherwise.
publish() {
  local dest="$1" spec="HEAD:$1"
  [ "${2:-}" = "force" ] && spec="+HEAD:$1"
  if [ -z "${MAIN_PUSH_DEPLOY_KEY:-}" ]; then
    push git push origin "$spec"
    return $?
  fi
  dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/main-push.XXXXXX")"
  umask 077
  printf '%s\n' "$MAIN_PUSH_DEPLOY_KEY" > "$dir/key"
  chmod 600 "$dir/key"
  # GitHub's published ed25519 host key, pinned: no trust-on-first-use in CI.
  # https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints
  local host="github.com"
  echo "$host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl" > "$dir/known_hosts"
  export GIT_SSH_COMMAND="ssh -F /dev/null -i $dir/key -o IdentitiesOnly=yes -o IdentityAgent=none -o UserKnownHostsFile=$dir/known_hosts -o StrictHostKeyChecking=yes"
  push git push "git@$host:${GITHUB_REPOSITORY}.git" "$spec"
}

# Prints the state of the PR's merge queue entry (QUEUED = waiting its turn,
# AWAITING_CHECKS = its group is formed and waiting for CI), NONE when the PR is not
# in the queue, and fails when the answer cannot be read. GraphQL because
# `gh pr view --json` knows no merge queue field.
queue_entry_state() {
  local s
  s="$(gh api graphql \
    -f owner="${GITHUB_REPOSITORY%%/*}" -f name="${GITHUB_REPOSITORY#*/}" -F number="$1" \
    -f query='query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){isInMergeQueue mergeQueueEntry{state}}}}' \
    --jq '.data.repository.pullRequest | if .isInMergeQueue == true then .mergeQueueEntry.state elif .isInMergeQueue == false then "NONE" else empty end')" || return 1
  case "$s" in ''|null) return 1 ;; esac
  echo "$s"
}

# Takes the bot PR out of the queue, closes it and drops its branch: the caller exits 4.
abort_pr() {
  local pr="$1" branch="$2" id
  echo "::warning::$what PR #$pr is withdrawn: $3"
  id="$(gh pr view "$pr" --json id --jq .id 2>/dev/null || true)"
  gh pr merge "$pr" --disable-auto >/dev/null 2>&1 || true
  [ -n "$id" ] && gh api graphql -f id="$id" \
    -f query='mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}' >/dev/null 2>&1 || true
  gh pr close "$pr" --delete-branch >/dev/null 2>&1 || git push origin --delete "$branch" >/dev/null 2>&1 || true
}

# Busy queue: the commit travels as a PR. See the header. THE GUARD (card 52dd6442): the PR
# is opened with a token whose events start runs (a GITHUB_TOKEN PR gets no CI, so the
# required check `verdict` never appears and the queue would wait for it for ever, or a
# group nobody builds would block every card for the 180 minutes of check_response_timeout).
# So within BOT_PUSH_GUARD_MIN (15) the PR commit must have a pull_request workflow run (any
# status: `verdict` is the LAST job of ci.yml and appears only when the CI ends, 20-40 min later),
# and once its queue entry is AWAITING_CHECKS its group must show a merge_group run within the
# same window: otherwise the PR is taken out, closed, exit 4.
enqueue_and_wait() {
  local subject branch pr state sha deadline now head sha_head="" seen_verdict=0 queued_at="" guard_s start
  local run_id attempt conclusion reran="" entry ci_runs
  guard_s=$(( ${BOT_PUSH_GUARD_MIN:-15} * 60 ))
  subject="$(git log -1 --format=%s)"
  subject="${subject% \[skip ci\]}"
  branch="${BOT_PUSH_BRANCH:-release-bump/$(printf '%s' "$subject" | sed -E 's/.*bump (v[0-9][^ ]*).*/\1/')}"
  pr="$(gh pr list --head "$branch" --state open --json number --jq '.[0].number // empty' 2>/dev/null)" || pr=""
  if [ -z "$pr" ] && [ "${BOT_PUSH_RESUME:-}" = "1" ]; then
    echo "no open $what PR on $branch: nothing to wait for."
    return 4
  fi
  if [ -z "$pr" ]; then
    # Only the skip-ci marker goes: the body carries trailers the PR gates read (`Req:`).
    local body
    body="$(git log -1 --format=%b)"
    git commit --amend -q -m "$subject" ${body:+-m "$body"} || return 1
    publish "refs/heads/$branch" force || return 1
    pr="$(gh pr create --base main --head "$branch" --title "$subject" \
      --body "${BOT_PUSH_BODY:-Release bump, entered in the merge queue because the queue was busy (a direct push would restart every group in flight).}" \
      2>/dev/null | grep -oE '[0-9]+$' | tail -1)" || pr=""
    if [ -z "$pr" ]; then
      echo "::error::the $what PR could not be opened (token needs pull-requests: write): nothing shipped."
      return 1
    fi
  fi
  start="$(date +%s)"
  if ! gh pr merge "$pr" --auto --squash >/dev/null 2>&1; then
    echo "::warning::could not enter PR #$pr in the merge queue (already queued, or refused): waiting on it anyway."
  fi
  echo "$what PR #$pr is in the merge queue: waiting for it to land."
  deadline=$(( start + ${BOT_PUSH_ENQUEUE_TIMEOUT_MIN:-120} * 60 ))
  while :; do
    state="$(gh pr view "$pr" --json state,mergeCommit --jq '.state + " " + (.mergeCommit.oid // "")' 2>/dev/null || true)"
    case "$state" in
      MERGED\ ?*)
        sha="${state#MERGED }"
        [ -n "${BOT_PUSH_RESULT_FILE:-}" ] && printf '%s\n' "$sha" > "$BOT_PUSH_RESULT_FILE"
        echo "$what PR #$pr landed as $sha."
        return 0 ;;
      CLOSED*)
        echo "$what PR #$pr left the queue without merging: the next tick starts over."
        git push origin --delete "$branch" >/dev/null 2>&1 || true
        return 4 ;;
    esac
    now="$(date +%s)"
    if [ "$seen_verdict" = 0 ]; then
      if ! sha_head="$(gh pr view "$pr" --json headRefOid --jq .headRefOid)" || [ -z "$sha_head" ]; then
        echo "::warning::$what PR #$pr: its head commit cannot be read, guard skipped on this poll."
      elif ! ci_runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=$sha_head&event=pull_request" --jq "[.workflow_runs[] | select(.head_sha == \"$sha_head\" and .event == \"pull_request\")] | length")"; then
        echo "::warning::$what PR #$pr: the CI runs of its commit cannot be read (error above), guard skipped on this poll."
      elif [ "$ci_runs" -gt 0 ]; then
        seen_verdict=1
      elif [ "$now" -ge $(( start + guard_s )) ]; then
        abort_pr "$pr" "$branch" "no CI run on the PR commit after ${BOT_PUSH_GUARD_MIN:-15} min (the token's events start no CI?)."
        return 4
      fi
    fi
    if [ "$seen_verdict" = 1 ]; then
      # Only ci.yml carries the required check; other pull_request workflows do not count.
      read -r run_id attempt conclusion <<< "$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?head_sha=$sha_head&event=pull_request" \
        --jq '.workflow_runs[0] // empty | select(.status == "completed") | "\(.id) \(.run_attempt) \(.conclusion)"' 2>/dev/null || true)"
      case "${conclusion:-}" in
        failure|timed_out|cancelled|startup_failure)
          if [ "$attempt" -gt 1 ]; then
            abort_pr "$pr" "$branch" "CI is red ($conclusion) after a re-run of the failed jobs."
            return 4
          fi
          # The API can still show the old attempt for a poll or two: ask only once.
          if [ "$reran" != "$run_id" ]; then
            if ! gh api -X POST "repos/${GITHUB_REPOSITORY}/actions/runs/$run_id/rerun-failed-jobs" >/dev/null 2>&1; then
              abort_pr "$pr" "$branch" "CI is red ($conclusion) and the re-run was refused (token needs actions: write?)."
              return 4
            fi
            reran="$run_id"
            echo "::warning::$what PR #$pr: CI is red ($conclusion), failed jobs re-run once."
          fi ;;
      esac
      # The clock runs only while the entry awaits checks: a PR waiting its turn
      # (QUEUED) has no group yet, so no merge_group run is expected from it.
      # A read that fails judges nothing on this poll and is logged.
      if ! entry="$(queue_entry_state "$pr")"; then
        echo "::warning::$what PR #$pr: its merge queue entry cannot be read (error above), guard skipped on this poll."
      elif [ "$entry" != "AWAITING_CHECKS" ]; then
        [ "$queued_at" != "built" ] && queued_at=""
      else
        [ -z "$queued_at" ] && queued_at="$now"
        if ! head="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs?event=merge_group&per_page=100" \
          --jq "[.workflow_runs[] | select(.head_branch | startswith(\"gh-readonly-queue/main/pr-$pr-\"))] | length")"; then
          echo "::warning::$what PR #$pr: the merge_group runs cannot be read (error above), guard skipped on this poll."
        elif [ "$head" -gt 0 ]; then
          queued_at="built"
        elif [ "$queued_at" != "built" ] && [ "$now" -ge $(( queued_at + guard_s )) ]; then
          abort_pr "$pr" "$branch" "awaiting checks for ${BOT_PUSH_GUARD_MIN:-15} min and its group has no merge_group run: it would block every card."
          return 4
        fi
      fi
    fi
    if [ "$now" -ge "$deadline" ]; then
      echo "$what PR #$pr still queued at the deadline: the next tick resumes waiting on it."
      return 4
    fi
    sleep "${BOT_PUSH_POLL_SEC:-60}"
  done
}

if [ "${BOT_PUSH_RESUME:-}" = "1" ]; then
  enqueue_and_wait
  exit $?
fi

if [ "${BOT_PUSH_WAIT_QUEUE:-}" = "1" ]; then
  if ! groups="$(queue_size)"; then
    echo "::error::the merge queue of main cannot be read (GH_TOKEN, permissions or GitHub): the $what was NOT pushed, a push now could restart every group in the queue."
    exit 1
  fi
  if [ "$groups" -gt 0 ]; then
    if [ "${BOT_PUSH_ENQUEUE:-}" = "1" ]; then
      echo "merge queue of main has $groups group(s): the $what enters the queue as a PR."
      enqueue_and_wait
      exit $?
    fi
    echo "merge queue of main has $groups group(s): $what not pushed, the next tick retries."
    exit 4
  fi
fi

publish main
exit $?
