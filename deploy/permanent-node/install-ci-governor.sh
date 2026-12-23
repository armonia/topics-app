#!/bin/bash
# Installs ci-governor.py on the permanent node and measures it. Usage: HOST=<ssh target of topics-permanent-node> ./install-ci-governor.sh
# 1. prints the LIVE CI_EXEMPT / CI_PRIORITY of the running service (the reason the old m* exemption may not have held) and the
#    `esenti [...]` line of its last start;  2. runs the selftest on the node before replacing anything;  3. installs + restarts;
# 4. shows --status (merge runners marked) and, once the load is over the cap, the journal lines that must show pauses of quadra/zenocms
#    and none of a merge runner.
set -euo pipefail
: "${HOST:?ssh target}"
here=$(cd "$(dirname "$0")" && pwd)
ssh "$HOST" 'systemctl show -p Environment -p DropInPaths ci-governor; journalctl -u ci-governor --since "2026-12-20 10:00" --until "2026-12-20 17:00" | grep -E "avvio:|pausa ci-runner@m" | head -20'
scp "$here/ci-governor.py" "$HOST:/root/ci-governor.py.new"
ssh "$HOST" 'python3 /root/ci-governor.py.new --selftest && install -m 755 /root/ci-governor.py.new /usr/local/sbin/ci-governor && systemctl restart ci-governor && sleep 5 && /usr/local/sbin/ci-governor --status'
echo "Under load (load1 > cap): this must list pauses of quadra-runner/zenocms-runner and no merge runner (ci-runner@m*, b-light-*):"
ssh "$HOST" 'uptime; journalctl -u ci-governor --since "-30min" | grep -E "pausa|riprendo .*merge" | tail -30; echo "--- merge pauses (must be empty):"; journalctl -u ci-governor --since "-30min" | grep -E "pausa (ci-runner@m|.*merge)" || true'
