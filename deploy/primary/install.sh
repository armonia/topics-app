#!/bin/bash
# Installs the guardian of the primary on a machine that already runs topics.service
# (deploy/cloud-node/user-data.sh.tmpl). Run as root from the repository checkout.
# The watchdog config is the machine's own: see watchdog.example.json.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
config="${TOPICS_WATCHDOG_CONFIG:-/home/topics/.topics/watchdog.json}"
[ -f "$config" ] || { echo "missing $config: copy $here/watchdog.example.json and fill in the alert command" >&2; exit 1; }
ssh_unit=ssh.service
systemctl cat "$ssh_unit" >/dev/null 2>&1 || ssh_unit=sshd.service
install -D -m 644 "$here/topics-watchdog.conf" /etc/systemd/system/topics.service.d/watchdog.conf
install -D -m 644 "$here/sshd-oom.conf" "/etc/systemd/system/$ssh_unit.d/oom.conf"
install -m 644 "$here/topics-watchdog.service" "$here/topics-watchdog.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now topics-watchdog.timer
systemctl try-restart "$ssh_unit"
systemctl restart topics.service
