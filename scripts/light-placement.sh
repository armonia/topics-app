#!/usr/bin/env bash
# Where the light Linux CI jobs run (changes, unit, gates, gates-2, growth, check,
# client-bundle, living-doc, and the ubuntu leg of process-groups and tauri): a
# `permanent-light` runner of the permanent node whenever at least one is ONLINE,
# busy or not; GitHub (ubuntu-24.04) only when the whole pool is off.
#
#   light-placement.sh            prints the label to use, or nothing for GitHub
#
# No per-run booking, unlike scripts/ci-permanent-reserve.sh: these runners are
# PERSISTENT (deploy/permanent-node/ci-runners.sh), so a label shared by every
# concurrent run is fine, each runner just takes the next queued job of its label
# once free.
#
# Why busy still counts (09/12/2026): this used to fall back to GitHub when both
# light runners were busy, on the idea that GitHub is an empty reserve. It is not:
# the Free plan caps hosted jobs at 20 concurrent for the whole account, and at
# 13:05 that day 20 hosted jobs were running with 69 more queued behind them (CI
# runs waiting 30-120 minutes) while the light runners finished a job every few
# minutes. A busy light runner is a short queue; the hosted queue under a burst
# is the long one. An OFFLINE pool still goes to GitHub: nothing would ever claim
# a job queued on a label no live runner carries.
#
# Why busy no longer ALWAYS counts (09/12/2026, 16:10): with every light job of every
# run pinned to the 2 light runners, 89 light jobs queued on them (~44 per runner,
# ~2 hours) while the hosted queue had 34 for 20 slots (~2 per slot). So the rule
# now compares the two queues: queued light jobs per online light runner against
# queued hosted jobs per hosted slot (HOSTED_SLOTS, the Free plan's 20), and picks
# the shorter. Ties go to the light pool (it spends no hosted minutes).
#
# Release lane: a pull request carrying the label `rilascio` (added by
# topics-pr-in-produzione, the release script, for the PR being shipped) gets
# RELEASE_POOL, a label only the prep runner node-0 carries besides permanent-prep:
# that runner is idle most of the time (one ~1.4 min job per run) so a release's
# light jobs skip both queues. PR_NUMBER comes from the workflow.
#
# Overflow to the node (10/12/2026, 10:16): 62 hosted jobs of this repo queued on the full
# 20-job cap, the light pool had 6 queued on 2 runners, and node-0/node-1 sat online and IDLE
# for 30+ minutes. The comparison above only knows two queues, so it sent everything to the
# hosted one. Now, when the answer would be GitHub and its queue is not empty (the cap is
# full: hosted jobs queue only then), a job goes to OVERFLOW_POOL if it has more idle online
# runners than jobs already queued on it. OVERFLOW_POOL (`permanent-overflow`) is carried only
# by the governed shard runners 1..N (deploy/permanent-node/ci-runners.sh), never by node-0:
# node-0 is exempt from the governor (CI_EXEMPT), outside its MAX_JOBS cap, and prepares every
# run of main, so a light job there would sit in front of a prep job and escape #2896's client
# priority. A booked e2e runner drops the label (hold_release in scripts/ci-permanent-reserve.sh),
# so it never takes these jobs.
#
# Paused counts as free (11/12/2026, 02:40): the governor pauses every idle Listener it does
# not need awake, and a paused Listener is OFFLINE in this list. Counting only online idle
# runners was a deadlock: at 01:26 nodes 1, 2 and 4 carried permanent-overflow, paused and not
# busy, with the governor at 2-3 jobs of 5, while the hosted queue was full (197 jobs queued,
# 164 hosted, by 02:40). The governor wakes a paused runner
# only for a job queued on ITS labels (QueueWatch) and this script never queued one there. So
# a governed runner that is not busy is a place whatever its status. The pool check above
# (a light runner online) proves the node and its governor are up; the governor still decides
# when the job starts, clients first (#2896: a client job queued first gets the next place).
# A runner that is offline because it is really dead also counts, but only while another runner of the
# label is online (busy or idle): with ALL of them offline the job goes to GitHub, never to a label
# that may have no live runner left.
# No extra REST call: the runner list is read once and the third count comes from the jobs
# already read.
#
# Main never waits behind pull requests (11/12/2026, 20:29): the e2e shards of push run
# 48867280335 queued on GitHub because the permanent node runners 1..N they book were busy with
# PR light jobs sent here as overflow, while 14 PR runs filled the hosted queue. A push to main
# and a merge group book those runners (`book_node` in ci.yml), so a pull request never goes to
# OVERFLOW_POOL: it waits on GitHub or on the light pool like before the overflow. EVENT_NAME is
# github.event_name; empty (tests, old callers) keeps the overflow.
#
# The node at its governor cap goes hosted (11/12/2026, 16:43): push run 48827887210 sent 10 light
# jobs to OVERFLOW_POOL (`light=6/2 hosted=25 overflow-queued=0`) while the ci-governor ran its 5
# jobs for the WHOLE server (every repo, load1 17-20): they started one by one after 12-33 min, the
# next run on ubuntu-24.04 started in 20-60 s. The governor pauses every runner above its cap and a
# paused runner is OFFLINE here, so the places it really has free are the ONLINE idle overflow
# runners (no network to the node). When those are not more than the jobs already queued there and
# the org's hosted jobs, queued + running across its active repos (org_hosted_others), are fewer
# than HOSTED_CAP (40), the run goes to GitHub. With hosted
# at the cap, or the running count unreadable (fail open), the paused-counts-as-free rule above holds.
#
# The node serves light jobs when GitHub is full (12/12, 18:43): 41 hosted jobs running, 44 queued on ubuntu-24.04 and 7 on
# permanent-light, while the node had load 3.7 and runners 1..4 paused: they carried only permanent-overflow and the
# pn-* bookings, and the governor wakes a paused runner only for a queued job with ITS labels, so no light job ever woke
# one. Runners 1..N now carry POOL too (ci-runners.sh, node-pool permanent-overflow-label); a booking lifts it like the
# overflow label (ci-permanent-reserve.sh HELD_LABELS), so merge queue and push keep their runners. The governor's load
# cap stays the brake. A paused runner counts in the places above, never alone: the pool check (n) needs an online one.
#
# A merge group never queues behind pull requests (18/12/2026, from 17:16): nothing reached main for hours. Five merge
# groups had their light jobs (changes, gates, ...) queued on `permanent-light` since 17:12Z behind 33 pull_request runs
# (the oldest from 14:50Z): its 4 runners were all busy and GitHub serves a label's jobs in arrival order, so the only
# runs that bring work to main came last. MERGE_POOL (`permanent-merge`, ci.yml passes vars.MERGE_LIGHT_LABEL) is a
# label carried by runners that do NOT carry POOL (deploy/permanent-node/ci-runners.sh, N_MERGE_LIGHT): a merge group
# takes it only while at least MERGE_MIN_IDLE (2) of its runners are online AND idle: a group runs ~4 light jobs at a time
# (run 50552844487: 1465 s back to back on one runner, ~5.7 min in parallel), so one free runner would serialize it. With
# fewer idle (busy, none registered, node down, governor pause) the rule below applies, as before, so a merge group never
# waits on a label nobody can serve now. The governor wakes a paused merge runner whatever the load (ci-governor.py,
# CI_MERGE_LABEL). Empty MERGE_POOL turns the lane off.
#
# Needs GH_TOKEN and GITHUB_REPOSITORY. LIGHT_POOL overrides the pool label (tests only).
set -uo pipefail

