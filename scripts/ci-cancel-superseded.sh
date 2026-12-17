#!/usr/bin/env bash
# Cancel the CI runs nobody will ever read: merge groups the queue has invalidated, and runs
# of pull requests that are closed or that the merge queue is already testing.
#
#   ci-cancel-superseded.sh sweep          every rule below, over the active runs of the repo
#   ci-cancel-superseded.sh pr <number> [head sha]   the runs of one pull request (just closed)
#   ci-cancel-superseded.sh dequeued <number>        the merge groups of a PR that left the queue
#
# WHY (17/12/2026, card ba91c2b0). When the merge queue invalidates a group (a PR ahead of it
# failed, was dequeued, or a new group was built) it deletes the group's ref
# `gh-readonly-queue/main/pr-<N>-<sha>` and builds a new one, but the run of the old group goes
# on, holding runners: the pilot cancelled 5 of them by hand at 07:05Z, and at 08:30 a
# superseded group of #3820 (06:24Z) was still queued while the new groups of #3830, #3820,
# #3836 and #3829 waited. Closed pull requests (#3857, #3862: old branches of a card delivered
# three times in three minutes) still ran the whole CI.
#
# `concurrency` cannot do this for a merge group: the group key would have to be the PR
# number, and a workflow expression has no way to cut it out of the ref (no split, no regex);
# one group for every merge group would cancel the valid groups the queue runs side by side.
#
# The rules, each one about a run that is queued or in progress:
#  1. a merge group whose PR has a NEWER merge group run: superseded, cancelled;
#  2. a merge group whose ref is gone and whose commit is not on main: invalidated, cancelled
#     (a merged group's ref is gone too, but its commit is main's: never touched);
#  3. a pull_request run of a closed pull request: cancelled;
#  4. MERGE GROUPS BEFORE PULL REQUESTS: a pull_request run of CI for a PR the queue is testing
#     right now (a live merge group of that PR, created after the run): the group tests the
#     same change merged on main with the whole suite, so the PR run only takes runners from it.
# Cancelled with force-cancel: an `always()` job (verdict) of a dead run would still take a
# hosted slot to print a red nobody reads.
#
# Needs GH_TOKEN (actions: write, pull-requests: read) and GITHUB_REPOSITORY. DRY_RUN=1 prints
# what it would cancel. Every API failure skips that run: this never cancels on a guess.
set -uo pipefail

BASE=${BASE:-main}
MAX_PR_CALLS=${MAX_PR_CALLS:-30}   # GETs of pull requests one sweep may spend (rule 3)
CI_PATH=${CI_PATH:-.github/workflows/ci.yml}

gh_api() {  # <method> <path in this repo>: the GitHub REST API, overridden by the test
  curl -fsS -X "$1" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY$2"
}

# 0 the ref exists, 1 it is gone (404), 2 unknown. Overridden by the test.
ref_state() {  # <branch>
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $GH_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY/git/ref/heads/$1" 2>/dev/null) || return 2
  case $code in 200) return 0 ;; 404) return 1 ;; *) return 2 ;; esac
}

on_base() {  # <sha>: true when main contains it (the group was merged)
  gh_api GET "/compare/$1...$BASE" 2>/dev/null | jq -e '.status == "ahead" or .status == "identical"' >/dev/null 2>&1
}

cancel() {  # <run id> <why>
  if [ "${DRY_RUN:-}" = 1 ]; then echo "would cancel run $1: $2"; return 0; fi
  if gh_api POST "/actions/runs/$1/force-cancel" >/dev/null 2>&1 || gh_api POST "/actions/runs/$1/cancel" >/dev/null 2>&1; then
    echo "cancelled run $1: $2"
  else
    echo "::warning::run $1 not cancelled ($2)"
  fi
}

active_runs() {  # [query]: the queued and in-progress runs, one JSON array
  local q=${1:-} s
  for s in queued in_progress waiting pending requested; do
    gh_api GET "/actions/runs?status=$s&per_page=100$q" || return 1
  done | jq -s '[.[].workflow_runs[]?] | unique_by(.id)'
}

# The merge group runs, with the PR number cut out of the ref: [{id, n, sha, branch, created_at}].
# Only runs of CI: this sweeper and any other workflow on merge_group run on the same ref, and
# counting them would make the CI run of a live group look "older" than its own sweeper run.
groups_of() {  # <runs json>
  jq --arg path "$CI_PATH" '[.[] | select(.event == "merge_group" and .path == $path) | (.head_branch | capture("^gh-readonly-queue/[^/]+/pr-(?<n>[0-9]+)-")) as $m
    | {id, n: ($m.n | tonumber), sha: .head_sha, branch: .head_branch, created_at}]' <<<"$1" 2>/dev/null
}

