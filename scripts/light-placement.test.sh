#!/usr/bin/env bash
# Bar of scripts/light-placement.sh. Exit 0 = every case holds.
# @covers GATE-25, GATE-38
# A fake GitHub API (a JSON file) plays the runners; no network. This runs the
# script's REAL entrypoint (`main`, sourced then called), not a reimplementation:
# a change to the real logic that is not mirrored here would be caught.
# The failures it guards: a job sent to our label while the pool is off (it
# queues forever, no self-hosted runner ever claims it), and a job sent to
# GitHub while the pool is online but busy (it then waits behind the account's
# 20-hosted-job cap, the long queue under a burst: see the script header).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }

# The fake sits UNDER the script, at `curl` on PATH: gh_root, gh_api and the parallel `xargs bash -c` of queued_counts
# all run for real, so a function or variable the child shell cannot see fails here as it fails in CI (12/12: gh_root
# not exported, every /jobs read died with "command not found" while a fake gh_api in the parent shell kept it green).
mkdir -p "$tmp/bin"
cat > "$tmp/bin/curl" <<'EOS'
#!/usr/bin/env bash
m=GET auth=
while [ $# -gt 1 ]; do case $1 in -X) m=$2; shift ;; -H) case $2 in "Authorization: Bearer "?*) auth=1 ;; esac; shift ;; esac; shift; done
p=${1#https://api.github.com}
[ -n "$auth" ] || exit 22  # no GH_TOKEN in this shell: the 401 GitHub gives
repo() {  # <method> <path in this repo>
  local m=$1 p=$2
  [ -n "${CALLS:-}" ] && echo "$m $p" >> "$CALLS"
  case "$m $p" in
    "GET /actions/runners?"*) echo x >> "$STATE.reads"; jq '{runners}' "$STATE" ;;
    "GET /issues/"*"/labels") jq '.prlabels // []' "$STATE" ;;
    "GET /actions/runs?status=queued"*) jq '{workflow_runs: (if .manyruns then [range(1; 21) | {id: .}] else [{id: 1}] + (if .run2fails then [{id: 2}] else [] end) end)}' "$STATE" ;;
    "GET /actions/runs?"*) echo '{"workflow_runs":[]}' ;;
    "GET /actions/runs/1/jobs"*) jq -e '.jobsfail | not' "$STATE" >/dev/null || exit 22; jq '{jobs: (.jobs // [])}' "$STATE" ;;
    "GET /actions/runs/"*"/jobs"*) jq -e '.manyruns' "$STATE" >/dev/null || exit 22; jq '{jobs: (.jobs // [])}' "$STATE" ;;
    *) exit 22 ;;  # e.g. run 2's jobs (.run2fails): the API error curl -f gives
  esac
}
case "$p" in /repos/armonia/topics-app/*) repo "$m" "${p#/repos/armonia/topics-app}"; exit ;; esac
# The rest of the org (.org in the state: {broken, repos: {name: [job status...]}}), one run per repo, all hosted jobs.
[ -n "${CALLS:-}" ] && echo "$m $p" >> "$CALLS"
jq -e '.org.broken | not' "$STATE" >/dev/null || exit 22
case "$p" in
  /orgs/*/repos*) jq --arg now "$(date -u +%FT%TZ)" '[(.org.repos // {}) | keys[] | {name: ., pushed_at: $now}] + [{name: "stale", pushed_at: "2020-01-01T00:00:00Z"}]' "$STATE" ;;
  */actions/runs\?*) echo '{"workflow_runs":[{"id":7}]}' ;;
  */actions/runs/7/jobs*) r=${p#/repos/*/}; r=${r%%/*}; jq --arg r "$r" '{jobs: (.org.repos[$r] | map({status: ., labels: ["ubuntu-latest"]}))}' "$STATE" ;;
  *) exit 22 ;;
esac
EOS
chmod +x "$tmp/bin/curl"
cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/light-placement.sh"
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake PATH="$TMPD/bin:$PATH"
EOS
export TMPD=$tmp
export HERE=$here
place() { ORG_MAX_CALLS="${ORG_MAX_CALLS:-80}" STATE="$1" PR_NUMBER="${PR:-}" EVENT_NAME="${EVENT:-}" bash -c "source '$tmp/fake.sh'; main"; }
queue() {  # <json file> <queued light> <queued hosted> [queued overflow] [running hosted]: add fake jobs
  jq --argjson a "$2" --argjson b "$3" --argjson c "${4:-0}" --argjson d "${5:-0}" '.jobs = ([range($a)] | map({status: "queued", labels: ["permanent-light"]})) + ([range($b)] | map({status: "queued", labels: ["ubuntu-24.04"]})) + ([range($c)] | map({status: "queued", labels: ["permanent-overflow"]})) + ([range($d)] | map({status: "in_progress", labels: ["ubuntu-24.04"]}))' "$1" > "$1.q" && mv "$1.q" "$1"
}

