#!/usr/bin/env bash
# Bar of scripts/light-placement.sh. Exit 0 = every case holds.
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

cat > "$tmp/fake.sh" <<'EOS'
source "$HERE/light-placement.sh"
gh_api() {
  local m=$1 p=$2
  [ -n "${CALLS:-}" ] && echo "$m $p" >> "$CALLS"
  case "$m $p" in
    "GET /actions/runners?"*) echo x >> "$STATE.reads"; jq '{runners}' "$STATE" ;;
    "GET /issues/"*"/labels") jq '.prlabels // []' "$STATE" ;;
    "GET /actions/runs?status=queued"*) jq '{workflow_runs: ([{id: 1}] + (if .run2fails then [{id: 2}] else [] end))}' "$STATE" ;;
    "GET /actions/runs?"*) echo '{"workflow_runs":[]}' ;;
    "GET /actions/runs/1/jobs"*) jq '{jobs: (.jobs // [])}' "$STATE" ;;
    *) return 22 ;;  # e.g. run 2's jobs (.run2fails): the API error curl -f gives
  esac
}
# The rest of the org (.org in the state: {broken, repos: {name: [job status...]}}), one run per repo, all hosted jobs.
gh_root() {
  local m=$1 p=$2
  case "$p" in /repos/"$GITHUB_REPOSITORY"/*) gh_api "$m" "${p#/repos/$GITHUB_REPOSITORY}"; return ;; esac
  [ -n "${CALLS:-}" ] && echo "$m $p" >> "$CALLS"
  jq -e '.org.broken | not' "$STATE" >/dev/null || return 22
  case "$p" in
    /orgs/*/repos*) jq --arg now "$(date -u +%FT%TZ)" '[(.org.repos // {}) | keys[] | {name: ., pushed_at: $now}] + [{name: "stale", pushed_at: "2020-01-01T00:00:00Z"}]' "$STATE" ;;
    */actions/runs\?status=queued*) echo '{"workflow_runs":[{"id":7}]}' ;;
    */actions/runs\?*) echo '{"workflow_runs":[{"id":7}]}' ;;
    */actions/runs/7/jobs*) r=${p#/repos/*/}; r=${r%%/*}; jq --arg r "$r" '{jobs: (.org.repos[$r] | map({status: ., labels: ["ubuntu-latest"]}))}' "$STATE" ;;
    *) return 22 ;;
  esac
}
export GITHUB_REPOSITORY=armonia/topics-app
EOS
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
ok "pull request, light busy, queues empty -> label (no org reads)" "$(EVENT=pull_request place "$tmp/inc.json")" "permanent-light"

# Same incident with ONE overflow runner online and idle (verifier 12/12): push and merge group take it, never the
# busy light pool; a pull request still never takes it.
seed "online:true:permanent-light online:true:permanent-light online:false:permanent,permanent-overflow" "$tmp/inco.json"; queue "$tmp/inco.json" 0 0 0 1
ok "push, light busy, 1 overflow idle, queues empty, 1/40 -> overflow" "$(EVENT=push place "$tmp/inco.json")" "permanent-overflow"
ok "merge group, light busy, 1 overflow idle, queues empty, 1/40 -> overflow" "$(EVENT=merge_group place "$tmp/inco.json")" "permanent-overflow"
ok "pull request, light busy, 1 overflow idle -> not overflow" "$(EVENT=pull_request place "$tmp/inco.json")" "permanent-light"

# THE CAP IS PER JOB (verifier 12/12): one decision places JOBS_PER_RUN jobs, counted from the real ci.yml.
# Jobs, not runs-on lines (verifier 12/12): 1 changes + 4 unit shards + process-groups ubuntu leg + gates + gates-2
# + growth + living-doc + tauri ubuntu leg = 11. A new job (or shard) on the label must update this number.
jpr=$(bash -c "source '$here/light-placement.sh'; echo \$JOBS_PER_RUN")
ok "JOBS_PER_RUN counts the real ci.yml jobs, matrices included" "$jpr" 11
cat > "$tmp/wf.yml" <<'EOW'
jobs:
  plain:
    runs-on: ${{ needs.light-placement.outputs.label || 'ubuntu-24.04' }}
  sharded:
    strategy:
      matrix:
        shard: [0, 1, 2]
        node: [20, 22]
    runs-on: ${{ needs.light-placement.outputs.label || 'ubuntu-24.04' }}
  legs:
    strategy:
      matrix:
        os: ${{ fromJSON(needs.changes.outputs.systems) }}
    runs-on: ${{ (matrix.os == 'ubuntu-latest' && needs.light-placement.outputs.label != '') && needs.light-placement.outputs.label || matrix.os }}
  hosted:
    strategy:
      matrix:
        shard: [0, 1, 2, 3, 4]
    runs-on: ubuntu-24.04
