#!/bin/bash
# GitHub runners of armonia/topics-app on the permanent node (topics-permanent-node), next to the Topics node.
#
#   node-pool permanent-ci    from the Mac: asks GitHub for a registration and a removal token
#                             and runs this file as root over ssh with REG_TOKEN, REMOVE_TOKEN
#                             and N in the environment
#
# Idempotent: a runner already configured is only (re)started. The registration token
# is used once by config.sh and never written to disk; afterwards each runner holds only
# its own runner credentials.
#
# Why each piece:
# - one Linux user per runner (group `ci`), never root: the Topics node on this box
#   trusts loopback as its owner, and a CI job must not reach it, nor the Mac's model
#   proxy behind the ssh tunnel (3301), its agent browser (CDP 19222), nor
#   /home/topics (iptables by group, home 0700). Nor TAKE its ports: a job holding
#   3333 when topics.service restarts would push the node onto a random port outside
#   the firewall and answer the Mac's tunnel itself, so every port below 3342 is
#   privileged (SocketBindDeny would do it per unit, but Ubuntu 24.04's systemd has
#   no BPF and ignores it in silence: measured on topics-permanent-node, 11/11);
# - persistent runners: caches in each HOME (bun, Playwright browsers) survive between
#   jobs, and no admin token lives here to re-register ephemeral ones;
# - HOME=/srv/rh-<i>: ci.yml derives the e2e port band from it (13910 + (i-1)*10);
# - ci.slice with a high CPU weight (500) and a memory ceiling (max 20G of 30G, no MemoryHigh: see the slices below, floors for system.slice and topics): on this box the CI comes first on CPU
#   and Topics (100) takes the machine when the CI is idle (decision of 10/11, applied 22/11);
# - a job-completed hook kills what a job left running in the runner's cgroup;
# - ci-governor (ci-governor.py): at most CI_MAX_JOBS jobs at once on the whole server, all repos, and a
#   reaper for what a cancelled job leaves behind (the hook above does not run on cancel);
# - N_LIGHT persistent runners labelled `permanent-light` (card e2e2c6c9), for the light Linux
#   jobs (changes, unit, gates, check, growth, living-doc, the ubuntu leg of process-groups and
#   tauri): same ci-runner@ template, but a `ci-light.slice` drop-in gives them a far lower CPU
#   weight than the e2e shard runners, so they never compete with an e2e run or with Topics for
#   the node's CPU. No per-run booking for this pool (scripts/light-placement.sh decides only
#   whether it is online at all): unlike the e2e shard runners these are never consumed by one
#   job, so sharing the label across runs just queues the next job on whichever is free.
set -euo pipefail
: "${REG_TOKEN:?registration token}"
pending=0
N=${N:-4}
# Runner names. A server that is not the permanent node MUST set its own prefix: --replace takes over a registration with the same name.
RUNNER_PREFIX=${RUNNER_PREFIX:-topics-permanent-node}
N_LIGHT=${N_LIGHT:-2}
# Governed runners 1..N_GOVERNED_LIGHT also carry permanent-light (GATE-38); the rest stay for the pn-* bookings only,
# so a light job can never leave the merge queue without a free runner to book.
N_GOVERNED_LIGHT=${N_GOVERNED_LIGHT:-2}
# The merge lane (18/12/2026): m1..mN_MERGE_LIGHT are EXTRA light runners that carry only MERGE_LABEL, never permanent-light
# (the permanent-light runners l1..lN_LIGHT are left as they are: pull requests keep their capacity). A merge group never
# queues its light jobs behind pull requests (scripts/light-placement.sh, header of `light-placement` in ci.yml).
# MERGE_LABEL must match vars.MERGE_LIGHT_LABEL (default permanent-merge). 0 = no merge lane.
# Sizing: one merge group runs ~8 light jobs, ~4 at a time. Run 50552844487 measured 1465 s of light jobs back to back
# (24 min on ONE runner) against ~5.7 min in parallel; 4 runners give ~6 min. The placement takes the lane only while
# MERGE_MIN_IDLE (default 2, scripts/light-placement.sh) of them are idle, else the group goes to GitHub as before.
# The m* runners are exempt from ci-governor (CI_EXEMPT default `ci-runner:0,ci-runner:m*`): the governor pauses idle runners,
# a paused Listener reads as offline, and the lane opens only on runners online AND idle. A node whose governor drop-in sets
# CI_EXEMPT by hand must add `ci-runner:m*` to it.
# A runner already registered keeps its labels: add one by hand through the REST API, no restart, no job touched:
#   gh api -X POST repos/armonia/topics-app/actions/runners/<id>/labels -f 'labels[]=permanent-merge'
N_MERGE_LIGHT=${N_MERGE_LIGHT:-4}
MERGE_LABEL=${MERGE_LABEL:-permanent-merge}
URL=${URL:-https://github.com/armonia/topics-app}
PW_VERSION=${PW_VERSION:-1.60.0}
export DEBIAN_FRONTEND=noninteractive

apt-get -o DPkg::Lock::Timeout=600 update -qq
# age (server/secret store tests) and the tauri ubuntu leg's webview libs plus libssl-dev (openssl-sys): installed here,
# system-wide, because the runner users have no sudo (unlike GitHub-hosted runners, where
# ci.yml installs both itself, guarded on `runner.environment == 'github-hosted'`).
apt-get -o DPkg::Lock::Timeout=600 install -y -qq jq curl git unzip build-essential python3 zsh sqlite3 tmux lsof iptables age \
  libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libssl-dev pkg-config \
  >/var/log/ci-apt.log 2>&1
command -v npx >/dev/null || { echo "node manca: la ricetta del nodo Topics non è finita" >&2; exit 1; }
npx -y "playwright@$PW_VERSION" install-deps chromium webkit >/var/log/ci-pw-deps.log 2>&1

getent group ci >/dev/null || groupadd ci
chmod 700 /home/topics 2>/dev/null || true

# Firewall: the ci group cannot reach the Topics node (3333 http, 3341 tunnel listener,
# 3302 its agent browser, 3303-3340 its previews), the reverse tunnel to the Mac's model
# proxy (3301), the uplink of a secondary behind NAT (3300, node-pool UPLINK_DEFAULTS),
# 19222 nor the metadata service. The e2e test servers use 13910-13949, CDP 19910-19949 and the
# preview pool 3400-3450, which must stay open (run 42930031047, RECAPTURE-01).
cat > /usr/local/sbin/ci-firewall <<'EOS'
#!/bin/bash
for t in iptables ip6tables; do
  $t -N CI-OUT 2>/dev/null || $t -F CI-OUT
  $t -C OUTPUT -m owner --gid-owner ci -j CI-OUT 2>/dev/null || $t -I OUTPUT -m owner --gid-owner ci -j CI-OUT
  $t -A CI-OUT -o lo -p tcp -m multiport --dports 3300:3341,19222 -j REJECT
done
iptables -A CI-OUT -d 169.254.169.254 -j REJECT
# From the internet only ssh comes in: the e2e test servers listen on *:139xx.
for t in iptables ip6tables; do
  $t -N PERMANENT-IN 2>/dev/null || $t -F PERMANENT-IN
  $t -C INPUT -j PERMANENT-IN 2>/dev/null || $t -I INPUT -j PERMANENT-IN
  $t -A PERMANENT-IN -i lo -j RETURN
  $t -A PERMANENT-IN -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  $t -A PERMANENT-IN -p tcp --dport 22 -j RETURN
  $t -A PERMANENT-IN -p tcp -j DROP
done
EOS
chmod 755 /usr/local/sbin/ci-firewall
cat > /etc/systemd/system/ci-firewall.service <<'EOS'
[Unit]
Description=Firewall of the CI runners
Before=ci-runner@.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/ci-firewall
[Install]
WantedBy=multi-user.target
EOS

cat > /etc/systemd/system/ci.slice <<'EOS'
[Unit]
Description=CI runners (CI comes first on CPU, Topics when idle)
[Slice]
CPUWeight=500
MemoryMax=20G
EOS
# NO MemoryHigh on any CI slice. The box has no swap, so a cgroup over MemoryHigh is not
# killed: the kernel throttles it and makes every allocation reclaim, forever. 03/12: two
# gates jobs (4 native tsc + a headless chrome) went over ci-light's 4G at 15:10 and crawled
# 8h20 at 99% system time (4.7 billion `high` events, 0 OOM): the Worker was too starved to
# talk to GitHub, which closed the jobs as failed with runner null, while the step's
# 15-minute timeout fired after 4h36. Over MemoryMax the OOM killer takes the biggest process
# and the step goes red in seconds. Same trap seen on ci-hetzner (29/11).
# The light-job runners (changes, unit, gates, check, growth, living-doc, the ubuntu leg
# of process-groups and tauri): short jobs that must never slow the e2e shards or the
# Topics node they share the box with, so a CPUWeight far below ci.slice's (500). CPUWeight
# only ranks who gets the CPU when several slices compete, it is not a ceiling: idle, a
# light job still gets the whole core. The memory ceiling is a real cap (10G: a gates job runs
# four tsc and a headless chrome at once and needed over 4.4G on 03/12), raised to fit the
# tauri ubuntu leg's cargo build (webkit2gtk bindings) next to unit's bun and the vite build.
cat > /etc/systemd/system/ci-light.slice <<'EOS'
[Unit]
Description=CI light-job runners (low priority: never ahead of e2e or Topics)
[Slice]
CPUWeight=50
MemoryMax=10G
EOS
# Keep an OOM inside ci.slice: 10 GB of the 30 GB box stay out of the CI's reach, and the kernel
# reclaims from ci.slice before touching the node, ssh or systemd (22/11: a 3.6 GB bun froze PID 1
# for ~3 minutes under global OOM, with ci.slice at 22G/26G).
mkdir -p /etc/systemd/system/system.slice.d /etc/systemd/system/topics.service.d
printf '[Slice]\nMemoryMin=2G\n' > /etc/systemd/system/system.slice.d/riserva.conf
# CI_ONLY=1: a server with no Topics node (the on-demand CI server): no topics.service drop-ins.
if [ -z "${CI_ONLY:-}" ]; then
printf '[Service]\nMemoryMin=4G\nOOMScoreAdjust=-500\n' > /etc/systemd/system/topics.service.d/riserva.conf
mkdir -p /etc/systemd/system/topics.service.d
printf '[Service]\nCPUWeight=100\n' > /etc/systemd/system/topics.service.d/precedenza.conf
# Agent runs throttle at 12G and sshd survives any OOM: with ci.slice at its 16G high the box
# stays under 30G (06/12 01:51: CI plus agents hit a global OOM that killed sshd and the tunnel).
printf '[Service]\nMemoryHigh=12G\n' > /etc/systemd/system/topics.service.d/60-high.conf
# The node answers only on loopback (the Mac comes through the ssh tunnel): a server made
# from an older recipe listened on *:3333, on the public address.
printf '[Service]\nEnvironment=SERVER_HOST=127.0.0.1\n' > /etc/systemd/system/topics.service.d/locale.conf
# Lossless restart (broker on, detached turns outlive `systemctl restart`): healthz then says
# losslessRestart:true and the pool realigns the node without waiting for zero turns. The text is
# the one node-pool writes every lap and new nodes get at birth (topics-lossless.conf, pushed with this script).
rm -f /etc/systemd/system/topics.service.d/ai-bridge.conf
install -m 644 /root/topics-lossless.conf /etc/systemd/system/topics.service.d/lossless.conf
# Its agent browser and its previews below 3342 too: privileged ports the runners can
# neither take nor reach. The e2e servers keep CDP 199xx and previews 3400-3450.
printf '[Service]\nEnvironment=TOPICS_CDP_PORT=3302\nEnvironment=TOPICS_PREVIEW_PORTS=3303-3340\n' > /etc/systemd/system/topics.service.d/porte-nodo.conf
fi

# Kills what the job left behind: every process of this runner's cgroup that is not
# an ancestor of this hook (run.sh, Runner.Listener, Runner.Worker).
cat > /usr/local/bin/ci-job-done.sh <<'EOS'
#!/bin/bash
cg=$(cut -d: -f3 /proc/self/cgroup)
keep=" "; p=$$
while [ "${p:-1}" -gt 1 ]; do keep="$keep$p "; p=$(awk '/^PPid/{print $2}' "/proc/$p/status" 2>/dev/null); done
for pid in $(cat "/sys/fs/cgroup$cg/cgroup.procs" 2>/dev/null); do
  case "$keep" in *" $pid "*) continue ;; esac
  kill -9 "$pid" 2>/dev/null || true
