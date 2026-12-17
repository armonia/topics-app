#!/usr/bin/env bash
# Bar of scripts/ci-cancel-superseded.sh. Exit 0 = every case holds.
# @covers GATE-42
# A fake GitHub API (one JSON state file) plays the runs, the refs, main and the pull requests;
# no network. This runs the script's REAL functions (sourced), with gh_api and ref_state overridden.
# The failure it guards (17/12/2026): runs of invalidated merge groups and of closed pull
# requests kept running and holding runners until the pilot cancelled them by hand.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/ci-cancel-superseded.sh"
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake
gh_api() {
  case "$1 $2" in
    "GET /actions/runs?status=queued"*) jq -e '.runsfail | not' "$STATE" >/dev/null || return 22; jq '{workflow_runs: [.runs[] | select(.status == "queued")]}' "$STATE" ;;
    "GET /actions/runs?status=in_progress"*) jq '{workflow_runs: [.runs[] | select(.status == "in_progress")]}' "$STATE" ;;
    "GET /actions/runs?status="*) echo '{"workflow_runs":[]}' ;;
    "GET /compare/"*) local sha=${2#/compare/}; sha=${sha%%...*}
      jq --arg s "$sha" '{status: (if any(.main[]; . == $s) then "ahead" else "diverged" end)}' "$STATE" ;;
    "GET /pulls/"*) jq --arg n "${2#/pulls/}" '{state: (.closed // [] | if any(.[]; tostring == $n) then "closed" else "open" end)}' "$STATE" ;;
    "POST /actions/runs/"*"/force-cancel") local id=${2#/actions/runs/}; echo "${id%%/*}" >> "$TMPD/cancelled" ;;
    *) return 22 ;;
  esac
}
ref_state() { jq -e --arg b "$1" '.refsfail | not' "$STATE" >/dev/null || return 2; jq -e --arg b "$1" 'any(.refs[]; . == $b)' "$STATE" >/dev/null && return 0; return 1; }
EOS
export TMPD=$tmp HERE=$here

run() {  # <state file> <args...>: the ids cancelled, sorted, space separated
  local st=$1; shift
  rm -f "$tmp/cancelled"
  STATE=$st bash -c "source '$tmp/fake.sh'; $*" >"$tmp/out" 2>&1
  sort -n "$tmp/cancelled" 2>/dev/null | xargs
}
g() { echo "gh-readonly-queue/main/pr-$1-$2"; }

# The night of 17/12 in small: #3820 has an old group (06:24, ref gone) and a new one (07:15),
# #3830 a live group, #3819 a group whose ref is gone because it was MERGED (its sha is main's),
# #3836 a group whose ref is gone and was not merged (invalidated, no newer group yet).
jq -n --arg a "$(g 3820 aaa)" --arg b "$(g 3820 bbb)" --arg c "$(g 3830 ccc)" --arg d "$(g 3819 ddd)" --arg e "$(g 3836 eee)" '{
  runs: [
    {id: 1, event: "merge_group", path: ".github/workflows/ci.yml", status: "queued",      head_branch: $a, head_sha: "aaa", created_at: "2026-12-17T06:24:23Z"},
    {id: 2, event: "merge_group", path: ".github/workflows/ci.yml", status: "in_progress", head_branch: $b, head_sha: "bbb", created_at: "2026-12-17T07:15:08Z"},
    {id: 3, event: "merge_group", path: ".github/workflows/ci.yml", status: "in_progress", head_branch: $c, head_sha: "ccc", created_at: "2026-12-17T07:15:07Z"},
    {id: 4, event: "merge_group", path: ".github/workflows/ci.yml", status: "in_progress", head_branch: $d, head_sha: "ddd", created_at: "2026-12-17T07:10:00Z"},
    {id: 5, event: "merge_group", path: ".github/workflows/ci.yml", status: "queued",      head_branch: $e, head_sha: "eee", created_at: "2026-12-17T07:11:00Z"},
    {id: 6, event: "pull_request", status: "in_progress", path: ".github/workflows/ci.yml", head_branch: "claude/x", pull_requests: [{number: 3857}], created_at: "2026-12-17T07:00:00Z"},
    {id: 7, event: "pull_request", status: "queued",      path: ".github/workflows/ci.yml", head_branch: "claude/y", pull_requests: [{number: 3862}], created_at: "2026-12-17T07:01:00Z"},
    {id: 8, event: "pull_request", status: "in_progress", path: ".github/workflows/ci.yml", head_branch: "main", head_sha: "zzz", pull_requests: [], created_at: "2026-12-17T07:02:00Z"},
    {id: 9, event: "pull_request", status: "in_progress", path: ".github/workflows/ci.yml", head_branch: "claude/w", pull_requests: [{number: 3830}], created_at: "2026-12-17T07:05:00Z"},
    {id: 10, event: "pull_request", status: "in_progress", path: ".github/workflows/visual.yml", head_branch: "claude/w", pull_requests: [{number: 3830}], created_at: "2026-12-17T07:05:00Z"},
    {id: 11, event: "pull_request", status: "in_progress", path: ".github/workflows/ci.yml", head_branch: "claude/w", pull_requests: [{number: 3830}], created_at: "2026-12-17T07:20:00Z"},
    {id: 13, event: "merge_group", path: ".github/workflows/ci-cancel-superseded.yml", status: "in_progress", head_branch: $c, head_sha: "ccc", created_at: "2026-12-17T07:15:30Z"},
    {id: 12, event: "push", status: "in_progress", head_branch: "main", created_at: "2026-12-17T07:00:00Z"}
  ],
  refs: [$b, $c],
  main: ["ddd"],
  closed: [3857, 3862]
}' > "$tmp/night.json"

