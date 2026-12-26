#!/usr/bin/env bash
# Re-runs a run (CI, Sidecar smoke, channels) whose ONLY red is a job GitHub never gave a runner to.
# Measured 10/12 on 245 macOS jobs: 16 were cancelled by GitHub itself after ~43 min in
# the queue ("The job was not acquired by Runner of type hosted even after multiple
# attempts", macOS arm64 capacity), with no step run. That is no verdict on the code,
# yet it turned the pull request red and someone had to press re-run by hand.
#
# Usage: ci-rerun-starved.sh <run id>    (needs GITHUB_REPOSITORY and a token for gh)
# Exit 0 also when it decides not to re-run: it prints why.
set -euo pipefail

repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY missing}
max_attempt=${MAX_ATTEMPT:-3}
starved_text='was not acquired by Runner'

# One seam for the test: a fake gh_api replaces this function.
gh_api() { gh api "repos/$repo/$1"; }

# Jobs that block the verdict: anything that ended neither green nor skipped.
red_jobs() { jq '[.jobs[] | select(.conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral")]'; }

# Jobs of ci.yml that only summarise their `needs`: a starved need turns them into a
# `failure` with no annotation of their own, which is not a second red (run 51309209216,
# `changes` never placed, `verdict` red). Only a failure is set aside: a cancelled one is
# judged like any other job. A real red behind a summary is still in the list itself.
drop_derived() { jq '[.[] | select((.conclusion == "failure" and (.name == "verdict" or .name == "check" or .name == "unit")) | not)]'; }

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
  latest=$(gh_api "actions/workflows/$workflow/runs?branch=$branch&event=$event&per_page=1" | jq -r '.workflow_runs[0].id')
  if [ "$latest" != "$run_id" ]; then echo "run $run_id superseded by $latest: no re-run"; return 0; fi

  jobs=$(gh_api "actions/runs/$run_id/attempts/$attempt/jobs?per_page=100")
  red=$(red_jobs <<<"$jobs")
  if [ "$(jq length <<<"$red")" = 0 ]; then echo "run $run_id: no red job"; return 0; fi
  # Only GitHub's own annotation tells starvation apart: a human cancel ("The run was
  # canceled by @...") has the same shape (no runner, no step) and must stay cancelled.
  # Failures first, so a real red stops at the first call.
  own=$(drop_derived <<<"$red")
  # Summaries alone are a red nobody starved: at least one job must carry the annotation.
  if [ "$(jq length <<<"$own")" = 0 ]; then echo "run $run_id: only summary jobs are red: no re-run"; return 0; fi
  ids=$(jq -r 'sort_by(.conclusion == "cancelled") | .[].id' <<<"$own")
  for id in $ids; do
    msg=$(gh_api "check-runs/$id/annotations" | jq -r '[.[].message] | join(" ")')
    case "$msg" in
      *"$starved_text"*) ;;
      *) echo "run $run_id: job $id is a real red or a human cancel: no re-run"; return 0 ;;
    esac
  done

  echo "run $run_id: $(jq -r '[.[].name] | join(", ")' <<<"$own") never got a runner: re-running"
  gh_api_rerun "$run_id"
}

gh_api_rerun() { gh api -X POST "repos/$repo/actions/runs/$1/rerun-failed-jobs" >/dev/null; }

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
