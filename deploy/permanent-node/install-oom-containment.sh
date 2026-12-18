#!/bin/bash
# Quiets a memory-cgroup OOM on the node so it cannot flood the journal (card e9bbfc4a).
# Incident 17/12: processes of user-995.slice inherited oom_score_adj=-1000 from an sshd drop-in (removed in #4170), so the
# kernel logged "Out of memory and no killable processes" 26k times in 23 s (445 MB, 81% of a 500M journal) and rotated
# away 12 h of every service. That branch has no kernel ratelimit: the cure is (a) no unkillable process in the slice,
# checked here, (b) a journal that can hold a storm next to 24 h of logs, with ONE writer of the cap.
# NO MemoryHigh and NO MemorySwapMax on the slice: with no swap the throttle never ends in a kill (see ci-runners.sh).
# Idempotent. From the Mac:
#   scp -i ~/.ssh/offload_hetzner deploy/permanent-node/install-oom-containment.sh root@<node>:/root/
#   ssh -i ~/.ssh/offload_hetzner root@<node> 'bash /root/install-oom-containment.sh'
# Undo: rm /etc/sysctl.d/91-oom-quiet.conf && sysctl --system; the cap goes back to 500M by editing SystemMaxUse in
#       install-node-disk-guard.sh and rerunning it (then restore the vacuum line in nodo-pulizia.sh if wanted)
set -eu
user=${OFFLOAD_USER:-offload}
uid=$(id -u "$user")
# 1. No per-task table in every OOM report: it is most of the 17 KB each event wrote (about 14% of a storm).
printf 'vm.oom_dump_tasks=0\n' > /etc/sysctl.d/91-oom-quiet.conf
sysctl -q -p /etc/sysctl.d/91-oom-quiet.conf
# 2. Drop leftovers of the earlier attempt (throttle + no swap parks anon memory in D state, never kills).
rm -f "/etc/systemd/system/user-$uid.slice.d/91-oom.conf"
rm -rf "/etc/systemd/system.control/user-$uid.slice.d"
systemctl daemon-reload
# 3. The journal cap is written ONLY by install-node-disk-guard.sh (2G holds a 445 MB storm plus 24 h of services); run it first.
grep -qs 'SystemMaxUse=2G' /etc/systemd/journald.conf.d/tetto.conf || { echo "manca il tetto journal 2G: lancia install-node-disk-guard.sh" >&2; exit 2; }
# The periodic cleanup must not shrink it back: journald enforces SystemMaxUse by itself, so drop the vacuum call.
for f in /usr/local/sbin/nodo-pulizia.sh /usr/local/bin/nodo-pulizia.sh /root/nodo-pulizia.sh /opt/*/nodo-pulizia.sh; do
  [ -f "$f" ] && sed -i '/journalctl .*--vacuum-size/d' "$f"
done
systemctl restart systemd-journald
# 4. Unkillable processes in the offload slice are what turns an OOM into a storm: report them.
bad=0
for p in $(pgrep -u "$uid" 2>/dev/null || true); do
  adj=$(cat "/proc/$p/oom_score_adj" 2>/dev/null || echo 0)
  if [ "$adj" -le -1000 ]; then
    echo "ATTENZIONE: pid $p ($(tr '\0' ' ' < "/proc/$p/cmdline" | cut -c1-60)) ha oom_score_adj=$adj" >&2
    bad=1
  fi
done
[ "$bad" = 0 ] && echo "installato, nessun processo non uccidibile in user-$uid.slice" || { echo "installato, MA ci sono processi non uccidibili" >&2; exit 3; }
