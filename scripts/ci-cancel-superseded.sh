#!/usr/bin/env bash
# Cancel the CI runs nobody will ever read: merge groups the queue has invalidated, and runs
# of pull requests that are closed.
#
#   ci-cancel-superseded.sh sweep          every rule below, over the active runs of the repo
#   ci-cancel-superseded.sh pr <number> <head sha> <head repo> <head ref> <closed at>
#                                          the runs of one pull request that just closed
#   ci-cancel-superseded.sh dequeued <number> <at>   the merge groups of a PR that left the queue at that time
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
#  2. a merge group whose ref is gone and whose commit is NOT on main: invalidated, cancelled
#     (a merged group's ref is gone too, but its commit is main's: never touched);
#  3. a pull_request run of a closed pull request, created BEFORE it closed: cancelled.
# Never a pull_request run of an open PR, even one the queue is testing: its head run is the
# PR's own check, and the PR needs it again when its group fails or it leaves the queue.
#
# WHICH RUNS ARE A CLOSED PR'S (review of 17/12, rule 3). Never by commit alone: a redelivery
# opens the new PR and closes the old one seconds later ON THE SAME COMMIT (#3870 and #3882),
# and the new PR's CI must run. Never by branch name alone: a fork's `main` is every fork's.
# GitHub lists no pull request on the runs of a closed PR (`pull_requests: []`, also on every
# fork run), so a run is the closed PR's when it lists that PR alone, or when it lists none and
# its head (repository, branch, commit) is the PR's head and NO open PR has that head. A run
# created at or after the close is not one: the close itself starts runs (pr-overlap.yml drops
# the stale labels on `closed`).
#
# Cancelled with force-cancel: an `always()` job (verdict) of a dead run would still take a
# hosted slot to print a red nobody reads.
#
# Needs GH_TOKEN (actions: write, pull-requests: read) and GITHUB_REPOSITORY. DRY_RUN=1 prints
# what it would cancel. EVERY API FAILURE SKIPS THAT RUN: a comparison with main, a ref, a pull
# request list that cannot be read never ends in a cancel.
set -uo pipefail

BASE=${BASE:-main}
MAX_PR_CALLS=${MAX_PR_CALLS:-30}   # open-PR lookups one call may spend (rule 3)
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

# 0 main contains the commit (the group was merged), 1 it does not, 2 unknown (API error, an
# answer without a status): only 1 lets a merge group be cancelled.
on_base() {  # <sha>
  local out st
  out=$(gh_api GET "/compare/$1...$BASE" 2>/dev/null) || return 2
  st=$(jq -r '.status // empty' <<<"$out" 2>/dev/null) || return 2
  case $st in ahead | identical) return 0 ;; behind | diverged) return 1 ;; *) return 2 ;; esac
}

# 0 an open PR has this head, 1 none has, 2 unknown.
open_pr_at() {  # <head repo full name> <head ref>
  local out q
  q=$(jq -rn --arg h "${1%%/*}:$2" '$h | @uri')
  out=$(gh_api GET "/pulls?state=open&per_page=10&head=$q" 2>/dev/null) || return 2
  jq -e 'type == "array"' <<<"$out" >/dev/null 2>&1 || return 2
  jq -e 'length > 0' <<<"$out" >/dev/null 2>&1 && return 0
  return 1
}

cancel() {  # <run id> <why>
  if [ "${DRY_RUN:-}" = 1 ]; then echo "would cancel run $1: $2"; return 0; fi
  if gh_api POST "/actions/runs/$1/force-cancel" >/dev/null 2>&1 || gh_api POST "/actions/runs/$1/cancel" >/dev/null 2>&1; then
    echo "cancelled run $1: $2"
  else
    echo "::warning::run $1 not cancelled ($2)"
  fi
}

# A merge group run, cancelled only when main surely does not contain its commit.
cancel_group() {  # <run id> <sha> <why>
  local st
  on_base "$2"; st=$?
  case $st in
    1) cancel "$1" "$3" ;;
    0) echo "run $1 kept: its commit is on $BASE (merged)" ;;
    *) echo "::warning::run $1 kept: $BASE not comparable with $2 ($3)" ;;
  esac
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