done
# The job's scratch: /tmp is private to this unit and a runner takes one job at a time. Only inside a runner unit,
# never from a shell where /tmp is the host's. 23/12: left in place, it grew to 15 GB and kept the disk on its floor.
case "$cg" in *runner@*.service) find /tmp -mindepth 1 -maxdepth 1 -user "$(id -un)" -exec rm -rf {} + 2>/dev/null ;; esac
exit 0
EOS
chmod 755 /usr/local/bin/ci-job-done.sh

# A sparse checkout (changes, placement) leaves core.sparseCheckout=true in the persistent
# workspace, and the next full checkout finds the repo without package.json (run 48350765246).
# Before every job: a sparse workspace is wiped, so the checkout starts from scratch.
cat > /usr/local/bin/ci-job-start.sh <<'EOS'
#!/bin/bash
w="${GITHUB_WORKSPACE:-}"
[ -n "$w" ] && [ -d "$w/.git" ] || exit 0
if [ "$(git -C "$w" config --get core.sparseCheckout)" = true ] || [ -f "$w/.git/info/sparse-checkout" ]; then
  echo "ci-job-start: workspace sparse, lo azzero: $w"
  find "$w" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
fi
exit 0
EOS
chmod 755 /usr/local/bin/ci-job-start.sh

cat > /etc/systemd/system/ci-runner@.service <<'EOS'
[Unit]
Description=GitHub runner %i of armonia/topics-app
After=network-online.target ci-firewall.service
Requires=ci-firewall.service
[Service]
User=ci%i
Group=ci
Slice=ci.slice
WorkingDirectory=/srv/runner-%i
Environment=HOME=/srv/rh-%i
Environment=SHELL=/bin/bash
Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/bin/ci-job-start.sh
Environment=ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/usr/local/bin/ci-job-done.sh
ExecStart=/srv/runner-%i/run.sh
KillMode=control-group
# An OOM kill fails the step, not the runner: with the default (stop) systemd stops the whole
# unit, Worker included, and GitHub loses the job without a red step.
OOMPolicy=continue
# A /tmp of its own: the test servers use fixed paths there (/tmp/topics-mcp), and one
# runner user creating them locks the others out with EACCES (run 42926274612, shard 1).
PrivateTmp=yes
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
EOS

