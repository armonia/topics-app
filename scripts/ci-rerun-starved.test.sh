#!/usr/bin/env bash
# Bar of scripts/ci-rerun-starved.sh. Exit 0 = every case holds. No network: a fake
# @covers GATE-35
# gh_api serves JSON from a temp dir. The failure it guards: a real red re-run until it
# turns green by luck, a human cancel undone, or an old run re-run that cancels the new one.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0

starved='{"id":11,"name":"process-groups (macos-latest)","conclusion":"cancelled","runner_name":"","steps":[]}'
human='{"id":12,"name":"process-groups (macos-latest)","conclusion":"cancelled","runner_name":"","steps":[]}'
green='{"id":13,"name":"gates","conclusion":"success","runner_name":"r1","steps":[{"name":"x"}]}'
broken='{"id":14,"name":"gates","conclusion":"failure","runner_name":"r1","steps":[{"name":"x"}]}'
skipped='{"id":16,"name":"tauri (macos-latest)","conclusion":"skipped","runner_name":"","steps":[]}'
# Run 51309209216: `changes` never got a runner, and `verdict` only repeats it.
starved_changes='{"id":11,"name":"changes","conclusion":"cancelled","runner_name":"","steps":[]}'
verdict_red='{"id":17,"name":"verdict","conclusion":"failure","runner_name":"r1","steps":[{"name":"x"}]}'
check_red='{"id":18,"name":"check","conclusion":"failure","runner_name":"r1","steps":[{"name":"x"}]}'
unit_red='{"id":19,"name":"unit","conclusion":"failure","runner_name":"r1","steps":[{"name":"x"}]}'
verdict_human='{"id":12,"name":"verdict","conclusion":"cancelled","runner_name":"","steps":[]}'
# Run 51994720409: `unit-scope` hung on the checkout until the job's time limit.
step_() { printf '{"name":"%s","conclusion":"%s"}' "$1" "$2"; }
job_() { printf '{"id":%s,"name":"unit-scope","conclusion":"cancelled","runner_name":"r3","steps":[%s]}' "$1" "$2"; }
checkout_step='Run actions/checkout@v5'
checkout_expired=$(job_ 20 "$(step_ 'Set up job' success),$(step_ "$checkout_step" cancelled),$(step_ 'Setup Bun' skipped)")
tests_expired=$(job_ 21 "$(step_ "$checkout_step" success),$(step_ 'Unit tests' cancelled)")
checkout_human=$(job_ 22 "$(step_ 'Set up job' success),$(step_ "$checkout_step" cancelled)")
# Run 52645017623, the app release of 30/12: no Mac, so `publish` found an installer missing.
release_created='{"id":23,"name":"release / create-release","conclusion":"success","runner_name":"r4","steps":[{"name":"x"}]}'
release_mac='{"id":11,"name":"release / build (macos-15, --target universal-apple-darwin)","conclusion":"cancelled","runner_name":"","steps":[]}'
release_mac_broken='{"id":14,"name":"release / build (macos-15, --target universal-apple-darwin)","conclusion":"failure","runner_name":"r5","steps":[{"name":"x"}]}'
publish_red='{"id":19,"name":"release / publish","conclusion":"failure","runner_name":"r6","steps":[{"name":"x"}]}'
bump_only='{"id":24,"name":"bump","conclusion":"success","runner_name":"r7","steps":[{"name":"x"}]}'
ran_then_cancelled='{"id":15,"name":"e2e (0)","conclusion":"cancelled","runner_name":"r2","steps":[{"name":"x"}]}'