POOL=${LIGHT_POOL:-permanent-light}
RELEASE_POOL=${RELEASE_POOL:-permanent-release}
RELEASE_LABEL=${RELEASE_LABEL:-rilascio}
OVERFLOW_POOL=${OVERFLOW_POOL:-permanent-overflow}
MERGE_POOL=${MERGE_POOL-permanent-merge}  # `-`, not `:-`: an empty MERGE_POOL turns the merge lane off
MERGE_MIN_IDLE=${MERGE_MIN_IDLE:-2}       # idle merge runners needed to take the lane (a group runs ~4 light jobs at a time)
HOSTED_SLOTS=${HOSTED_SLOTS:-40}  # the org's real hosted cap since 12/12 (it was the Free plan's 20)
HOSTED_CAP=${HOSTED_CAP:-40}
ORG_ACTIVE_H=${ORG_ACTIVE_H:-24}      # other org repos pushed within this many hours are the ones that can have active runs
ORG_MAX_CALLS=${ORG_MAX_CALLS:-80}    # REST calls the org count may spend; more means incomplete, so fail open
MAX_RUNS=${MAX_RUNS:-40}
# Hosted jobs ONE decision places: every job of ci.yml that runs on this script's label, matrix legs included (1 changes
# + unit + the ubuntu leg of process-groups and tauri + gates + gates-2 + living-doc + pr-guards, counted because its
# script names this one = 8). The cap
# is per job, not per decision (verifier 12/12: at 39/40 one decision sent ~10 jobs, so 49).
# A CONSTANT, not parsed at run time (12/12: three verifiers in a row found YAML shapes a hand-made parser undercounted).
# scripts/light-placement.jobs.test.ts recounts ci.yml with a real YAML parser and goes red when this number is stale
# or the workflow has a shape it cannot count. Empty or 0 means unknown: never the GitHub branch.
JOBS_PER_RUN=${JOBS_PER_RUN:-8}