V=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | jq -r .tag_name | sed 's/^v//')
tgz=/opt/actions-runner-$V.tar.gz
[ -f "$tgz" ] || curl -fsSL -o "$tgz" "https://github.com/actions/runner/releases/download/v$V/actions-runner-linux-x64-$V.tar.gz"

# i = 0 is the prep runner (label permanent-prep, one light job per run), 1..N take shards,
# l1..lN_LIGHT are the light-job runners (label permanent-light, ci-light.slice), m1..mN_MERGE_LIGHT the merge lane's.
for i in 0 $(seq 1 "$N") $(seq 1 "$N_LIGHT" | sed 's/^/l/') $(seq 1 "$N_MERGE_LIGHT" | sed 's/^/m/'); do
  u=ci$i
  id "$u" >/dev/null 2>&1 || useradd -M -d "/srv/rh-$i" -g ci -s /bin/bash "$u"
  mkdir -p "/srv/rh-$i" "/srv/runner-$i"
  chown "$u:ci" "/srv/rh-$i" "/srv/runner-$i"; chmod 700 "/srv/rh-$i" "/srv/runner-$i"
  case "$i" in
    l*) name="$RUNNER_PREFIX-light-${i#l}" ;;
    m*) name="$RUNNER_PREFIX-merge-${i#m}" ;;
    *) name="$RUNNER_PREFIX-$i" ;;
  esac
  # A runner registered under another name (the server had an Italian name until 12/11):
  # GitHub cannot rename a runner, so the old registration goes and a new one comes.
  # A busy runner keeps its job; the next run of this script renames it.
  if [ -f "/srv/runner-$i/.runner" ] && [ "$(jq -r .agentName "/srv/runner-$i/.runner")" != "$name" ]; then
    if pgrep -u "$u" -x Runner.Worker >/dev/null; then
      echo "runner $i busy: not renamed, run this again" >&2; pending=1; continue
    fi
    systemctl stop "ci-runner@$i.service"
    (cd "/srv/runner-$i" && ACTIONS_RUNNER_INPUT_TOKEN=${REMOVE_TOKEN:-} runuser -u "$u" -- ./config.sh remove) >>"/var/log/ci-runner-$i.log" 2>&1 \
      || rm -f "/srv/runner-$i/.runner" "/srv/runner-$i/.credentials" "/srv/runner-$i/.credentials_rsaparams"
  fi
  case "$i" in
    l*|m*) mkdir -p "/etc/systemd/system/ci-runner@$i.service.d"
        printf '[Service]\nSlice=ci-light.slice\n' > "/etc/systemd/system/ci-runner@$i.service.d/slice.conf" ;;
  esac
  if [ ! -f "/srv/runner-$i/.runner" ]; then
    [ -x "/srv/runner-$i/config.sh" ] || tar xzf "$tgz" -C "/srv/runner-$i"
    [ "$i" = 0 ] && /srv/runner-0/bin/installdependencies.sh >/var/log/ci-runner-deps.log 2>&1
    chown -R "$u:ci" "/srv/runner-$i"
    case "$i" in
      # permanent-release: the light jobs of a release PR (scripts/light-placement.sh, 09/12).
      # Every heavy runner carries it, not only 0: on 10/12 five release PRs queued ~45 min
      # behind node-0 alone while runners 1-4 sat idle (unit, gates and check run one at a time).
      0) l=permanent-prep,permanent-release ;;
      l*) l=permanent-light ;;
      m*) l=$MERGE_LABEL ;;
      # permanent-overflow: light jobs when the hosted cap is full (scripts/light-placement.sh,
      # 10/12). Only 1..N: they are governed (in CI_MAX_JOBS, paused by ci-governor), node-0 is not.
      # Runners registered before carry no such label: node-pool permanent-ci adds it through the
      # REST API (OVERFLOW_LABEL there), no restart, no job touched.
      *) l=permanent,permanent-release,permanent-overflow
         [ "$i" -le "$N_GOVERNED_LIGHT" ] && l=$l,permanent-light ;;
    esac
    # The token goes through the environment (ACTIONS_RUNNER_INPUT_TOKEN), not argv:
    # /proc/<pid>/environ is readable only by that user, a command line by everybody.
    (cd "/srv/runner-$i" && ACTIONS_RUNNER_INPUT_TOKEN=$REG_TOKEN runuser -u "$u" -- ./config.sh --unattended \
      --url "$URL" --name "$name" --labels "$l" --no-default-labels --replace) >"/var/log/ci-runner-$i.log" 2>&1
  fi