ok "sweep: superseded (1), invalidated (5), closed PRs (6, 7), PR run older than its live group (9)" \
  "$(run "$tmp/night.json" sweep)" "1 5 6 7 9"
ok "  ... a merged group (4), live groups (2, 3), a fork PR run (8), main (12) are never touched" \
  "$(grep -c 'run [2348]:\|run 1[23]:' "$tmp/out")" "0"
ok "  ... the sweeper's own merge_group run (13, newer) does not make CI's run 3 of #3830 look superseded" \
  "$(grep -c 'run 3:' "$tmp/out")" "0"
ok "  ... only CI gives way to the merge group: Visual of the same PR (10) runs on" "$(grep -c 'run 10:' "$tmp/out")" "0"
ok "  ... a PR run started after its group (11) runs on" "$(grep -c 'run 11:' "$tmp/out")" "0"

ok "pr 3820 closed: both of its merge groups" "$(run "$tmp/night.json" pr_closed 3820)" "1 2"
ok "pr 3857 closed: its pull_request run" "$(run "$tmp/night.json" pr_closed 3857)" "6"
ok "pr 9999 closed, a fork's run (no PR listed) found by its head commit" "$(run "$tmp/night.json" pr_closed 9999 zzz)" "8"
ok "pr 9998 closed, a fork's run of another PR on a branch also called main is kept" "$(run "$tmp/night.json" pr_closed 9998 yyy)" ""
ok "pr 382 closed: no prefix match on #3820's groups" "$(run "$tmp/night.json" pr_closed 382)" ""

jq '.runsfail = true' "$tmp/night.json" > "$tmp/noruns.json"

# Dequeued: only CI's merge group runs of that PR; never its pull_request runs (the PR is open),
# never the sweeper's own run on the same ref, never a group already on main (merged).
ok "pr 3830 dequeued: its CI merge group run (3), not its PR runs (9, 10, 11) nor the sweeper (13)" \
  "$(run "$tmp/night.json" pr_dequeued 3830)" "3"
ok "pr 3820 dequeued: both of its merge groups" "$(run "$tmp/night.json" pr_dequeued 3820)" "1 2"
ok "pr 3819 dequeued because it merged: its group (4, on main) is kept" "$(run "$tmp/night.json" pr_dequeued 3819)" ""
ok "pr 382 dequeued: no prefix match on #3820's groups" "$(run "$tmp/night.json" pr_dequeued 382)" ""
ok "dequeued, runs unreadable: nothing cancelled" "$(run "$tmp/noruns.json" pr_dequeued 3830 2>/dev/null)" ""

# Fail safe: refs unreadable -> rule 2 cancels nothing (rule 1 needs no ref and still holds).
jq '.refsfail = true' "$tmp/night.json" > "$tmp/norefs.json"
ok "refs unreadable: only the superseded group and the closed PRs" "$(run "$tmp/norefs.json" sweep)" "1 6 7"
jq '.runsfail = true' "$tmp/night.json" > "$tmp/noruns.json"
ok "runs unreadable: nothing cancelled" "$(run "$tmp/noruns.json" sweep)" ""
ok "DRY_RUN: nothing cancelled, every run named" "$(DRY_RUN=1 run "$tmp/night.json" sweep)$(grep -c 'would cancel' "$tmp/out")" "5"

# Mutation: without the merged check (on_base) the merged group 4 would be cancelled.
sed 's/ && ! on_base "\$sha"//' "$here/ci-cancel-superseded.sh" > "$tmp/mut.sh"
rm -f "$tmp/cancelled"
STATE=$tmp/night.json bash -c "$(sed "s#\$HERE/ci-cancel-superseded.sh#$tmp/mut.sh#" "$tmp/fake.sh"); sweep" >/dev/null 2>&1
if grep -qx 4 "$tmp/cancelled" 2>/dev/null; then echo "ok   mutation (no merged check) is caught"; else echo "FAIL mutation survived"; fail=1; fi
exit $fail