sweep() {
  local runs groups live id n sha branch pr calls=0 st
  runs=$(active_runs) || { echo "::warning::runs not read, nothing cancelled"; return 0; }
  groups=$(groups_of "$runs") || groups='[]'
  # Rule 1: every group but the newest of its PR.
  jq -r 'group_by(.n)[] | sort_by(.created_at) | .[:-1][] | "\(.id) \(.n)"' <<<"$groups" |
    while read -r id n; do cancel "$id" "merge group of #$n superseded by a newer one"; done
  # Rule 2: the newest of each PR, when its ref is gone and it was not merged.
  live='[]'
  while read -r id n sha branch; do
    [ -n "$id" ] || continue
    ref_state "$branch"; st=$?
    if [ "$st" = 1 ] && ! on_base "$sha"; then
      cancel "$id" "merge group of #$n invalidated (ref $branch gone)"
    elif [ "$st" = 0 ]; then
      live=$(jq --argjson n "$n" --arg c "$(jq -r --argjson id "$id" '.[] | select(.id == $id) | .created_at' <<<"$groups")" '. + [{n: $n, created_at: $c}]' <<<"$live")
    fi
  done < <(jq -r 'group_by(.n)[] | sort_by(.created_at) | last | "\(.id) \(.n) \(.sha) \(.branch)"' <<<"$groups")
  # Rules 3 and 4: pull_request runs. One GET per distinct PR, capped.
  for pr in $(jq -r '[.[] | select(.event == "pull_request") | .pull_requests[0].number // empty] | unique | .[]' <<<"$runs"); do
    # Rule 4 first: it needs no call.
    jq -r --argjson n "$pr" --argjson live "$live" --arg path "$CI_PATH" '
      ($live | map(select(.n == $n)) | map(.created_at) | max) as $g
      | .[] | select(.event == "pull_request" and .path == $path and (.pull_requests[0].number // -1) == $n
          and $g != null and .created_at < $g) | .id' <<<"$runs" |
      while read -r id; do cancel "$id" "PR #$pr is in the merge queue: its merge group runs the whole suite"; done
    calls=$((calls + 1)); [ "$calls" -le "$MAX_PR_CALLS" ] || continue
    [ "$(gh_api GET "/pulls/$pr" 2>/dev/null | jq -r '.state // empty')" = closed ] || continue
    jq -r --argjson n "$pr" '.[] | select(.event == "pull_request" and (.pull_requests[0].number // -1) == $n) | .id' <<<"$runs" |
      while read -r id; do cancel "$id" "PR #$pr is closed"; done
  done
}

# A PR just closed: its pull_request runs (by number, or by head commit for a fork's run, which
# lists no pull request; never by branch name, a fork's `main` is every fork's) and its merge
# groups (the close dequeued it).
pr_closed() {  # <number> [head sha]
  local n=$1 sha=${2:-} runs
  runs=$(active_runs) || { echo "::warning::runs not read, nothing cancelled"; return 0; }
  jq -r --argjson n "$n" --arg s "$sha" '.[] | select(
      (.event == "pull_request" and ((.pull_requests[0].number // -1) == $n or ($s != "" and .head_sha == $s)))
      or (.event == "merge_group" and (.head_branch | test("^gh-readonly-queue/[^/]+/pr-\($n)-"))))
    | "\(.id) \(.event)"' <<<"$runs" |
    while read -r id ev; do cancel "$id" "PR #$n closed ($ev run)"; done
}

# A PR just left the merge queue (dequeued: removed by hand, its group or one ahead failed, a
# conflict): its merge group runs are dead. The fast path of rule 2, for the case no new group
# announces (the PR at the tail of the queue): without it only the 5-minute schedule, which
# GitHub runs late under load, would catch them. Its pull_request runs stay: the PR is open.
# A group whose commit is on main merged (GitHub also dequeues a PR when it merges): untouched.
pr_dequeued() {  # <number>
  local n=$1 runs id sha
  runs=$(active_runs) || { echo "::warning::runs not read, nothing cancelled"; return 0; }
  jq -r --argjson n "$n" --arg path "$CI_PATH" '.[] | select(.event == "merge_group" and .path == $path
      and (.head_branch | test("^gh-readonly-queue/[^/]+/pr-\($n)-"))) | "\(.id) \(.head_sha)"' <<<"$runs" |
    while read -r id sha; do
      on_base "$sha" && continue
      cancel "$id" "PR #$n left the merge queue (merge group run)"
    done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    sweep) sweep ;;
    pr) pr_closed "${2:?pr number}" "${3:-}" ;;
    dequeued) pr_dequeued "${2:?pr number}" ;;
    *) echo "usage: $0 sweep | pr <number> [head sha] | dequeued <number>" >&2; exit 2 ;;
  esac
fi