EOW
ok "matrix widths multiply, an os-guarded leg is 1, other jobs 0" "$(bash -c "source '$here/light-placement.sh'; count_label_jobs '$tmp/wf.yml'")" 8
sed 's/^        os: .*/        shard: ${{ fromJSON(x) }}/; s/matrix.os == .ubuntu-latest. \&\& //' "$tmp/wf.yml" > "$tmp/wf2.yml"
ok "an unreadable matrix on the label -> unknown count" "$(bash -c "source '$here/light-placement.sh'; count_label_jobs '$tmp/wf2.yml'")" ""
# FAIL CLOSED on every matrix shape not read explicitly (verifier 12/12, the two repros on the real ci.yml).
ci="$here/../.github/workflows/ci.yml"
awk '/^  unit-shard:/{u=1} u && /^      matrix:$/{print "      matrix: ${{ fromJSON(needs.x.outputs.m) }}"; getline; u=0; next} {print}' "$ci" > "$tmp/ci-mxjson.yml"
ok "whole-matrix fromJSON on a label job -> unknown count" "$(bash -c "source '$here/light-placement.sh'; count_label_jobs '$tmp/ci-mxjson.yml'")" ""
seed "online:true:permanent-light online:true:permanent-light" "$tmp/c32.json"; queue "$tmp/c32.json" 0 0 0 32
ok "push, light busy, 32/40, whole-matrix fromJSON -> not GitHub" "$(CI_YML=$tmp/ci-mxjson.yml EVENT=push place "$tmp/c32.json")" "permanent-light"
awk '{print} /^  process-groups:/{p=1} p && /^        os: /{print "        node: [20, 22]"; p=0}' "$ci" > "$tmp/ci-node.yml"
ok "os-guarded job counts its other dimensions (11 + 1 ubuntu leg)" "$(bash -c "source '$here/light-placement.sh'; count_label_jobs '$tmp/ci-node.yml'")" 12
seed "online:true:permanent-light online:true:permanent-light" "$tmp/c29.json"; queue "$tmp/c29.json" 0 0 0 29
ok "push, light busy, 29/40, guarded job with node x2 (29 + 12 = 41) -> not GitHub" "$(CI_YML=$tmp/ci-node.yml EVENT=push place "$tmp/c29.json")" "permanent-light"
# WHITELIST (verifier 12/12, second red): only the exact shape ci.yml uses counts, anything else empties the count.
cnt() { bash -c "source '$here/light-placement.sh'; count_label_jobs '$1'"; }
ok "real ci.yml -> 11 jobs" "$(cnt "$ci")" 11
awk '/^  unit-shard:/{u=1} u && /^    strategy:$/{s=1; next} s && /^      /{buf=buf $0 "\n"; next} s && /^    runs-on:/{print; printf "    strategy:\n%s", buf; s=0; u=0; next} {print}' "$ci" > "$tmp/ci-mxafter.yml"
ok "matrix written after runs-on -> unknown count (repro a)" "$(cnt "$tmp/ci-mxafter.yml")" ""
cat > "$tmp/wf-ml.yml" <<'EOW'
jobs:
  a:
    runs-on: >-
      ${{ needs.light-placement.outputs.label || 'ubuntu-24.04' }}
  b:
    runs-on:
      - ${{ needs.light-placement.outputs.label || 'ubuntu-24.04' }}
  c:
    runs-on: ${{ needs.light-placement.outputs.label || 'ubuntu-24.04' }}