gh_root() {  # <method> <absolute path>: the GitHub REST API, overridden by the test
  local m=$1 p=$2
  curl -fsS -X "$m" -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com$p"
}
gh_api() { gh_root "$1" "/repos/$GITHUB_REPOSITORY$2"; }  # <method> <path in this repo>

RUNNERS=  # the runner list, read ONCE by main in the main shell: a cache filled inside $(...) would die with the subshell
runners_json() { printf '%s' "$RUNNERS"; }

not_busy_with() {  # <label>: registered runners carrying it with no job, online or paused (offline)
  runners_json | jq --arg l "$1" '[.runners[] | select(any(.labels[]; .name == $l) and (.busy | not))] | length' 2>/dev/null
}

light_places() {  # <label>: runners carrying it that are a place now: online (busy or not), or paused and not busy
  runners_json | jq --arg l "$1" '
    [.runners[] | select(any(.labels[]; .name == $l) and (.status == "online" or (.busy | not)))] | length' 2>/dev/null
}

online_with() {  # <label> [idle]: online runners carrying it (only the free ones with "idle")
  runners_json | jq --arg l "$1" --arg idle "${2:-}" '
    [.runners[] | select(.status == "online" and any(.labels[]; .name == $l) and ($idle == "" or (.busy | not)))] | length' 2>/dev/null
}

is_release() {  # true when PR_NUMBER carries RELEASE_LABEL
  [ -n "${PR_NUMBER:-}" ] || return 1
  gh_api GET "/issues/$PR_NUMBER/labels" 2>/dev/null | jq -e --arg l "$RELEASE_LABEL" 'any(.[]?; .name == $l)' >/dev/null 2>&1
}

