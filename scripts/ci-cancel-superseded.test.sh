#!/usr/bin/env bash
# Bar of scripts/ci-cancel-superseded.sh. Exit 0 = every case holds.
# @covers GATE-42
# A fake GitHub API (one JSON state file) plays the runs, the refs, main and the pull requests;
# no network. This runs the script's REAL functions (sourced), with gh_api and ref_state overridden.
# The failure it guards (17/12/2026): runs of invalidated merge groups and of closed pull
# requests kept running and holding runners until the pilot cancelled them by hand. And the
# ones the review of 17/12 found: the CI of a NEW pull request cancelled because the old one
# closed on the same commit, a cancel on an unreadable comparison with main, a rule for closed
# PRs written against data GitHub never gives (a closed PR's runs list no pull request).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

cat > "$tmp/fake.sh" <<'EOS'
source "$SCRIPT"
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake
gh_api() {
  case "$1 $2" in
    "GET /actions/runs?status=queued"*) jq -e '.runsfail | not' "$STATE" >/dev/null || return 22; jq '{workflow_runs: [.runs[] | select(.status == "queued")]}' "$STATE" ;;
    "GET /actions/runs?status=in_progress"*) jq '{workflow_runs: [.runs[] | select(.status == "in_progress")]}' "$STATE" ;;
    "GET /actions/runs?status="*) echo '{"workflow_runs":[]}' ;;
    "GET /compare/"*) jq -e '.comparefail | not' "$STATE" >/dev/null || return 22
      jq -e '.comparegarbage | not' "$STATE" >/dev/null || { echo '{"message":"Server Error"}'; return 0; }
      local sha=${2#/compare/}; sha=${sha%%...*}
      jq --arg s "$sha" '{status: (if any(.main[]; . == $s) then "ahead" else "diverged" end)}' "$STATE" ;;
    "GET /pulls?state=closed"*) jq -e '.closedfail | not' "$STATE" >/dev/null || return 22; jq '.closedprs' "$STATE" ;;
    "GET /pulls?state=open"*) echo "$2" >> "$TMPD/openq"; jq -e '.openfail | not' "$STATE" >/dev/null || return 22
      local h=${2##*head=}; h=$(printf '%b' "${h//%/\\x}")
      jq --arg h "$h" '[.openheads[] | select(. == $h) | {number: 1}]' "$STATE" ;;
    "POST /actions/runs/"*"/force-cancel") local id=${2#/actions/runs/}; echo "${id%%/*}" >> "$TMPD/cancelled" ;;
    *) return 22 ;;
  esac
}
ref_state() { jq -e --arg b "$1" '.refsfail | not' "$STATE" >/dev/null || return 2; jq -e --arg b "$1" 'any(.refs[]; . == $b)' "$STATE" >/dev/null && return 0; return 1; }
EOS
export TMPD=$tmp SCRIPT=$here/ci-cancel-superseded.sh

run() {  # <state file> <args...>: the ids cancelled, sorted, space separated
  local st=$1; shift
  rm -f "$tmp/cancelled" "$tmp/openq"
  STATE=$st bash -c "source '$tmp/fake.sh'; $*" >"$tmp/out" 2>&1
  sort -n "$tmp/cancelled" 2>/dev/null | xargs
}
mutant() {  # <sed expression> <state file> <args...>: the ids a mutated script cancels
  local e=$1; shift
  sed "$e" "$here/ci-cancel-superseded.sh" > "$tmp/mut.sh"
  cmp -s "$tmp/mut.sh" "$here/ci-cancel-superseded.sh" && { echo "MUTATION DID NOT APPLY"; return; }
  SCRIPT=$tmp/mut.sh run "$@"
}
g() { echo "gh-readonly-queue/main/pr-$1-$2"; }
R=armonia/topics-app CI=.github/workflows/ci.yml