# The pull_request runs of the closed PRs given, one line each: "<id> <number> by-number" or
# "<id> <number> by-head <head repo> <head ref>" (the caller still checks no open PR has that
# head). Closed PRs as the REST API gives them: [{number, closed_at, head: {sha, ref, repo}}].
closed_pr_runs() {  # <runs json> <closed prs json>
  jq -r --argjson closed "$2" '
    .[] | . as $r | select(.event == "pull_request") | $closed[] | . as $c
    | select($c.closed_at != null and $r.created_at != null and $r.created_at < $c.closed_at)
    | (($r.pull_requests // []) | map(.number)) as $listed
    | if ($listed | length) > 0 then
        select($listed | all(. == $c.number)) | "\($r.id) \($c.number) by-number"
      else
        select($c.head.repo.full_name != null and $r.head_repository.full_name == $c.head.repo.full_name
          and $r.head_branch == $c.head.ref and $r.head_sha == $c.head.sha)
        | "\($r.id) \($c.number) by-head \($c.head.repo.full_name) \($c.head.ref)"
      end' <<<"$1" 2>/dev/null | sort -u -k1,1n
}

# Rule 3 over the lines of closed_pr_runs. One open-PR lookup per head, capped.
cancel_closed_pr_runs() {  # <lines>
  local id n how repo ref st calls=0 seen=" "
  declare -A open=()
  while read -r id n how repo ref; do
    [ -n "$id" ] || continue
    if [ "$how" = by-head ]; then
      if [ -z "${open[$repo:$ref]:-}" ]; then
        calls=$((calls + 1))
        if [ "$calls" -gt "$MAX_PR_CALLS" ]; then open[$repo:$ref]=2
        else open_pr_at "$repo" "$ref"; open[$repo:$ref]=$?; fi
      fi
      st=${open[$repo:$ref]}
      [ "$st" = 1 ] || { echo "run $id kept: an open PR has its head $repo:$ref, or that is unknown"; continue; }
    fi
    case $seen in *" $id "*) continue ;; esac
    seen="$seen$id "
    cancel "$id" "PR #$n is closed (pull_request run, $how)"
  done <<<"$1"
}

sweep() {
  local runs groups id n sha branch st closed
  runs=$(active_runs) || { echo "::warning::runs not read, nothing cancelled"; return 0; }
  groups=$(groups_of "$runs") || groups='[]'
  # Rule 1: every group but the newest of its PR.
  jq -r 'group_by(.n)[] | sort_by(.created_at) | .[:-1][] | "\(.id) \(.n)"' <<<"$groups" |
    while read -r id n; do cancel "$id" "merge group of #$n superseded by a newer one"; done
  # Rule 2: the newest of each PR, when its ref is gone and it was not merged.
  while read -r id n sha branch; do
    [ -n "$id" ] || continue
    ref_state "$branch"; st=$?
    [ "$st" = 1 ] || continue
    cancel_group "$id" "$sha" "merge group of #$n invalidated (ref $branch gone)"
  done < <(jq -r 'group_by(.n)[] | sort_by(.created_at) | last | "\(.id) \(.n) \(.sha) \(.branch)"' <<<"$groups")
  # Rule 3: pull_request runs of the pull requests closed lately. One call for the list.
  jq -e 'any(.[]; .event == "pull_request")' <<<"$runs" >/dev/null 2>&1 || return 0
  closed=$(gh_api GET "/pulls?state=closed&sort=updated&direction=desc&per_page=100" 2>/dev/null) &&
    jq -e 'type == "array"' <<<"$closed" >/dev/null 2>&1 ||
    { echo "::warning::closed pull requests not read, no pull_request run cancelled"; return 0; }
  cancel_closed_pr_runs "$(closed_pr_runs "$runs" "$closed")"
}

# A PR just closed: its pull_request runs (rule 3, its head from the event) and its CI merge
# group runs (the close dequeued it; one whose commit is on main merged and stays).
pr_closed() {  # <number> <head sha> <head repo> <head ref> <closed at>
  local n=$1 sha=${2:-} repo=${3:-} ref=${4:-} at=${5:-} runs closed id
  runs=$(active_runs) || { echo "::warning::runs not read, nothing cancelled"; return 0; }
  jq -r --argjson n "$n" --arg path "$CI_PATH" '.[] | select(.event == "merge_group" and .path == $path
      and (.head_branch | test("^gh-readonly-queue/[^/]+/pr-\($n)-"))) | "\(.id) \(.head_sha)"' <<<"$runs" |
    while read -r id sha; do cancel_group "$id" "$sha" "PR #$n closed (merge group run)"; done
  [ -n "$at" ] || { echo "::warning::no close time for #$n, no pull_request run cancelled"; return 0; }
  closed=$(jq -cn --argjson n "$n" --arg at "$at" --arg sha "$sha" --arg repo "$repo" --arg ref "$ref" \
    '[{number: $n, closed_at: $at, head: {sha: $sha, ref: $ref, repo: (if $repo == "" then null else {full_name: $repo} end)}}]')
  cancel_closed_pr_runs "$(closed_pr_runs "$runs" "$closed")"
}

# A PR just left the merge queue (dequeued: removed by hand, its group or one ahead failed, a
# conflict): its merge group runs are dead. The fast path of rule 2, for the case no new group
# announces (the PR at the tail of the queue): without it only the 5-minute schedule, which
# GitHub runs late under load, would catch them. Its pull_request runs stay: the PR is open.
# A group whose commit is on main merged (GitHub also dequeues a PR when it merges): untouched,
# and so is one whose comparison with main cannot be read.
#
# Only runs created BEFORE it left: a PR put back at once has a new group by the time this job gets
# a runner. 24/12, #5375: out and back in at 00:42:23Z, the group of 00:42:40Z cancelled at 00:43:42Z
# by the exit, and the head of the queue waited for a run that no longer existed.
pr_dequeued() {  # <number> <dequeued at>
  local n=$1 at=${2:-} runs id sha
  [ -n "$at" ] || { echo "::warning::no time for the exit of #$n, nothing cancelled"; return 0; }
  runs=$(active_runs) || { echo "::warning::runs not read, nothing cancelled"; return 0; }
  jq -r --argjson n "$n" --arg at "$at" --arg path "$CI_PATH" '.[] | select(.event == "merge_group" and .path == $path and .created_at < $at
      and (.head_branch | test("^gh-readonly-queue/[^/]+/pr-\($n)-"))) | "\(.id) \(.head_sha)"' <<<"$runs" |
    while read -r id sha; do cancel_group "$id" "$sha" "PR #$n left the merge queue (merge group run)"; done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    sweep) sweep ;;
    pr) pr_closed "${2:?pr number}" "${3:-}" "${4:-}" "${5:-}" "${6:-}" ;;
    dequeued) pr_dequeued "${2:?pr number}" "${3:-}" ;;
    *) echo "usage: $0 sweep | pr <number> <head sha> <head repo> <head ref> <closed at> | dequeued <number> <at>" >&2; exit 2 ;;
  esac
fi