queued_counts() {  # prints "<queued on POOL> <queued hosted> <queued on OVERFLOW_POOL> <running hosted>" over the active runs of the repo
  local ids id
  local all; all=$( { gh_api GET "/actions/runs?status=queued&per_page=$MAX_RUNS"; gh_api GET "/actions/runs?status=in_progress&per_page=$MAX_RUNS"; } 2>/dev/null |
    jq -r '.workflow_runs[]?.id' 2>/dev/null | sort -u)
  ids=$(printf '%s\n' $all | head -n "$MAX_RUNS")
  # in parallel (~30 active runs one after the other took ~25 s), one file each: a shared
  # pipe would interleave the JSON of different responses
  local d; d=$(mktemp -d)
  # Every function gh_api calls must be exported too (12/12: #3190 split gh_root out of gh_api and exported only gh_api,
  # so each child died on "gh_root: command not found", every count read 0 and was marked incomplete for 2 hours).
  export -f gh_api gh_root; export GH_TOKEN GITHUB_REPOSITORY d
  printf '%s\n' $ids | xargs -P 10 -I{} bash -c 'gh_api GET "/actions/runs/{}/jobs?per_page=100" > "$d/{}.json" 2>/dev/null || rm -f "$d/{}.json"'
  # The running count must be COMPLETE to send a job to GitHub (11/12 verifier: one failed /jobs call dropped 38 running
  # hosted jobs and sent the run to GitHub at 39/40). A run whose jobs were not read, a run list cut at MAX_RUNS or a
  # jobs page cut at 100 prints "?" for it: main then keeps the rule without the GitHub branch (fail open).
  local want got full=1
  want=$(printf '%s\n' $ids | grep -c .); got=$(find "$d" -name '*.json' | grep -c .)
  { [ "$want" -eq "$got" ] && [ "$(printf '%s\n' $all | grep -c .)" -lt "$MAX_RUNS" ]; } || full=0
  cat "$d"/*.json 2>/dev/null |
    jq -s --arg l "$POOL" --arg r "$OVERFLOW_POOL" --argjson full "$full" 'def hosted: any(.labels[]; test("^(ubuntu|windows|macos)-"));
      ($full == 1 and all(.[]; (.total_count // 0) <= (.jobs | length))) as $complete |
      [.[].jobs[]?] as $all | [$all[] | select(.status == "queued")] |
      "\([.[] | select(any(.labels[]; . == $l))] | length) \([.[] | select(hosted)] | length) \([.[] | select(any(.labels[]; . == $r))] | length) \(if $complete then ([$all[] | select(.status == "in_progress" and hosted)] | length) else "?" end)"' -r 2>/dev/null
  rm -rf "$d"
}

PR_MAX_CALLS=${PR_MAX_CALLS:-5}  # REST calls a pull request decision may spend, the runner list included
pr_hosted_queued() {  # hosted jobs queued in the newest active runs of this repo, read with at most PR_MAX_CALLS - 1 calls
  # The newest runs are the ones a full cap holds back first (GitHub starts queued jobs oldest first), so a hosted job
  # queued there is the sign the cap is full; none queued there means a new job starts at once. Nothing on any failure.
  local runs=$((PR_MAX_CALLS - 3)) ids id body n=0
  [ "$runs" -gt 0 ] || return 1
  ids=$( { gh_api GET "/actions/runs?status=queued&per_page=$runs" && gh_api GET "/actions/runs?status=in_progress&per_page=$runs"; } 2>/dev/null |
    jq -rs '[.[].workflow_runs[]?] | sort_by(.created_at // "") | reverse | .[].id' 2>/dev/null | awk '!seen[$0]++' | head -n "$runs") || return 1
  for id in $ids; do
    body=$(gh_api GET "/actions/runs/$id/jobs?per_page=100" 2>/dev/null) || return 1
    n=$((n + $(jq -e '[.jobs[] | select(.status == "queued" and any(.labels[]; test("^(ubuntu|windows|macos)-")))] | length' <<<"$body" 2>/dev/null || echo x))) 2>/dev/null || return 1
  done
  echo "$n"
}

org_hosted_others() {  # hosted jobs queued + in progress in the OTHER active repos of the org; prints nothing on any failure
  # The 40 cap is the org's. Cost measured 11/12 22:40: 9 repos pushed in 24 h, so 1 + 2 per repo + 1 per active run.
  local org=${GITHUB_REPOSITORY%%/*} me=${GITHUB_REPOSITORY#*/} since repos r ids id body n=0 calls=1 c
  since=$(date -u -d "-${ORG_ACTIVE_H} hours" +%FT%TZ 2>/dev/null || date -u -v-"${ORG_ACTIVE_H}"H +%FT%TZ) || return 1
  body=$(gh_root GET "/orgs/$org/repos?sort=pushed&per_page=100") || return 1
  repos=$(jq -r --arg s "$since" --arg me "$me" '.[] | select(.pushed_at >= $s and .name != $me) | .name' <<<"$body") || return 1
  for r in $repos; do
    ids=$( { gh_root GET "/repos/$org/$r/actions/runs?status=queued&per_page=100" &&
             gh_root GET "/repos/$org/$r/actions/runs?status=in_progress&per_page=100"; } | jq -r '.workflow_runs[].id') || return 1
    calls=$((calls + 2))
    for id in $(printf '%s\n' $ids | sort -u); do
      calls=$((calls + 1)); [ "$calls" -le "$ORG_MAX_CALLS" ] || return 1
      body=$(gh_root GET "/repos/$org/$r/actions/runs/$id/jobs?per_page=100") || return 1
      c=$(jq -e '[.jobs[] | select((.status == "queued" or .status == "in_progress") and any(.labels[]; test("^(ubuntu|windows|macos)-")))] | length' <<<"$body") || return 1
      n=$((n + c))
    done
  done
  echo "$n $calls" >&2
  echo "$n"
}