# The night of 17/12 in small, with the shapes GitHub really gives: the runs of a closed PR, and
# every fork run, list NO pull request (`pull_requests: []`); an open PR of this repo is listed.
#  - merge groups: #3820 old (06:24, ref gone) and new (07:15); #3830 live; #3819 ref gone because
#    MERGED (its sha is main's); #3836 ref gone and not merged (invalidated, no newer group yet);
#  - #3857 and #3862 closed, with a run each from before the close; #3857 also has a pr-overlap
#    run started BY the close (17) and a push run on its branch (18);
#  - a redelivery: #3882 opened on claude/new at 07:50:00, #3870 (claude/old) closed at 07:50:04,
#    SAME COMMIT r1. Run 15 is the old PR's, 14 and 16 the new PR's (16 lists no PR, like a fork's);
#  - #3830 is in the queue: its PR runs (9, 10, 11) are its own checks and are never touched;
#  - #3900 closed on claude/z and #3901 opened on the same branch: run 19 (no PR listed) is kept;
#  - #9999, a fork PR (forker/topics-app:main) closed with run 8; run 20 is another fork's `main`.
jq -n --arg a "$(g 3820 aaa)" --arg b "$(g 3820 bbb)" --arg c "$(g 3830 ccc)" --arg d "$(g 3819 ddd)" --arg e "$(g 3836 eee)" \
  --arg R "$R" --arg CI "$CI" '
  def pr(n; ref; sha; at; repo): {number: n, state: "closed", closed_at: at, head: {ref: ref, sha: sha, repo: {full_name: repo}}};
  def prun(id; st; ref; sha; prs; at; repo; path): {id: id, event: "pull_request", status: st, path: path, head_branch: ref, head_sha: sha,
    head_repository: {full_name: repo}, pull_requests: (prs | map({number: .})), created_at: at};
  {
  runs: [
    {id: 1, event: "merge_group", path: $CI, status: "queued",      head_branch: $a, head_sha: "aaa", created_at: "2026-12-17T06:24:23Z"},
    {id: 2, event: "merge_group", path: $CI, status: "in_progress", head_branch: $b, head_sha: "bbb", created_at: "2026-12-17T07:15:08Z"},
    {id: 3, event: "merge_group", path: $CI, status: "in_progress", head_branch: $c, head_sha: "ccc", created_at: "2026-12-17T07:15:07Z"},
    {id: 4, event: "merge_group", path: $CI, status: "in_progress", head_branch: $d, head_sha: "ddd", created_at: "2026-12-17T07:10:00Z"},
    {id: 5, event: "merge_group", path: $CI, status: "queued",      head_branch: $e, head_sha: "eee", created_at: "2026-12-17T07:11:00Z"},
    prun(6; "in_progress"; "claude/x"; "x1"; []; "2026-12-17T07:00:00Z"; $R; $CI),
    prun(7; "queued"; "claude/y"; "y1"; []; "2026-12-17T07:01:00Z"; $R; $CI),
    prun(8; "in_progress"; "main"; "zzz"; []; "2026-12-17T07:02:00Z"; "forker/topics-app"; $CI),
    prun(9; "in_progress"; "claude/w"; "w1"; [3830]; "2026-12-17T07:05:00Z"; $R; $CI),
    prun(10; "in_progress"; "claude/w"; "w1"; [3830]; "2026-12-17T07:05:00Z"; $R; ".github/workflows/visual.yml"),
    prun(11; "in_progress"; "claude/w"; "w1"; [3830]; "2026-12-17T07:20:00Z"; $R; $CI),
    {id: 12, event: "push", status: "in_progress", path: $CI, head_branch: "main", head_sha: "m1", head_repository: {full_name: $R}, pull_requests: [], created_at: "2026-12-17T07:00:00Z"},
    {id: 13, event: "merge_group", path: ".github/workflows/ci-cancel-superseded.yml", status: "in_progress", head_branch: $c, head_sha: "ccc", created_at: "2026-12-17T07:15:30Z"},
    prun(14; "in_progress"; "claude/new"; "r1"; [3882]; "2026-12-17T07:50:00Z"; $R; $CI),
    prun(15; "in_progress"; "claude/old"; "r1"; []; "2026-12-17T07:49:00Z"; $R; $CI),
    prun(16; "queued"; "claude/new"; "r1"; []; "2026-12-17T07:50:01Z"; $R; ".github/workflows/visual.yml"),
    prun(17; "queued"; "claude/x"; "x1"; []; "2026-12-17T07:30:02Z"; $R; ".github/workflows/pr-overlap.yml"),
    {id: 18, event: "push", status: "in_progress", path: $CI, head_branch: "claude/x", head_sha: "x1", head_repository: {full_name: $R}, pull_requests: [], created_at: "2026-12-17T06:59:00Z"},
    prun(19; "in_progress"; "claude/z"; "z1"; []; "2026-12-17T07:05:00Z"; $R; $CI),
    prun(20; "in_progress"; "main"; "zzz"; []; "2026-12-17T07:02:00Z"; "other/topics-app"; $CI)
  ],
  refs: [$b, $c],
  main: ["ddd"],
  closedprs: [pr(3857; "claude/x"; "x1"; "2026-12-17T07:30:00Z"; $R), pr(3862; "claude/y"; "y1"; "2026-12-17T07:40:00Z"; $R),
    pr(3870; "claude/old"; "r1"; "2026-12-17T07:50:04Z"; $R), pr(3900; "claude/z"; "z1"; "2026-12-17T07:10:00Z"; $R),
    pr(9999; "main"; "zzz"; "2026-12-17T07:30:00Z"; "forker/topics-app")],
  openheads: ["armonia:claude/new", "armonia:claude/w", "armonia:claude/z", "other:main"]
}' > "$tmp/night.json"
with() { jq "$1" "$tmp/night.json" > "$tmp/$2.json"; echo "$tmp/$2.json"; }