done
# Cap on the parallel jobs of the whole server (every repo that has runners here, not only
# topics-app): ci-governor.py pauses the Listeners of idle runners over the cap, so the jobs
# wait queued on GitHub. node-pool copies both files next to this script.
# It reads GitHub's queue to wake the runner a queued job waits for (07/12) with a read-only fine-grained token
# (armonia: Actions, Administration and Self-hosted runners, read) in /etc/ci-governor/github-token, root 0600. The
# token is never in this repo nor in argv: it is put there by hand over ssh (Keychain `agenti/github.com`,
# account `ci-governor-token`). Without the file the governor keeps its blind rules, nothing else changes.
install -d -m 700 /etc/ci-governor
install -m 755 /root/ci-governor.py /usr/local/sbin/ci-governor
install -m 644 /root/ci-governor.service /etc/systemd/system/ci-governor.service
systemctl daemon-reload
systemctl enable ci-firewall.service >/dev/null
systemctl enable ci-governor.service >/dev/null
# restart only when the code changed: a restart resumes every Listener and starts over (harmless, never a lost job)
systemctl restart ci-governor.service
systemctl restart ci-firewall.service  # a re-run must apply the rules it just wrote
# Same value as precedenza.conf: a runtime property outranks every drop-in, so it must never disagree.
[ -n "${CI_ONLY:-}" ] || systemctl set-property --runtime topics.service CPUWeight=100 2>/dev/null || true
# A unit changed by a re-run of this script takes effect on restart: only idle runners,
# a busy one would lose its job (the next re-run catches it).
for i in 0 $(seq 1 "$N") $(seq 1 "$N_LIGHT" | sed 's/^/l/') $(seq 1 "$N_MERGE_LIGHT" | sed 's/^/m/'); do
  systemctl enable "ci-runner@$i.service" >/dev/null
  pgrep -u "ci$i" -x Runner.Worker >/dev/null || systemctl restart "ci-runner@$i.service"
done

# Ports below 3342 privileged (3301, 3333, 3341 are the node's), Topics with the
# capability to bind its own. The proof binds a FREE port of the range as a runner
# would: probing 3333 itself says nothing, the node already holds it (EADDRINUSE).
echo 'net.ipv4.ip_unprivileged_port_start=3342' > /etc/sysctl.d/60-ci-ports.conf
sysctl -q -p /etc/sysctl.d/60-ci-ports.conf
[ -n "${CI_ONLY:-}" ] || printf '[Service]\nAmbientCapabilities=CAP_NET_BIND_SERVICE\n' > /etc/systemd/system/topics.service.d/porte.conf
systemctl daemon-reload
if runuser -u ci1 -- python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 3340))' 2>/dev/null; then
  echo "un runner può prendere le porte del nodo Topics: fermo" >&2; exit 1
fi
if ! runuser -u ci1 -- python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 3449))' 2>/dev/null; then
  echo "un runner non può aprire le porte delle anteprime (3400-3450): fermo" >&2; exit 1
fi
echo "porte del nodo Topics chiuse ai runner"
[ "$pending" = 0 ] || exit 3