seed() {  # <"status:busy:label[,label...]" ...>
  local js='[]' st b l
  for r in $1; do
    IFS=: read -r st b l <<<"$r"
    js=$(jq --arg st "$st" --argjson b "$b" --arg l "$l" '. + [{status: $st, busy: $b, labels: ($l | split(",") | map({name: .}))}]' <<<"$js")
  done
  jq -n --argjson r "$js" '{runners: $r}' > "$2"
}

# One online, free light runner: pick it.
seed "online:false:permanent-light" "$tmp/one.json"
ok "one free runner -> label" "$(place "$tmp/one.json")" "permanent-light"

# Pool entirely offline: GitHub.
seed "offline:false:permanent-light offline:false:permanent-light" "$tmp/off.json"
ok "pool offline -> GitHub" "$(place "$tmp/off.json")" ""

# No light runner registered at all (fresh node): GitHub.
seed "online:false:permanent" "$tmp/none.json"
ok "no light runner -> GitHub" "$(place "$tmp/none.json")" ""

# One free, one busy: the free one claims the job.
seed "online:false:permanent-light online:true:permanent-light" "$tmp/mixed.json"
ok "one free, one busy -> label" "$(place "$tmp/mixed.json")" "permanent-light"

# Both online but busy with GitHub at its cap (40 running): still our label, a short queue beats the hosted cap.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/full.json"; queue "$tmp/full.json" 0 0 0 40
ok "pool online but busy, hosted at cap -> label" "$(place "$tmp/full.json")" "permanent-light"

# DEFECT 1 (verifier, the 11/12 incident): both light runners busy, every queue empty, 1 hosted job of 40 running.
# `0 <= 0` used to pick the busy pool before the hosted cap was read: push and merge group waited behind 2 busy runners.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/inc.json"; queue "$tmp/inc.json" 0 0 0 1
ok "push, light busy, queues empty, hosted 1/40 -> GitHub" "$(EVENT=push place "$tmp/inc.json")" ""
ok "merge group, light busy, queues empty, hosted 1/40 -> GitHub" "$(EVENT=merge_group place "$tmp/inc.json")" ""
ok "pull request, light busy, hosted queue empty -> GitHub" "$(EVENT=pull_request place "$tmp/inc.json")" ""

