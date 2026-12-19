#!/bin/bash
# Quiets a memory-cgroup OOM on the node so it cannot flood the journal (card e9bbfc4a).
# Incident 17/12: processes of user-995.slice inherited oom_score_adj=-1000 from an sshd drop-in (removed in #4170), so the
# kernel logged "Out of memory and no killable processes" 24,928 times in 23 s (445 MB, 81% of a 500M journal) and rotated
# away 12 h of every service. That branch has no kernel ratelimit: the cure is (a) no unkillable process in the slice,
# checked here, (b) a journal that can hold a storm next to 24 h of logs, with ONE writer of the cap.
# The slice keeps MemorySwapMax=0 (at the 4G cap it must die, not swap: swap.peak was 5.8 GB at the incident) and gets NO
# MemoryHigh (throttling never ends in a kill, see ci-runners.sh).
# Idempotent. From the Mac:
#   scp -i ~/.ssh/offload_hetzner deploy/permanent-node/install-oom-containment.sh root@<node>:/root/
#   ssh -i ~/.ssh/offload_hetzner root@<node> 'bash /root/install-oom-containment.sh'
# Undo: rm /etc/sysctl.d/91-oom-quiet.conf /etc/systemd/system/user-<uid>.slice.d/91-oom.conf && sysctl --system; the cap goes back to 500M by editing SystemMaxUse in
#       install-node-disk-guard.sh and rerunning it (then restore the vacuum line in nodo-pulizia.sh if wanted)
set -eu
user=${OFFLOAD_USER:-offload}
uid=$(id -u "$user")
slice="user-$uid.slice"
# 0. The journal cap is written ONLY by install-node-disk-guard.sh (2G holds a storm plus 24 h of services): check before applying.
grep -qs 'SystemMaxUse=2G' /etc/systemd/journald.conf.d/tetto.conf || { echo "manca il tetto journal 2G: lancia install-node-disk-guard.sh" >&2; exit 2; }
# 1. Unkillable processes in the slice (any owner, any depth) are what turns an OOM into a storm: report BEFORE applying.
bad=0
cg="/sys/fs/cgroup/user.slice/$slice"
[ -d "$cg" ] || { echo "cgroup $cg assente (slice ferma?): controllo -1000 impossibile" >&2; exit 4; }
if [ -d "$cg" ]; then
  for p in $(find "$cg" -name cgroup.procs -exec cat {} + 2>/dev/null | sort -un); do
    adj=$(cat "/proc/$p/oom_score_adj" 2>/dev/null || echo 0)
    if [ "$adj" -le -1000 ]; then
      echo "ATTENZIONE: pid $p ($(tr '\0' ' ' < "/proc/$p/cmdline" | cut -c1-60)) in $slice ha oom_score_adj=$adj" >&2
      bad=1
    fi
  done
fi
# 2. No per-task table in every OOM report: about 9% of the lines and 22% of the bytes (a storm stays 350-400 MB, 2G holds it).
printf 'vm.oom_dump_tasks=0\n' > /etc/sysctl.d/91-oom-quiet.conf
sysctl -q -p /etc/sysctl.d/91-oom-quiet.conf
# 3. Slice: swap off, no MemoryHigh. Same end state from any start (drop earlier overrides, write only MemorySwapMax=0).
rm -rf "/etc/systemd/system.control/$slice.d"
mkdir -p "/etc/systemd/system/$slice.d"
printf '[Slice]\nMemoryMax=4G\nMemorySwapMax=0\n' > "/etc/systemd/system/$slice.d/91-oom.conf"
systemctl daemon-reload
systemctl set-property --runtime "$slice" MemoryHigh=infinity 2>/dev/null || true
# 4. The journal cap is written (and journald restarted) ONLY by install-node-disk-guard.sh; here we only check it.
# The periodic cleanup must not shrink it back: comment out the vacuum call (backup kept once).
for f in /usr/local/sbin/nodo-pulizia.sh /usr/local/bin/nodo-pulizia.sh /root/nodo-pulizia.sh /opt/*/nodo-pulizia.sh; do
  [ -f "$f" ] || continue
  [ -f "$f.prima-e9bbfc4a" ] || cp -p "$f" "$f.prima-e9bbfc4a"
  sed -i -E '/^[[:space:]]*journalctl .*--vacuum-size/ s/^([[:space:]]*)/\1# /' "$f"
done
[ "$bad" = 0 ] && echo "installato, nessun processo non uccidibile in $slice" || { echo "installato, MA ci sono processi non uccidibili" >&2; exit 3; }