# case <name> <want: rerun|none> <conclusion> <attempt> <latest id> <jobs json array> [event] [workflow name] [jobs of the latest run]
case_() {
  local name=$1 want=$2 d="$tmp/$1"
  mkdir -p "$d"
  echo "{\"conclusion\":\"$3\",\"run_attempt\":$4,\"head_branch\":\"b\",\"event\":\"${7:-pull_request}\",\"workflow_id\":7,\"name\":\"${8:-CI}\"}" > "$d/run.json"
  echo "{\"jobs\":${9:-[]}}" > "$d/latest-jobs.json"
  echo "{\"workflow_runs\":[{\"id\":$5}]}" > "$d/latest.json"
  echo "{\"jobs\":$6}" > "$d/jobs.json"
  echo '[{"message":"The job was not acquired by Runner of type hosted even after multiple attempts"}]' > "$d/ann-11.json"
  echo '[{"message":"The run was canceled by @someone."}]' > "$d/ann-12.json"
  echo '[]' > "$d/ann-15.json"
  for id in 20 21; do echo '[{"message":"The job has exceeded the maximum execution time of 5m0s"},{"message":"The operation was canceled."}]' > "$d/ann-$id.json"; done
  echo '[{"message":"The run was canceled by @someone."},{"message":"The operation was canceled."}]' > "$d/ann-22.json"
  # A real red and a summary job carry no starvation annotation.
  for id in 14 17 18 19; do echo '[{"message":"Process completed with exit code 1."}]' > "$d/ann-$id.json"; done
  out=$(D=$d GITHUB_REPOSITORY=o/r bash -c '
    source "'"$here"'/ci-rerun-starved.sh"
    gh_api() {
      case "$1" in
        actions/runs/*/attempts/*) cat "$D/jobs.json" ;;
        actions/runs/*/jobs*) cat "$D/latest-jobs.json" ;;
        actions/runs/*) cat "$D/run.json" ;;
        actions/workflows/7/runs*) cat "$D/latest.json" ;;
        # The latest run must be read from the run'"'"'s own workflow (CI or Sidecar smoke).
        actions/workflows/*) echo "{\"workflow_runs\":[{\"id\":999}]}" ;;
        check-runs/*/annotations) id=${1#check-runs/}; cat "$D/ann-${id%%/*}.json" ;;
      esac
    }
    gh_api_rerun() { echo RERUN "$1"; }
    main 100' 2>&1)
  got=none; case "$out" in *"RERUN 100"*) got=rerun ;; esac
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name: got $got want $want ($out)"; fail=1; fi
}

case_ starved-only        rerun cancelled 1 100 "[$starved,$green,$skipped]"
case_ starved-attempt-2   rerun cancelled 2 100 "[$starved,$green]"
case_ human-cancel        none  cancelled 1 100 "[$human,$green]"
case_ real-red-too        none  failure   1 100 "[$starved,$broken]"
case_ ran-then-cancelled  none  cancelled 1 100 "[$ran_then_cancelled]"
case_ superseded          none  cancelled 1 200 "[$starved,$green]"
case_ attempt-cap         none  cancelled 3 100 "[$starved,$green]"
case_ green-run           none  success   1 100 "[$green]"
# A merge group the queue already dropped: re-running it judges nothing anybody waits for.
case_ merge-group-starved none  cancelled 1 100 "[$starved,$green]" merge_group

# Jobs that only summarise their needs are red because of the starved one, not on their own.
case_ starved-and-verdict   rerun failure 1 100 "[$starved_changes,$verdict_red]"
case_ starved-all-summaries rerun failure 1 100 "[$starved_changes,$unit_red,$check_red,$verdict_red]"
case_ starved-verdict-red   none  failure 1 100 "[$starved_changes,$verdict_red,$broken]"
case_ summaries-alone       none  failure 1 100 "[$green,$check_red,$verdict_red]"
# A `unit` with its own preparation ran the unit suite: its red is a red of its own.
unit_suite='{"id":19,"name":"unit","conclusion":"failure","runner_name":"r1","steps":[{"name":"Preparation done"},{"name":"Unit + integration tests"}]}'
case_ starved-suite-ran-it  none  failure 1 100 "[$starved_changes,$unit_suite,$check_red,$verdict_red]"
case_ starved-verdict-human none  cancelled 1 100 "[$starved_changes,$verdict_human]"

# A checkout that ran out the job's time limit judged nothing either.
case_ checkout-expired      rerun cancelled 1 100 "[$checkout_expired,$verdict_red]"
case_ tests-expired         none  cancelled 1 100 "[$tests_expired,$verdict_red]"
case_ checkout-human-cancel none  cancelled 1 100 "[$checkout_human,$verdict_red]"

# The app release. The next tick is always newer and ships nothing: it does not supersede.
starved_release="[$release_created,$release_mac,$publish_red]"
case_ release-no-mac          rerun failure 1 100 "$starved_release" workflow_run Auto-bump
case_ release-newer-tick      rerun failure 1 200 "$starved_release" workflow_run Auto-bump "[$bump_only]"
case_ release-newer-release   none  failure 1 200 "$starved_release" workflow_run Auto-bump "[$bump_only,$release_created]"
case_ release-mac-broken      none  failure 1 100 "[$release_created,$release_mac_broken,$publish_red]" workflow_run Auto-bump
case_ release-publish-alone   none  failure 1 100 "[$release_created,$publish_red]" workflow_run Auto-bump

exit $fail