# PULL REQUEST ON GITHUB WHILE IT HAS ROOM (12/12, fake PR #3204: 9 light jobs on 2 light runners, verdict 31.7 min).
seed "online:false:permanent-light online:true:permanent-light" "$tmp/pr1.json"; queue "$tmp/pr1.json" 0 0 0 5
ok "pull request, 1 light idle, GitHub free -> GitHub" "$(EVENT=pull_request place "$tmp/pr1.json")" ""
ok "push, 1 light idle -> pool (unchanged)" "$(EVENT=push place "$tmp/pr1.json")" "permanent-light"
ok "merge group, 1 light idle -> pool (unchanged)" "$(EVENT=merge_group place "$tmp/pr1.json")" "permanent-light"
cp "$tmp/pr1.json" "$tmp/prfull.json"; queue "$tmp/prfull.json" 0 6 0 40
ok "pull request, 1 light idle, GitHub full -> pool" "$(EVENT=pull_request place "$tmp/prfull.json")" "permanent-light"
cp "$tmp/pr1.json" "$tmp/prq.json"; queue "$tmp/prq.json" 0 2 0 10
ok "pull request, 1 light idle, 2 hosted queued -> pool (no org reads)" "$(EVENT=pull_request place "$tmp/prq.json")" "permanent-light"
jq '.org.broken = true' "$tmp/prq.json" > "$tmp/prqb.json"
ok "pull request, hosted queued, org unreadable -> pool (the org is never read)" "$(EVENT=pull_request place "$tmp/prqb.json")" "permanent-light"
seed "$(for i in $(seq 1 18); do printf 'online:false:permanent-light '; done)" "$tmp/pr11.json"
ok "pull request, an idle light runner per job -> pool" "$(EVENT=pull_request place "$tmp/pr11.json")" "permanent-light"
jq '.run2fails = true' "$tmp/prq.json" > "$tmp/prdown.json"
ok "pull request, a jobs read fails -> GitHub (fail open to ubuntu-24.04)" "$(EVENT=pull_request place "$tmp/prdown.json")" ""
# AT MOST 5 REST CALLS FOR A PULL REQUEST (verifier 12/12: ~166 with GitHub full). 20 active runs, GitHub full.
jq '.manyruns = true' "$tmp/prfull.json" > "$tmp/prmany.json"; : > "$tmp/prcalls"
ok "pull request, GitHub full, 20 active runs -> pool" "$(CALLS=$tmp/prcalls EVENT=pull_request place "$tmp/prmany.json")" "permanent-light"
ok "pull request decision spends at most 5 REST calls" "$([ "$(wc -l < "$tmp/prcalls")" -le 5 ] && echo yes || echo "$(wc -l < "$tmp/prcalls") calls")" "yes"
ok "pull request decision never reads the org" "$(grep -c '/orgs/\|/repos/' "$tmp/prcalls")" "0"
# HOSTED_SLOTS IS 40, the org's real cap, for push and merge group too: light 3 queued on 2 runners against 30 hosted
# queued (GitHub at its cap, 40 running). 3/2 > 30/40, so the hosted queue is the shorter; with 20 slots 3/2 <= 30/20.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/slots.json"; queue "$tmp/slots.json" 3 30 0 40
ok "push, light 3/2, hosted 30 on 40 slots -> GitHub" "$(EVENT=push place "$tmp/slots.json")" ""
ok "merge group, light 3/2, hosted 30 on 40 slots -> GitHub" "$(EVENT=merge_group place "$tmp/slots.json")" ""

# Same incident with ONE overflow runner online and idle (verifier 12/12): push and merge group take it, never the
# busy light pool; a pull request still never takes it.
seed "online:true:permanent-light online:true:permanent-light online:false:permanent,permanent-overflow" "$tmp/inco.json"; queue "$tmp/inco.json" 0 0 0 1
ok "push, light busy, 1 overflow idle, queues empty, 1/40 -> overflow" "$(EVENT=push place "$tmp/inco.json")" "permanent-overflow"
ok "merge group, light busy, 1 overflow idle, queues empty, 1/40 -> overflow" "$(EVENT=merge_group place "$tmp/inco.json")" "permanent-overflow"
ok "pull request, light busy, 1 overflow idle -> GitHub, never overflow" "$(EVENT=pull_request place "$tmp/inco.json")" ""

# THE CAP IS PER JOB (verifier 12/12): one decision places JOBS_PER_RUN jobs, a constant of the script. That it matches
# ci.yml is checked by scripts/light-placement.jobs.test.ts (a real YAML parser), not here.
jpr=$(bash -c "source '$here/light-placement.sh'; echo \$JOBS_PER_RUN")
ok "JOBS_PER_RUN is a positive constant" "$([[ $jpr =~ ^[1-9][0-9]*$ ]] && echo yes)" "yes"
ok "the placement no longer reads ci.yml" "$(grep -c 'ci\.yml' <(sed -n '/^  light-placement:/,/run: echo/p' "$here/../.github/workflows/ci.yml" | grep -v '^ *#'))" "0"
seed "online:true:permanent-light online:true:permanent-light" "$tmp/c39.json"; queue "$tmp/c39.json" 0 0 0 39
ok "push, light busy, hosted 39/40 -> not GitHub" "$(EVENT=push place "$tmp/c39.json")" "permanent-light"
ok "push, light busy, 39/40, JOBS_PER_RUN=0 -> not GitHub" "$(JOBS_PER_RUN=0 EVENT=push place "$tmp/c39.json")" "permanent-light"
cp "$tmp/c39.json" "$tmp/c24.json"; queue "$tmp/c24.json" 0 0 0 22
ok "push, light busy, hosted 22/40 -> GitHub" "$(EVENT=push place "$tmp/c24.json")" ""
cp "$tmp/c39.json" "$tmp/c30.json"; queue "$tmp/c30.json" 0 0 0 30
ok "push, light busy, hosted 30/40 (+12 = 42) -> not GitHub" "$(EVENT=push place "$tmp/c30.json")" "permanent-light"
# The boundary: running + this decision's jobs == HOSTED_CAP fits, one more does not.
cp "$tmp/c39.json" "$tmp/cedge.json"; queue "$tmp/cedge.json" 0 0 0 $((40 - jpr))
ok "push, hosted CAP-JOBS -> GitHub" "$(EVENT=push place "$tmp/cedge.json")" ""
cp "$tmp/c39.json" "$tmp/cover.json"; queue "$tmp/cover.json" 0 0 0 $((40 - jpr + 1))
ok "push, hosted CAP-JOBS+1 -> not GitHub" "$(EVENT=push place "$tmp/cover.json")" "permanent-light"

