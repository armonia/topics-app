#!/usr/bin/env bash
# Bar of scripts/ci-rerun-starved.sh. Exit 0 = every case holds. No network: a fake
# @covers GATE-34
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
ran_then_cancelled='{"id":15,"name":"e2e (0)","conclusion":"cancelled","runner_name":"r2","steps":[{"name":"x"}]}'

# case <name> <want: rerun|none> <conclusion> <attempt> <latest id> <jobs json array> [event]
case_() {
  local name=$1 want=$2 d="$tmp/$1"
  mkdir -p "$d"
  echo "{\"conclusion\":\"$3\",\"run_attempt\":$4,\"head_branch\":\"b\",\"event\":\"${7:-pull_request}\",\"workflow_id\":7}" > "$d/run.json"
  echo "{\"workflow_runs\":[{\"id\":$5}]}" > "$d/latest.json"
  echo "{\"jobs\":$6}" > "$d/jobs.json"
  echo '[{"message":"The job was not acquired by Runner of type hosted even after multiple attempts"}]' > "$d/ann-11.json"
  echo '[{"message":"The run was canceled by @someone."}]' > "$d/ann-12.json"
  echo '[]' > "$d/ann-15.json"
  out=$(D=$d GITHUB_REPOSITORY=o/r bash -c '
    source "'"$here"'/ci-rerun-starved.sh"
    gh_api() {
      case "$1" in
        actions/runs/*/attempts/*) cat "$D/jobs.json" ;;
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

exit $fail
