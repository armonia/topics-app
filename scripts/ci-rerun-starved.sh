#!/usr/bin/env bash
# Re-runs a run (a pull request check, or the app release) whose ONLY red is a job that judged nothing: GitHub
# never gave it a runner, or its checkout hung until the job's time limit.
# Measured 10/12 on 245 macOS jobs: 16 were cancelled by GitHub itself after ~43 min in
# the queue ("The job was not acquired by Runner of type hosted even after multiple
# attempts", macOS arm64 capacity), with no step run. That is no verdict on the code,
# yet it turned the pull request red and someone had to press re-run by hand.
# Measured 26/12: `unit-scope` spent 301 s and `changes` 605 s on actions/checkout and were
# cancelled at `timeout-minutes` (runs 51994720409 and 51985586746), with no test run.
#
# Usage: ci-rerun-starved.sh <run id>    (needs GITHUB_REPOSITORY and a token for gh)
# Exit 0 also when it decides not to re-run: it prints why.
set -euo pipefail

repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY missing}
max_attempt=${MAX_ATTEMPT:-3}
starved_text='was not acquired by Runner'
expired_text='exceeded the maximum execution time'

# One seam for the test: a fake gh_api replaces this function.
gh_api() { gh api "repos/$repo/$1"; }

# Jobs that block the verdict: anything that ended neither green nor skipped.
red_jobs() { jq '[.jobs[] | select(.conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral")]'; }

# Jobs of ci.yml that only summarise their `needs`: a starved need turns them into a
# `failure` with no annotation of their own, which is not a second red (run 51309209216,
# `changes` never placed, `verdict` red). Only a failure is set aside: a cancelled one is
# judged like any other job. A real red behind a summary is still in the list itself.
# `release / publish` counts the installers: with no Mac build one is missing, and that is its red.
# `unit` with a preparation of its own ran the unit suite: its red is its own. The one that only added shards up has none.
drop_derived() { jq '[.[] | select((.conclusion == "failure" and (.name == "verdict" or .name == "check" or (.name == "unit" and (any(.steps[]?; .name == "Preparation done") | not)) or .name == "release / publish")) | not)]'; }

# True when the checkout is the one step the cancel cut: an expiry inside any other step, or
# next to a failed one, may be the code's own doing.
only_checkout_cut() {
  jq -e --argjson id "$1" '.[] | select(.id == $id)
    | [.steps[]? | select(.conclusion == "cancelled" or .conclusion == "failure")]
    | length == 1 and .[0].conclusion == "cancelled" and (.[0].name | startswith("Run actions/checkout@"))' >/dev/null
}

# The newest run after this one that started a release, if any. A tick with nothing to ship
# skips the release as a whole, so none of its nested jobs exists.
newer_release() {
  local id
  for id in $(gh_api "actions/workflows/$1/runs?branch=main&per_page=50" | jq -r --argjson me "$2" '.workflow_runs[] | select(.id > $me) | .id'); do
    if gh_api "actions/runs/$id/jobs?per_page=100" | jq -e '[.jobs[] | select(.name | startswith("release / "))] | length > 0' >/dev/null; then echo "$id"; return 0; fi
  done
}

main() {
  local run_id=$1 run attempt branch event conclusion workflow latest jobs red own ids id msg
  run=$(gh_api "actions/runs/$run_id")
  conclusion=$(jq -r '.conclusion' <<<"$run")
  attempt=$(jq -r '.run_attempt' <<<"$run")
  branch=$(jq -r '.head_branch' <<<"$run")
  event=$(jq -r '.event' <<<"$run")
  workflow=$(jq -r '.workflow_id' <<<"$run")

  if [ "$conclusion" = "success" ]; then echo "run $run_id green: nothing to do"; return 0; fi
  # A red merge group is already out of the queue and its ref deleted: a re-run judges a
  # group nobody waits for. The pull request goes back in the queue instead.
  if [ "$event" = "merge_group" ]; then echo "run $run_id is a merge group: the queue dropped it, no re-run"; return 0; fi
  if [ "$attempt" -ge "$max_attempt" ]; then echo "run $run_id at attempt $attempt: no more re-runs"; return 0; fi

  # A newer run on the same branch already judges the code. On a pull request re-running
  # the old one would also cancel the new one (same concurrency group, cancel-in-progress);
  # on main the newer commit contains this one, and main judges only its tip.
  # A release is different: the next tick is always newer and ships nothing. Only a newer
  # release supersedes it, and then for good: publishing the older one would make it the latest.
  if [ "$(jq -r '.name' <<<"$run")" = "Auto-bump" ]; then
    latest=$(newer_release "$workflow" "$run_id")
    latest=${latest:-$run_id}
  else
    latest=$(gh_api "actions/workflows/$workflow/runs?branch=$branch&event=$event&per_page=1" | jq -r '.workflow_runs[0].id')
  fi
  if [ "$latest" != "$run_id" ]; then echo "run $run_id superseded by $latest: no re-run"; return 0; fi

  jobs=$(gh_api "actions/runs/$run_id/attempts/$attempt/jobs?per_page=100")
  red=$(red_jobs <<<"$jobs")
  if [ "$(jq length <<<"$red")" = 0 ]; then echo "run $run_id: no red job"; return 0; fi
  # Only GitHub's own annotation tells starvation or an expiry apart: a human cancel ("The run
  # was canceled by @...") has the same shape (no runner or one cut step) and must stay cancelled.
  # Failures first, so a real red stops at the first call.
  own=$(drop_derived <<<"$red")
  # Summaries alone are a red nobody starved: at least one job must carry the annotation.
  if [ "$(jq length <<<"$own")" = 0 ]; then echo "run $run_id: only summary jobs are red: no re-run"; return 0; fi
  ids=$(jq -r 'sort_by(.conclusion == "cancelled") | .[].id' <<<"$own")
  for id in $ids; do
    msg=$(gh_api "check-runs/$id/annotations" | jq -r '[.[].message] | join(" ")')
    case "$msg" in
      *"$starved_text"*) ;;
      *"$expired_text"*) only_checkout_cut "$id" <<<"$own" || { echo "run $run_id: job $id ran out of time past its checkout: no re-run"; return 0; } ;;
      *) echo "run $run_id: job $id is a real red or a human cancel: no re-run"; return 0 ;;
    esac
  done

  echo "run $run_id: $(jq -r '[.[].name] | join(", ")' <<<"$own") judged nothing (no runner, or a hung checkout): re-running"
  gh_api_rerun "$run_id"
}

gh_api_rerun() { gh api -X POST "repos/$repo/actions/runs/$1/rerun-failed-jobs" >/dev/null; }

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