# A runner carrying another repo's label of the same name does not count: the
# pool filter is only the label, scoped per-repo by GITHUB_REPOSITORY already.
seed "online:false:permanent" "$tmp/wrong-label.json"
ok "wrong label -> GitHub" "$(place "$tmp/wrong-label.json")" ""

# Light queue far longer than the hosted one (09/12 16:10: 89 on 2 runners vs 34 on 20): GitHub.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/long.json"; queue "$tmp/long.json" 89 34
ok "light queue longer -> GitHub" "$(place "$tmp/long.json")" ""

# A free light runner: the pool, without reading the queues (they cost up to 2 + MAX_RUNS calls per CI run).
seed "online:false:permanent-light online:true:permanent-light" "$tmp/idle.json"; queue "$tmp/idle.json" 89 34
ok "free runner -> label" "$(CALLS=$tmp/calls place "$tmp/idle.json")" "permanent-light"
ok "free runner -> no queue read" "$(grep -c 'actions/runs' "$tmp/calls")" 0

# Hosted queue longer per slot: our label.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/hlong.json"; queue "$tmp/hlong.json" 3 60
ok "hosted queue longer -> label" "$(place "$tmp/hlong.json")" "permanent-light"

# A release PR goes to the release runner, whatever the queues.
seed "online:true:permanent-light online:false:permanent-release" "$tmp/rel.json"; queue "$tmp/rel.json" 89 34
jq '.prlabels = [{name: "rilascio"}]' "$tmp/rel.json" > "$tmp/rel2.json"
ok "release PR -> release runner" "$(PR=2768 place "$tmp/rel2.json")" "permanent-release"
# Without the label the queues decide: light longer, so GitHub. The idle release runner
# (node-0 here) is no overflow place: it carries no permanent-overflow.
ok "PR without the label -> queues decide" "$(PR=2768 place "$tmp/rel.json")" ""

# Release runner offline: the release falls back to the normal rule.
seed "online:true:permanent-light offline:false:permanent-release" "$tmp/reloff.json"
jq '.prlabels = [{name: "rilascio"}]' "$tmp/reloff.json" > "$tmp/reloff2.json"
ok "release runner offline -> normal PR rule (GitHub has room)" "$(EVENT=pull_request PR=2768 place "$tmp/reloff2.json")" ""

# Release runners online but all busy (10/12 15:45, #2819: node at the governor cap, 60+ min queued): the normal rule,
# here the hosted queue is empty so GitHub.
seed "online:true:permanent-light online:true:permanent-release online:true:permanent-prep,permanent-release" "$tmp/relbusy.json"; queue "$tmp/relbusy.json" 30 0
jq '.prlabels = [{name: "rilascio"}]' "$tmp/relbusy.json" > "$tmp/relbusy2.json"
ok "release runners busy, node full -> hosted" "$(PR=2819 place "$tmp/relbusy2.json")" ""