ok "sweep: superseded (1), invalidated (5), runs of closed PRs (6, 7, 15, the fork's 8)" \
  "$(run "$tmp/night.json" sweep)" "1 5 6 7 8 15"
ok "  ... a merged group (4), live groups (2, 3), main (12), the sweeper's own run (13) are never touched" \
  "$(grep -c 'cancelled run [234]:\|cancelled run 1[23]:' "$tmp/out")" "0"
ok "  ... the runs of #3830, open and in the queue (9, 10, 11), are its own checks: kept (no rule 4)" \
  "$(grep -c 'cancelled run 9:\|cancelled run 1[01]:' "$tmp/out")" "0"
ok "  ... the new PR of a redelivery on the same commit keeps its CI (14, 16)" "$(grep -c 'cancelled run 1[46]:' "$tmp/out")" "0"
ok "  ... the pr-overlap run started by the close (17) and a push on the branch (18) run on" \
  "$(grep -c 'cancelled run 1[78]:' "$tmp/out")" "0"
ok "  ... a run whose head an open PR also has (19) and another fork's main (20) run on" \
  "$(grep -c 'cancelled run 19:\|cancelled run 20:' "$tmp/out")" "0"

# A closed PR, with what pull_request gives: number, head sha, head repo, head ref, closed_at.
ok "pr 3857 closed: its CI run (6), not the pr-overlap run of the close (17), not a push (18)" \
  "$(run "$tmp/night.json" pr_closed 3857 x1 "$R" claude/x 2026-12-17T07:30:00Z)" "6"
ok "REDELIVERY: #3870 closed 4 s after #3882 opened on the same commit: only #3870's run (15)" \
  "$(run "$tmp/night.json" pr_closed 3870 r1 "$R" claude/old 2026-12-17T07:50:04Z)" "15"
ok "pr 3820 closed: both of its merge groups" "$(run "$tmp/night.json" pr_closed 3820 sss "$R" claude/v 2026-12-17T07:30:00Z)" "1 2"
ok "pr 9999 closed, a fork's run (no PR listed) found by its head" \
  "$(run "$tmp/night.json" pr_closed 9999 zzz forker/topics-app main 2026-12-17T07:30:00Z)" "8"
ok "  ... another fork's run on a branch also called main, same commit, is kept" "$(grep -c 'cancelled run 20:' "$tmp/out")" "0"
ok "pr 3900 closed while #3901 is open on the same head: run 19 kept" \
  "$(run "$tmp/night.json" pr_closed 3900 z1 "$R" claude/z 2026-12-17T07:10:00Z)" ""
ok "pr 382 closed: no prefix match on #3820's groups" "$(run "$tmp/night.json" pr_closed 382 q "$R" claude/q 2026-12-17T07:30:00Z)" ""
ok "pr closed without a close time: its merge groups only" "$(run "$tmp/night.json" pr_closed 3820 x1 "$R" claude/x '')" "1 2"
ok "open PRs unreadable: no run found by its head is cancelled" \
  "$(run "$(with '.openfail = true' noopen)" pr_closed 3857 x1 "$R" claude/x 2026-12-17T07:30:00Z)" ""
ok "  ... and the sweep keeps only what needs no lookup" "$(run "$tmp/noopen.json" sweep)" "1 5"
ok "closed PRs unreadable: the sweep cancels no pull_request run" "$(run "$(with '.closedfail = true' noclosed)" sweep)" "1 5"
ok "MAX_PR_CALLS=1: one open-PR lookup, the heads after it are kept" \
  "$(MAX_PR_CALLS=1 run "$tmp/night.json" sweep | wc -w | tr -d ' ')/$(wc -l < "$tmp/openq" | tr -d ' ')" "3/1"

# Dequeued: only CI's merge group runs of that PR; never its pull_request runs (the PR is open),
# never the sweeper's own run on the same ref, never a group already on main (merged).
ok "pr 3830 dequeued: its CI merge group run (3), not its PR runs (9, 10, 11) nor the sweeper (13)" \
  "$(run "$tmp/night.json" pr_dequeued 3830 2026-12-17T23:00:00Z)" "3"
