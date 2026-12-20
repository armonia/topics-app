#!/usr/bin/env bash
# Cancel a merge group run whose jobs wait on a booking label no runner can serve, so the queue
# builds the group again and `e2e placement` / `e2e lane check` pick a lane afresh.
#
#   ci-stranded-booking.sh sweep      one look at every active merge group run of the repository
#
# WHY (18/12/2026, 18:57-20:27): the merge queue stopped for 90 minutes. The head group (PR #4095,
# run 50354478819) had e2e (1) and e2e (2) queued on its booking label pn-50354478819-1 and no
# runner carried it: the bookable runners were taken by the group behind, then two of them were
# paused by the ci-governor (swap full on the node). The group behind (#3994) ran its shards on
# GitHub, but GitHub merges in order, so everything waited for the head. Only a cancel by hand
# unblocked it.
#
# `e2e lane check` (scripts/e2e-lane.sh) decides the lane ONCE, right before the shards exist; its
# fall back to GitHub holds only at that moment. A job's `runs-on` is fixed when the job is
# created, and its `timeout-minutes` counts only once it has started, never in the queue. So
# nothing inside the run can free a job stranded on its booking label later: this check, from
# outside the run, on a GitHub-hosted runner (the bookable ones can all be taken), can.
#
# THE RULE. A job of an active merge group run is STRANDED when it is queued, has been queued for
# STRANDED_MIN minutes or more (`created_at`), and asks for a booking label (BOOKING_PREFIX*) that
# no runner serves: no runner carrying it is online and idle, and none is online and running a job
# of that same run (that one takes the next job when it ends: a long shard is no stranding). A run
# with a stranded job is cancelled, and the cancel is logged with the job, the label and the wait.
#
# NEVER ON A GUESS: runners that cannot be read cancel nothing (a stranded label cannot be told
# from an API hiccup), and a run whose jobs cannot be read is skipped. The same holds for a
# partial list: one page is read (100), and when `total_count` says there are more, a runner of
# the label (or the runner of a shard of the run) may be on the page not read, so nothing is
# judged on it. DRY_RUN=1 prints only.
#
# Env: GH_TOKEN (runners: repository admin), JOBS_TOKEN (runs, jobs and the cancel: actions write,
# github.token is enough; GH_TOKEN when unset), GITHUB_REPOSITORY.
# Knobs: STRANDED_MIN (10), BOOKING_PREFIX (pn-), DRY_RUN (unset).
set -uo pipefail

STRANDED_MIN=${STRANDED_MIN:-10}
BOOKING_PREFIX=${BOOKING_PREFIX:-pn-}

gh_api() {  # <method> <path in this repo> [token]: the GitHub REST API, overridden by the test
  curl -fsS -X "$1" -H "Authorization: Bearer ${3:-$GH_TOKEN}" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY$2"
}
now() { date +%s; }

jobs_api() { gh_api "$1" "$2" "${JOBS_TOKEN:-$GH_TOKEN}"; }

# The active merge group runs, one "<id> <attempt> <pr>" per line (<pr> is cut out of the
# gh-readonly-queue/<base>/pr-<n>-<sha> ref, "?" when absent). A run with a job waiting on a
# runner is `in_progress` once any job started, `queued` before: both are read.
active_runs() {
  local st page
  for st in queued in_progress; do
    page=$(jobs_api GET "/actions/runs?event=merge_group&status=$st&per_page=100") || return 1
    jq -r '.workflow_runs[]?
      | "\(.id) \(.run_attempt // 1) \((.head_branch // "") | capture("/pr-(?<n>[0-9]+)-").n // "?")"' <<<"$page" || return 1
  done
}

# True when the page holds every item: `total_count` (when given) is not above the items read.
complete() {  # <page json> <array key>
  jq -e --arg k "$2" '(.total_count // (.[$k] | length)) <= (.[$k] | length)' <<<"$1" >/dev/null 2>&1
}

# The stranded jobs of one run, one JSON object per line: {name, label, waited_s}.
stranded_jobs() {  # <jobs json> <runners json> <now>
  jq -c --argjson runners "$2" --argjson now "$3" --argjson min "$STRANDED_MIN" --arg p "$BOOKING_PREFIX" '
    ([.jobs[]? | select(.status == "in_progress") | .runner_name // empty]) as $mine
    | .jobs[]?
    | select(.status == "queued")
    | (.created_at | fromdateiso8601) as $t
    | select($now - $t >= $min * 60)
    | . as $job
    | [.labels[]? | select(startswith($p))][]
    | . as $l
    | select(
        any($runners.runners[]?;
          .status == "online" and any(.labels[]?; .name == $l)
          and ((.busy | not) or (.name as $n | any($mine[]; . == $n))))
        | not)
    | {name: $job.name, label: $l, waited_s: ($now - $t)}' <<<"$1"
}

sweep() {
  local runners runs id attempt pr jobs found t
  # Runners first: unreadable, nothing can be judged stranded.
  if ! runners=$(gh_api GET "/actions/runners?per_page=100") \
    || ! jq -e '.runners | type == "array"' <<<"$runners" >/dev/null 2>&1; then
    echo "stranded: runners unreadable, nothing cancelled"; return 0
  fi
  complete "$runners" runners || { echo "stranded: runners list partial, nothing cancelled"; return 0; }
  runs=$(active_runs) || { echo "stranded: runs unreadable, nothing cancelled"; return 0; }
  [ -n "$runs" ] || { echo "stranded: no active merge group run"; return 0; }
  t=$(now)
  while read -r id attempt pr; do
    [ -n "$id" ] || continue
    jobs=$(jobs_api GET "/actions/runs/$id/attempts/$attempt/jobs?per_page=100") \
      || { echo "stranded: jobs of run $id unreadable, skipped"; continue; }
    complete "$jobs" jobs || { echo "stranded: jobs of run $id partial, skipped"; continue; }
    found=$(stranded_jobs "$jobs" "$runners" "$t") || { echo "stranded: jobs of run $id unparsable, skipped"; continue; }
    if [ -z "$found" ]; then echo "stranded: run $id ok"; continue; fi
    while read -r j; do
      echo "::warning title=merge group stranded on a booking::run $id: $(jq -r '"\(.name) queued \(.waited_s / 60 | floor) min on \(.label), no runner of it online and free"' <<<"$j")"
    done <<<"$found"
    if [ -n "${DRY_RUN:-}" ]; then echo "stranded: run $id would be cancelled (DRY_RUN)"; continue; fi
    if jobs_api POST "/actions/runs/$id/cancel" >/dev/null; then
      # A cancelled required check may drop the PR from the queue instead of a rebuild of the
      # group (ci-rerun-starved.sh): the log names the PR to put back.
      echo "::warning title=merge group cancelled::run $id (PR #$pr) cancelled: stranded on a booking. If PR #$pr left the merge queue, put it back."
      echo "stranded: run $id (PR #$pr) cancelled, the queue builds the group again with a fresh lane"
    else
      echo "stranded: cancel of run $id failed"
    fi
  done <<<"$runs"
}

main() {
  case "${1:-}" in
    sweep) sweep ;;
    *) echo "usage: $0 sweep" >&2; return 2 ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