# OVERFLOW (10/12 10:16: 62 hosted jobs queued on the full 20-job cap while node-0 and
# node-1 sat online and idle): when the hosted queue wins over the light one but is not
# empty (the cap is full), a governed node runner that is not busy (permanent-overflow, carried
# only by runners 1..N, online or paused by the governor) takes the job. The governor still
# picks when it starts, so #2896's client priority holds.
G=online:false:permanent,permanent-release,permanent-overflow   # an idle governed runner 1..N
P0=online:false:permanent-prep,permanent-release                # node-0, idle
seed "online:true:permanent-light online:true:permanent-light $G" "$tmp/ovf.json"; queue "$tmp/ovf.json" 30 62
ok "hosted full, governed runner idle -> overflow" "$(place "$tmp/ovf.json")" "permanent-overflow"
# node-0 is exempt from the governor and prepares main: never an overflow place, even idle.
seed "online:true:permanent-light online:true:permanent-light $P0" "$tmp/ovf0.json"; queue "$tmp/ovf0.json" 30 62
ok "hosted full, only node-0 idle -> GitHub" "$(place "$tmp/ovf0.json")" ""
# As many jobs already queued on the overflow label as idle runners: no free place left.
seed "online:true:permanent-light online:true:permanent-light $G $P0" "$tmp/ovf1.json"; queue "$tmp/ovf1.json" 30 62 1
ok "governed place already claimed -> GitHub" "$(place "$tmp/ovf1.json")" ""
# Busy governed runners are not free places.
seed "online:true:permanent-light online:true:permanent-light online:true:permanent,permanent-overflow $P0" "$tmp/ovf2.json"; queue "$tmp/ovf2.json" 30 62
ok "governed runners busy -> GitHub" "$(place "$tmp/ovf2.json")" ""
# Paused (offline) and idle IS a free place (11/12 01:26: nodes 1, 2, 4 paused and free, the hosted queue full): the governor wakes a paused runner only for a job queued on its own label.
# One governed runner online and busy proves the Listeners alive (defect 4 below).
seed "online:true:permanent-light online:true:permanent-light offline:false:permanent,permanent-overflow online:true:permanent,permanent-overflow $P0" "$tmp/ovf4.json"; queue "$tmp/ovf4.json" 30 62 0 40
ok "governed runner paused, hosted full -> overflow" "$(place "$tmp/ovf4.json")" "permanent-overflow"
# The node down (no light runner online, governed ones offline too): GitHub, never a label nobody claims.
seed "offline:false:permanent-light offline:false:permanent,permanent-overflow" "$tmp/ovf5.json"; queue "$tmp/ovf5.json" 30 62
ok "node down, governed runner offline -> GitHub" "$(place "$tmp/ovf5.json")" ""
# Hosted not full (nothing queued there): GitHub starts it at once, the node stays free.
seed "online:true:permanent-light online:true:permanent-light $G" "$tmp/ovf3.json"; queue "$tmp/ovf3.json" 30 0
ok "hosted has room -> GitHub" "$(place "$tmp/ovf3.json")" ""
# MAIN NEVER BEHIND A PR (11/12, push run 48867280335): the overflow runners are the ones a push
# and a merge group book for their e2e shards, so a pull request never takes them, while a push
# and a merge group still do.
ok "pull request, hosted full, governed runner idle -> light pool, never overflow" "$(EVENT=pull_request place "$tmp/ovf.json")" "permanent-light"
ok "push, hosted full, governed runner idle -> overflow" "$(EVENT=push place "$tmp/ovf.json")" "permanent-overflow"
ok "merge group, hosted full, governed runner idle -> overflow" "$(EVENT=merge_group place "$tmp/ovf.json")" "permanent-overflow"
# ci.yml must hand the event over, or every PR silently counts as a push.
ok "ci.yml passes EVENT_NAME to the placement" "$(grep -c 'EVENT_NAME: \${{ github.event_name }}' "$here/../.github/workflows/ci.yml")" "1"

# NODE AT THE GOVERNOR CAP (11/12 16:43, push run 48827887210: 10 light jobs on permanent-overflow waited 12-33 min
# behind the governor's 5 server-wide jobs while GitHub had 15 of 40 places free). Paused/busy governed runners and
# 25 hosted jobs (15 queued, 10 running): GitHub. A paused runner is what the governor does above its cap.
seed "online:true:permanent-light online:true:permanent-light offline:false:permanent,permanent-overflow online:true:permanent,permanent-overflow $P0" "$tmp/cap.json"
queue "$tmp/cap.json" 6 12 0 10
ok "node at governor cap, 17 hosted places -> GitHub" "$(EVENT=push place "$tmp/cap.json")" ""
# The node has a place (an online idle governed runner): the node, as #3186 wants for push and merge group.
seed "online:true:permanent-light online:true:permanent-light $G" "$tmp/capok.json"; queue "$tmp/capok.json" 6 25 0 25
ok "node with a free place -> overflow" "$(EVENT=push place "$tmp/capok.json")" "permanent-overflow"
# A free place on the node AND hosted well under 40 (3 queued + 5 running, org empty): the node all the same, the
# free-place check comes first (#3186: push and merge group stay on our machines when they have room).
seed "online:true:permanent-light online:true:permanent-light $G" "$tmp/capfree.json"; queue "$tmp/capfree.json" 6 3 0 5
ok "node with a free place, hosted under 40 -> overflow" "$(EVENT=push place "$tmp/capfree.json")" "permanent-overflow"
# GitHub at its 40 cap: the node even if full (the 01:26 deadlock rule: the governor wakes it).
cp "$tmp/cap.json" "$tmp/cap40.json"; queue "$tmp/cap40.json" 6 25 0 40
ok "node at cap, hosted at 40 -> overflow" "$(EVENT=merge_group place "$tmp/cap40.json")" "permanent-overflow"
# Running count unreadable: GitHub (12/12), never a number read as one; still fail open, GitHub takes any job.
cat > "$tmp/fake-broken.sh" <<'EOS'
source "$TMPD/fake.sh"
queued_counts() { echo "6 25 0 garbage"; }
EOS
ok "running count unreadable -> GitHub" "$(STATE="$tmp/cap.json" EVENT_NAME=push bash -c "source '$tmp/fake-broken.sh'; main" 2>/dev/null)" ""