ok "pr 3820 dequeued: both of its merge groups" "$(run "$tmp/night.json" pr_dequeued 3820 2026-12-17T23:00:00Z)" "1 2"
ok "pr 3819 dequeued because it merged: its group (4, on main) is kept" "$(run "$tmp/night.json" pr_dequeued 3819 2026-12-17T23:00:00Z)" ""
ok "pr 382 dequeued: no prefix match on #3820's groups" "$(run "$tmp/night.json" pr_dequeued 382 2026-12-17T23:00:00Z)" ""
ok "pr 3830 dequeued and back at once: the group created after the exit is kept" "$(run "$tmp/night.json" pr_dequeued 3830 2026-12-17T00:00:00Z)" ""
ok "dequeued without a time: nothing cancelled" "$(run "$tmp/night.json" pr_dequeued 3830)" ""
ok "mutation: the time of the exit ignored -> the new group is cancelled" \
  "$(mutant 's/ and .created_at < $at$//' "$tmp/night.json" pr_dequeued 3830 2026-12-17T00:00:00Z)" "3"
ok "dequeued, runs unreadable: nothing cancelled" "$(run "$(with '.runsfail = true' noruns)" pr_dequeued 3830 2026-12-17T23:00:00Z)" ""

# THE COMPARISON WITH MAIN FAILS: no merge group is cancelled on that guess (rules 2, dequeued, close).
with '.comparefail = true' nocompare >/dev/null
ok "compare unreadable, sweep: only the superseded group and the closed PRs' runs" "$(run "$tmp/nocompare.json" sweep)" "1 6 7 8 15"
ok "compare unreadable, dequeued: nothing" "$(run "$tmp/nocompare.json" pr_dequeued 3830 2026-12-17T23:00:00Z)" ""
ok "compare unreadable, closed: no merge group" "$(run "$tmp/nocompare.json" pr_closed 3820 sss "$R" claude/v 2026-12-17T07:30:00Z)" ""
ok "compare answers without a status: nothing" "$(run "$(with '.comparegarbage = true' badcompare)" pr_dequeued 3836 2026-12-17T23:00:00Z)" ""
ok "refs unreadable: rule 2 cancels nothing" "$(run "$(with '.refsfail = true' norefs)" sweep)" "1 6 7 8 15"
ok "runs unreadable: nothing cancelled" "$(run "$tmp/noruns.json" sweep)" ""
ok "DRY_RUN: nothing cancelled, every run named" "$(DRY_RUN=1 run "$tmp/night.json" sweep)$(grep -c 'would cancel' "$tmp/out")" "6"

# Mutations: the bar must go red when a rule it guards is broken.
ok "mutation: a group cancelled whatever main says -> the merged group 4 is cancelled" \
  "$(mutant 's/^    1) cancel "\$1" "\$3" ;;/    *) cancel "$1" "$3" ;;/' "$tmp/night.json" sweep | grep -cw 4)" "1"
ok "mutation: an unknown comparison read as 'not on main' -> dequeued cancels on a failed API" \
  "$(mutant 's/out=$(gh_api GET "\/compare\/$1...$BASE" 2>\/dev\/null) || return 2/out=$(gh_api GET "\/compare\/$1...$BASE" 2>\/dev\/null) || return 1/' "$tmp/nocompare.json" pr_dequeued 3830 2026-12-17T23:00:00Z)" "3"
ok "mutation: no event filter on a closed PR's runs -> the push run 18 is cancelled" \
  "$(mutant 's/select(.event == "pull_request")/./' "$tmp/night.json" pr_closed 3857 x1 "$R" claude/x 2026-12-17T07:30:00Z)" "6 18"
ok "mutation: runs created after the close counted -> the pr-overlap run 17 is cancelled" \
  "$(mutant 's/ and $r.created_at < $c.closed_at//' "$tmp/night.json" pr_closed 3857 x1 "$R" claude/x 2026-12-17T07:30:00Z)" "6 17"
ok "mutation: a closed PR's runs by commit alone -> the redelivery's new PR (14, 16) is cancelled" \
  "$(mutant 's/if ($listed | length) > 0 then/if false then/; s/and $r.head_branch == $c.head.ref//; s/\[ "$st" = 1 \] ||/true ||/' "$tmp/night.json" pr_closed 3870 r1 "$R" claude/old 2026-12-17T07:50:04Z)" "14 15 16"
exit $fail