main() {  # the real entrypoint: scripts/light-placement.test.sh sources this file and calls it, gh_api overridden
  local n ql qh qr hr ho
  EVENT_NAME=${EVENT_NAME:-}
  RUNNERS=$(gh_api GET "/actions/runners?per_page=100" 2>/dev/null)
  # A release goes to RELEASE_POOL only with a FREE runner there: a busy or governor-paused one is a queue of unknown
  # length (10/12 15:45: #2819 gates/unit queued 60+ min on the full node while hosted had room), so it takes the
  # normal rule below like any PR.
  if is_release && [ "$(online_with "$RELEASE_POOL" idle)" -gt 0 ] 2>/dev/null; then echo "$RELEASE_POOL"; return; fi
  # The merge lane (header): reserved to merge groups, taken while enough of its runners are idle.
  if [ "$EVENT_NAME" = "merge_group" ] && [ -n "$MERGE_POOL" ] && [ "$(online_with "$MERGE_POOL" idle)" -ge "$MERGE_MIN_IDLE" ] 2>/dev/null; then
    echo "merge lane: $MERGE_POOL idle" >&2; echo "$MERGE_POOL"; return
  fi
  n=$(online_with "$POOL")
  [[ $n =~ ^[0-9]+$ ]] || n=0
  [ "$n" -gt 0 ] || { echo ""; return; }
  # A pull request goes to GitHub while the hosted queue has room (12/12, fake PR #3204: verdict at 31.7 min because one
  # idle light runner sent all 9 light jobs to the 2 light runners of the node at its governor cap, unit 0-3 and tauri
  # waited up to 14 min, GitHub started them in 2 s). The pool only when it has an idle runner for every job of the run,
  # or when GitHub is full. At most PR_MAX_CALLS REST calls in all (verifier 12/12: the full count costs ~166 per PR run
  # with GitHub full, 25 PR runs an hour would eat the 5000/h the token shares): see pr_hosted_queued. Unreadable: GitHub.
  if [ "$EVENT_NAME" = "pull_request" ] && [[ ${JOBS_PER_RUN:-} =~ ^[1-9][0-9]*$ ]] &&
    ! [ "$(online_with "$POOL" idle)" -ge "$JOBS_PER_RUN" ] 2>/dev/null; then
    qh=$(pr_hosted_queued)
    echo "pr: light-runners=$n hosted-queued(newest runs)=${qh:-?}" >&2
    if [[ $qh =~ ^[0-9]+$ ]] && [ "$qh" -gt 0 ]; then echo "$POOL"; else echo ""; fi
    return
  fi
  # 10/12: queued_counts costs up to 2 + MAX_RUNS REST calls per CI run on the shared quota of
  # RUNNER_ADMIN_TOKEN. An idle online light runner means the light queue is empty in practice
  # (it takes the next job at once), so the comparison would pick the pool anyway: skip it.
  # Read from the runner list already in RUNNERS, so the list is still read once per decision.
  [ "$(online_with "$POOL" idle)" -gt 0 ] 2>/dev/null && { echo "$POOL"; return; }
  read -r ql qh qr hr <<<"$(queued_counts)"
  echo "light=${ql:-?}/$n hosted=${qh:-?} overflow-queued=${qr:-?} hosted-running=${hr:-?}" >&2
  # Unreadable or incomplete counts are not numbers (12/12, 08:06: every /jobs read failed, the counts came out
  # "0 0 0 ?" and `0 <= 0` sent every run to 2 busy light runners with 14 jobs queued; a merge group waited 45 min).
  # With no idle light runner (checked above) the pool is a queue of unknown length, GitHub always drains: go there.
  # Still fail open: GitHub takes any job, no run is ever left without a runner.
  [[ ${ql:-} =~ ^[0-9]+$ && ${qh:-} =~ ^[0-9]+$ && ${hr:-} =~ ^[0-9]+$ ]] || { echo "counts unreliable: GitHub" >&2; echo ""; return; }
  # Push and merge group, no idle light runner (verifier 12/12): first an online idle overflow runner not yet claimed
  # by a queued job (a real free place on the node), then GitHub while the org's hosted jobs, queued + running + the
  # JOBS_PER_RUN this decision places, stay within HOSTED_CAP, and only then the queue comparison. With both queues
  # empty `0 <= 0` picked the busy light pool while the overflow runner or GitHub had room. Pull requests never take
  # the overflow (main books it), an empty EVENT_NAME (tests, old callers) keeps the older order. Unreadable or
  # incomplete counts skip the GitHub branch (fail open).
  local overflow_idle; overflow_idle=$(online_with "$OVERFLOW_POOL" idle)
  if [[ $EVENT_NAME == push || $EVENT_NAME == merge_group ]] && [[ ${qr:-} =~ ^[0-9]+$ ]] &&
    [ "$overflow_idle" -gt "$qr" ] 2>/dev/null; then echo "$OVERFLOW_POOL"; return; fi
  if [[ ${hr:-} =~ ^[0-9]+$ && ${qr:-} =~ ^[0-9]+$ && ${JOBS_PER_RUN:-} =~ ^[1-9][0-9]*$ ]] &&
    [ "$EVENT_NAME" != "pull_request" ] && [ "$overflow_idle" -le "$qr" ] 2>/dev/null; then
    ho=$(org_hosted_others 2>/dev/null)
    if [[ $ho =~ ^[0-9]+$ ]] && [ $((hr + qh + ho + JOBS_PER_RUN)) -le "$HOSTED_CAP" ]; then echo ""; return; fi
  fi
  # ql/places <= qh/HOSTED_SLOTS, in integers. Places, not online runners (12/12 18:43): the governed runners 1..N carry
  # POOL too and sit paused (offline) until a queued job of that label wakes them, so with 2 busy online light runners
  # and 4 paused ones there were 6 places, not 2, and the pool looked 3 times longer than it was.
  local places; places=$(light_places "$POOL")
  [[ $places =~ ^[0-9]+$ ]] && [ "$places" -ge "$n" ] || places=$n
  if [ $((ql * HOSTED_SLOTS)) -le $((qh * places)) ]; then echo "$POOL"; return; fi
  # A paused (offline) overflow runner is a place only while at least one runner of that label is ONLINE: that proves
  # the governed Listeners are alive and the governor can wake one. All of them offline may be all dead, and a job on
  # a label nobody serves waits forever (verifier, 11/12), so then GitHub.
  if [ "$EVENT_NAME" != "pull_request" ] && [ "$qh" -gt 0 ] && [[ ${qr:-} =~ ^[0-9]+$ ]] &&
    [ "$(online_with "$OVERFLOW_POOL")" -gt 0 ] 2>/dev/null && [ "$(not_busy_with "$OVERFLOW_POOL")" -gt "$qr" ] 2>/dev/null; then
    echo "$OVERFLOW_POOL"
  else
    echo ""
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main
fi