# REAL SNAPSHOT of push run 48827887210 (11/12 16:43): light=6/2, hosted=25 queued, governor 5/5 (governed runners paused
# or busy), other org repos with 3 hosted jobs: GitHub (28 of 40).
jq '.org = {repos: {zenocms: ["in_progress", "in_progress", "queued"]}}' "$tmp/cap.json" > "$tmp/snap.json"; queue "$tmp/snap.json" 6 19
ok "snapshot 16:43 -> GitHub" "$(EVENT=push place "$tmp/snap.json")" ""
# Hosted near the cap ORG-wide: 38 running + 3 queued, split across repos: the node, main never queues on GitHub.
jq '.org = {repos: {zenocms: ([range(30)] | map("in_progress")), quadra: []}}' "$tmp/cap.json" > "$tmp/near.json"; queue "$tmp/near.json" 6 3 0 8
ok "org hosted 38 running + 3 queued -> node" "$(EVENT=push place "$tmp/near.json")" "permanent-overflow"
# Org count unreadable (no org scope, API down): the node as today.
jq '.org = {broken: true}' "$tmp/cap.json" > "$tmp/orgbad.json"; queue "$tmp/orgbad.json" 6 25
ok "org count unreadable -> node (fail open)" "$(EVENT=push place "$tmp/orgbad.json")" "permanent-overflow"
# Too many active runs to count within ORG_MAX_CALLS: incomplete, so the node as today.
ok "org count incomplete -> node (fail open)" "$(ORG_MAX_CALLS=2 EVENT=push place "$tmp/snap.json")" "permanent-overflow"

# DEFECT 2 (verifier): run 1 has 6 light + 1 hosted queued, run 2 has 38 hosted running but its /jobs call fails.
# The running count is incomplete: GitHub (12/12). Its queue drains on 40 places; a count read as a number did not
# (08:06: "0 0 0 ?" sent every run to 2 busy light runners with 14 queued).
seed "online:true:permanent-light online:true:permanent-light offline:false:permanent,permanent-overflow online:true:permanent,permanent-overflow" "$tmp/pf.json"
queue "$tmp/pf.json" 6 1; jq '.run2fails = true' "$tmp/pf.json" > "$tmp/pf2.json"
ok "one jobs call fails -> GitHub" "$(EVENT=push place "$tmp/pf2.json")" ""
# A run list cut at MAX_RUNS is incomplete too.
ok "run list at MAX_RUNS -> GitHub" "$(MAX_RUNS=1 EVENT=push place "$tmp/pf.json")" ""
ok "same counts, every call read -> GitHub" "$(EVENT=push place "$tmp/pf.json")" ""

# THE 12/12 08:06 INCIDENT: 2 light runners busy, 14 jobs queued on them, the /jobs reads failing in the child shell.
seed "online:true:permanent-light online:true:permanent-light" "$tmp/inc14.json"; queue "$tmp/inc14.json" 14 0 0 5
jq '.run2fails = true' "$tmp/inc14.json" > "$tmp/inc14b.json"
for e in pull_request merge_group push; do
  ok "$e, 2 light busy, 14 queued, jobs unreadable -> GitHub" "$(EVENT=$e place "$tmp/inc14b.json")" ""
done
# Exactly what CI printed: EVERY /jobs read fails, so the counts are "0 0 0 ?". `0 <= 0` must not pick the busy pool.
jq '.jobsfail = true' "$tmp/inc14.json" > "$tmp/inc14c.json"
for e in pull_request merge_group push; do
  ok "$e, 2 light busy, every jobs read fails (0 0 0 ?) -> GitHub" "$(EVENT=$e place "$tmp/inc14c.json")" ""
