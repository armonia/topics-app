#!/bin/bash
# Contains a memory-cgroup OOM on the node so it kills the work instead of spinning, and cannot flood the journal (card e9bbfc4a).
# Incident 17/12: user-995.slice hit MemoryMax=4G, the kernel logged "Out of memory and no killable processes" 26k times in
# 23 s (445 MB, 81% of a 500M journal) and rotated away 12 h of every service. Idempotent. From the Mac:
#   scp -i ~/.ssh/offload_hetzner deploy/permanent-node/install-oom-containment.sh root@<node>:/root/
#   ssh -i ~/.ssh/offload_hetzner root@<node> 'bash /root/install-oom-containment.sh'
# Undo: rm /etc/sysctl.d/91-oom-quiet.conf /etc/systemd/system/user-*.slice.d/91-oom.conf /etc/systemd/journald.conf.d/tetto.conf
#       && sysctl --system && systemctl daemon-reload && systemctl restart systemd-journald
set -eu
uid=$(id -u "${OFFLOAD_USER:-offload}")
# 1. No per-task table in every OOM report: it is most of the 17 KB each event wrote.
printf 'vm.oom_dump_tasks=0\n' > /etc/sysctl.d/91-oom-quiet.conf
sysctl -q -p /etc/sysctl.d/91-oom-quiet.conf
# 2. Throttle before the cap and never swap: anon memory over the cap must be killable, not parked in a full swap
#    (memory.swap.events fail was 11M at the incident).
d=/etc/systemd/system/user-$uid.slice.d
mkdir -p "$d"
printf '# card e9bbfc4a: reclaim pressure at 3G, no swap, so the 4G cap kills instead of looping\n[Slice]\nMemoryHigh=3G\nMemorySwapMax=0\n' > "$d/91-oom.conf"
# 3. A storm can no longer be most of the journal: 2G cap (disk has tens of GB free), 500M was too small to hold 24 h next to one.
mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=2G\nSystemKeepFree=10G\n' > /etc/systemd/journald.conf.d/tetto.conf
systemctl daemon-reload
systemctl restart systemd-journald
echo installato
