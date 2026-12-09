#!/bin/bash
# Installs the security autopatch on the node (idempotent). From the Mac:
#   scp deploy/permanent-node/{security-autopatch.sh,install-security-autopatch.sh,test-security-autopatch.sh} root@<node>:/root/
#   ssh root@<node> 'bash /root/install-security-autopatch.sh && bash /root/test-security-autopatch.sh'
set -eu
install -m 755 "$(dirname "$0")/security-autopatch.sh" /usr/local/sbin/security-autopatch
cat > /etc/systemd/system/security-autopatch.service <<'U'
[Unit]
Description=Patch di sicurezza subito e riavvio appena il server e' libero (mai sopra un job CI)
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/security-autopatch
U
# 10 min tick: apt still runs hourly (stamp in the script), the short tick only shortens the drain
cat > /etc/systemd/system/security-autopatch.timer <<'U'
[Unit]
Description=Giro delle patch di sicurezza (apt ogni ora, controllo del riavvio ogni 10 minuti)
[Timer]
OnBootSec=15min
OnUnitActiveSec=10min
RandomizedDelaySec=1min
Persistent=true
[Install]
WantedBy=timers.target
U
systemctl daemon-reload
systemctl enable --now security-autopatch.timer
echo installed