done
# Same pool, every read complete, light queue shorter per runner than hosted per slot: the pool as before.
cp "$tmp/inc14.json" "$tmp/inc14ok.json"; queue "$tmp/inc14ok.json" 1 20 0 5
ok "pull request, complete counts, light shorter -> label" "$(EVENT=pull_request place "$tmp/inc14ok.json")" "permanent-light"
# The counts really cross the child shells of xargs: 14 light queued must print as 14, not 0.
ok "parallel /jobs reads reach the counts" "$(EVENT=push place "$tmp/inc14.json" 2>&1 >/dev/null | grep -o 'light=[0-9]*/2' )" "light=14/2"

# THE 12/12 18:43 CASE: 41 hosted running, 44 queued, 6 light jobs queued; the 2 light runners busy and runners 1..4 PAUSED
# (offline, not busy), runners 1 and 2 carrying permanent-light as well (3 and 4 stay for the pn-* bookings). Four places, not two,
# so 4 queued light jobs (1 per place against 1.1 per hosted slot) go to the pool: the light job goes to the pool, where the governor
# wakes a paused runner for it. With only the 2 online runners counted the pool looked 3 times longer and the job went to
# the overflow label instead, which nobody serves faster.
GL=offline:false:permanent,permanent-release,permanent-overflow,permanent-light   # a governed runner paused by the governor
NG=offline:false:permanent,permanent-release,permanent-overflow   # runner 3 or 4: no light label, never a light place
seed "online:true:permanent-light online:true:permanent-light $GL $GL $NG $NG" "$tmp/node1218.json"; queue "$tmp/node1218.json" 4 44 0 41
ok "push, hosted full, 2 paused runners carry the light label -> pool" "$(EVENT=push place "$tmp/node1218.json")" "permanent-light"
ok "merge group, same case -> pool" "$(EVENT=merge_group place "$tmp/node1218.json")" "permanent-light"
ok "pull request, same case -> pool" "$(EVENT=pull_request place "$tmp/node1218.json")" "permanent-light"
# Six queued on four places is 1.5 per place against 1.1 per hosted slot: GitHub, by the same comparison as always.
cp "$tmp/node1218.json" "$tmp/node1218s.json"; queue "$tmp/node1218s.json" 6 44 0 41
ok "push, 6 light queued on 4 places -> GitHub" "$(EVENT=push place "$tmp/node1218s.json")" ""
# The same queues with the 4 runners BUSY: no extra places, the pool is as long as it looks.
seed "online:true:permanent-light online:true:permanent-light $(for i in 1 2 3 4; do printf 'online:true:permanent,permanent-light '; done)" "$tmp/node1218b.json"; queue "$tmp/node1218b.json" 6 44 0 41
ok "push, same queues, the 4 runners busy -> pool (6 places, none of them paused)" "$(EVENT=push place "$tmp/node1218b.json")" "permanent-light"
# Dead runners alone are no place: every light runner offline -> GitHub, as before.
seed "offline:false:permanent-light $GL $GL" "$tmp/node1218c.json"; queue "$tmp/node1218c.json" 6 44 0 41
ok "no light runner online, paused ones only -> GitHub" "$(EVENT=push place "$tmp/node1218c.json")" ""
# The runner script and the booking keep the label contract.
ok "ci-runners.sh gives only runners 1..N_GOVERNED_LIGHT the light label" "$(grep -c '"$i" -le "$N_GOVERNED_LIGHT" \] && l=$l,permanent-light' "$here/../deploy/permanent-node/ci-runners.sh")" "1"
ok "a booking lifts the light label too" "$(grep -c 'HELD_LABELS:-"permanent-overflow permanent-light"' "$here/ci-permanent-reserve.sh")" "1"

# DEFECT 3 (verifier): PERMANENT_NODE_CI=0 must keep every job off the node, the quick slot included.
ok "every permanent-quick runs-on is gated by PERMANENT_NODE_CI" \
  "$(grep "runs-on:.*'permanent-quick'" "$here/../.github/workflows/ci.yml" | grep -vc PERMANENT_NODE_CI)" "0"