EOW
ok "multi-line and list runs-on -> unknown count (repro b)" "$(cnt "$tmp/wf-ml.yml")" ""
sed 's/^      fail-fast: false$/      max-parallel: 2/' "$ci" > "$tmp/ci-unkey.yml"
ok "unknown key inside strategy -> unknown count" "$(cnt "$tmp/ci-unkey.yml")" ""
ok "ci.yml checks itself out for the placement" "$(sed -n '/light-placement:/,/run: echo/p' "$here/../.github/workflows/ci.yml" | grep -c '^ *\.github/workflows/ci.yml$')" "1"
seed "online:true:permanent-light online:true:permanent-light" "$tmp/c39.json"; queue "$tmp/c39.json" 0 0 0 39
ok "push, light busy, hosted 39/40 -> not GitHub" "$(EVENT=push place "$tmp/c39.json")" "permanent-light"
ok "push, light busy, 39/40, JOBS_PER_RUN=0 -> not GitHub" "$(JOBS_PER_RUN=0 EVENT=push place "$tmp/c39.json")" "permanent-light"
cp "$tmp/c39.json" "$tmp/c25.json"; queue "$tmp/c25.json" 0 0 0 25
ok "push, light busy, hosted 25/40 -> GitHub" "$(EVENT=push place "$tmp/c25.json")" ""
cp "$tmp/c39.json" "$tmp/c30.json"; queue "$tmp/c30.json" 0 0 0 30
ok "push, light busy, hosted 30/40 (+11 = 41) -> not GitHub" "$(EVENT=push place "$tmp/c30.json")" "permanent-light"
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
ok "release runner offline -> normal rule" "$(EVENT=pull_request PR=2768 place "$tmp/reloff2.json")" "permanent-light"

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
ok "pull request, hosted full, governed runner idle -> GitHub" "$(EVENT=pull_request place "$tmp/ovf.json")" ""
ok "push, hosted full, governed runner idle -> overflow" "$(EVENT=push place "$tmp/ovf.json")" "permanent-overflow"
ok "merge group, hosted full, governed runner idle -> overflow" "$(EVENT=merge_group place "$tmp/ovf.json")" "permanent-overflow"
# ci.yml must hand the event over, or every PR silently counts as a push.
ok "ci.yml passes EVENT_NAME to the placement" "$(grep -c 'EVENT_NAME: \${{ github.event_name }}' "$here/../.github/workflows/ci.yml")" "1"

# NODE AT THE GOVERNOR CAP (11/12 16:43, push run 48827887210: 10 light jobs on permanent-overflow waited 12-33 min
# behind the governor's 5 server-wide jobs while GitHub had 15 of 40 places free). Paused/busy governed runners and
# 25 hosted jobs (15 queued, 10 running): GitHub. A paused runner is what the governor does above its cap.
seed "online:true:permanent-light online:true:permanent-light offline:false:permanent,permanent-overflow online:true:permanent,permanent-overflow $P0" "$tmp/cap.json"
queue "$tmp/cap.json" 6 15 0 10
ok "node at governor cap, 15 hosted places -> GitHub" "$(EVENT=push place "$tmp/cap.json")" ""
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
# Running count unreadable: today's rule (fail open), the paused runner still counts.
cat > "$tmp/fake-broken.sh" <<'EOS'
source "$TMPD/fake.sh"
queued_counts() { echo "6 25 0 garbage"; }
EOS
ok "running count unreadable -> today's rule" "$(STATE="$tmp/cap.json" TMPD=$tmp EVENT_NAME=push bash -c "source '$tmp/fake-broken.sh'; main" 2>/dev/null)" "permanent-overflow"

# REAL SNAPSHOT of push run 48827887210 (11/12 16:43): light=6/2, hosted=25 queued, governor 5/5 (governed runners paused
# or busy), other org repos with 3 hosted jobs: GitHub (28 of 40).
jq '.org = {repos: {zenocms: ["in_progress", "in_progress", "queued"]}}' "$tmp/cap.json" > "$tmp/snap.json"; queue "$tmp/snap.json" 6 25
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
# The running count is incomplete, so never GitHub at a real 39/40: the overflow (a governed runner paused, one busy).
seed "online:true:permanent-light online:true:permanent-light offline:false:permanent,permanent-overflow online:true:permanent,permanent-overflow" "$tmp/pf.json"
queue "$tmp/pf.json" 6 1; jq '.run2fails = true' "$tmp/pf.json" > "$tmp/pf2.json"
ok "one jobs call fails -> not GitHub" "$(EVENT=push place "$tmp/pf2.json")" "permanent-overflow"
# A run list cut at MAX_RUNS is incomplete too.
ok "run list at MAX_RUNS -> not GitHub" "$(MAX_RUNS=1 EVENT=push place "$tmp/pf.json")" "permanent-overflow"
ok "same counts, every call read -> GitHub" "$(EVENT=push place "$tmp/pf.json")" ""

# DEFECT 3 (verifier): PERMANENT_NODE_CI=0 must keep every job off the node, the quick slot included.
ok "every permanent-quick runs-on is gated by PERMANENT_NODE_CI" \
  "$(grep "runs-on:.*'permanent-quick'" "$here/../.github/workflows/ci.yml" | grep -vc PERMANENT_NODE_CI)" "0"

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

exit "$fail"
