#!/bin/bash
# Installa il guardiano del disco sul nodo (idempotente). Dal Mac:
#   scp -i ~/.ssh/offload_hetzner deploy/permanent-node/{node-disk-guard.sh,install-node-disk-guard.sh,test-node-disk-guard.sh} root@<node>:/root/
#   ssh -i ~/.ssh/offload_hetzner root@<node> 'bash /root/install-node-disk-guard.sh && bash /root/test-node-disk-guard.sh'
set -eu
install -m 755 "$(dirname "$0")/node-disk-guard.sh" /usr/local/sbin/node-disk-guard
mkdir -p /var/lib/node-disk-guard /etc/systemd/journald.conf.d
# journald con un tetto (prima solo il vacuum di nodo-pulizia ogni 6 ore)
printf '[Journal]\nSystemMaxUse=2G\nSystemKeepFree=10G\n' > /etc/systemd/journald.conf.d/tetto.conf
cat > /etc/systemd/system/node-disk-guard.service <<'U'
[Unit]
Description=Guardiano del disco del nodo (pulizia dei bacini, rosso sotto il 25% libero)
[Service]
Type=oneshot
Nice=19
IOSchedulingClass=idle
ExecStart=/usr/local/sbin/node-disk-guard
U
cat > /etc/systemd/system/node-disk-guard.timer <<'U'
[Unit]
Description=Guardiano del disco del nodo ogni 15 minuti
[Timer]
OnBootSec=5min
OnUnitActiveSec=15min
Persistent=true
[Install]
WantedBy=timers.target
U
systemctl daemon-reload
systemctl restart systemd-journald
systemctl enable --now node-disk-guard.timer
# Topics node only: the cargo target its worktrees share grew 13 GB in 25 minutes (26/12), 6 GB of it incremental
# state. Smaller dev builds at the source. A config someone already wrote is left alone.
if id topics >/dev/null 2>&1 && [ ! -e /home/topics/.cargo/config.toml ]; then
  install -d -o topics -g topics /home/topics/.cargo
  printf '[build]\nincremental = false\n\n[profile.dev]\ndebug = "line-tables-only"\n' > /home/topics/.cargo/config.toml
  chown topics:topics /home/topics/.cargo/config.toml
fi
echo installato