# Same class, other workflows (12/12): no job may be pinned to permanent-light; each must honour PERMANENT_NODE_CI.
ok "no workflow pins runs-on: permanent-light" "$(grep -rhE "^ *runs-on: *'?permanent-light'? *$" "$here/../.github/workflows" | grep -c .)" "0"
ok "pr-overlap gated by PERMANENT_NODE_CI" "$(grep -c "runs-on:.*PERMANENT_NODE_CI.*'permanent-light'.*'ubuntu-latest'" "$here/../.github/workflows/pr-overlap.yml")" "1"

# DEFECT 4 (verifier): every overflow runner offline and none online: maybe all dead, never their label.
seed "online:true:permanent-light online:true:permanent-light offline:false:permanent,permanent-overflow offline:false:permanent,permanent-overflow" "$tmp/dead.json"
queue "$tmp/dead.json" 30 62 0 40
ok "all overflow runners offline -> not overflow" "$(EVENT=push place "$tmp/dead.json")" ""

# The runner list is read ONCE per decision, whatever the path (REST quota of RUNNER_ADMIN_TOKEN).
reads() { rm -f "$1.reads"; place "$1" >/dev/null 2>&1; wc -l < "$1.reads" | tr -d ' '; }
# The overflow path asks online_with twice (POOL, then OVERFLOW_POOL idle): a cache filled inside
# $(online_with ...) dies with the subshell and costs a second read. Decision and reads together,
# so the check fails both without the overflow path and with a cache lost in $(...).
dreads() { rm -f "$1.reads"; local d; d=$(place "$1" 2>/dev/null); echo "$d/$(wc -l < "$1.reads" | tr -d ' ')"; }
ok "one runner read: overflow path" "$(dreads "$tmp/ovf.json")" "permanent-overflow/1"
ok "one runner read: release PR" "$(PR=2768 reads "$tmp/rel2.json")" "1"

# The merge lane (18/12/2026, 17:16: five merge groups queued on 4 busy permanent-light runners behind 33 PR runs).
# Taken only with MERGE_MIN_IDLE (2) merge runners online AND idle: a group runs ~4 light jobs at a time, one free runner
# would serialize them (run 50552844487: 1465 s back to back against ~5.7 min in parallel).
seed "online:false:permanent-light online:false:permanent-light online:false:permanent-merge online:false:permanent-merge" "$tmp/merge.json"
queue "$tmp/merge.json" 30 5
ok "merge group, two idle merge runners -> merge lane" "$(EVENT=merge_group place "$tmp/merge.json")" "permanent-merge"
ok "pull request, same runners -> never the merge lane" "$(EVENT=pull_request place "$tmp/merge.json" | grep -c permanent-merge)" "0"
ok "push, same runners -> never the merge lane" "$(EVENT=push place "$tmp/merge.json" 2>/dev/null | grep -c permanent-merge)" "0"
ok "MERGE_POOL renames the lane" "$(MERGE_POOL=permanent-light EVENT=merge_group place "$tmp/merge.json")" "permanent-light"
ok "MERGE_MIN_IDLE=3 is configuration" "$(MERGE_MIN_IDLE=3 EVENT=merge_group place "$tmp/merge.json" | grep -c permanent-merge)" "0"
seed "online:false:permanent-light online:false:permanent-light online:true:permanent-merge online:false:permanent-merge" "$tmp/merge-one.json"
queue "$tmp/merge-one.json" 30 5
ok "one merge runner idle, one busy -> not the merge lane (GitHub rule)" "$(EVENT=merge_group place "$tmp/merge-one.json" | grep -c permanent-merge)" "0"
seed "online:false:permanent-light online:false:permanent-light online:true:permanent-merge online:true:permanent-merge" "$tmp/merge-busy.json"
queue "$tmp/merge-busy.json" 30 5
ok "merge runners all busy -> not the merge lane" "$(EVENT=merge_group place "$tmp/merge-busy.json" | grep -c permanent-merge)" "0"
seed "online:false:permanent-light online:false:permanent-light offline:false:permanent-merge offline:false:permanent-merge" "$tmp/merge-off.json"
queue "$tmp/merge-off.json" 30 5
ok "merge runners paused/offline -> not the merge lane" "$(EVENT=merge_group place "$tmp/merge-off.json" | grep -c permanent-merge)" "0"
ok "empty MERGE_POOL turns the lane off" "$(MERGE_POOL= EVENT=merge_group place "$tmp/merge.json" | grep -c permanent-merge)" "0"
ok "one runner read: merge lane" "$(EVENT=merge_group dreads "$tmp/merge.json")" "permanent-merge/1"

exit "$fail"
