#!/bin/bash
# Prova del guardiano sul caso finto: 10% libero finto e niente da togliere deve dare rosso (exit 1, rosso:true nello
# stato), 60% finto deve dare verde. Sempre a secco (NODE_DISK_DRY=1): non cancella niente.
set -u
G=${G:-/usr/local/sbin/node-disk-guard}; t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; fail=0
# the real /srv only slows this down (the daily dedup scan): the runner basins have test-node-disk-guard-runners.sh
export NODE_DISK_SRV=$t/no-srv
NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=10 NODE_DISK_STATE=$t/s.json "$G" >/dev/null; rc=$?
[ $rc = 1 ] && grep -q '"rosso":true' $t/s.json && echo "ok   10% libero finto: rosso" || { echo "FAIL 10% finto: exit $rc $(cat $t/s.json)"; fail=1; }
grep -q '"pressure":1' $t/s.json && echo "ok   10% libero finto: pulizia sotto soglia avviata" || { echo "FAIL pressione non avviata"; fail=1; }
NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G" >/dev/null; rc=$?
[ $rc = 0 ] && grep -q '"rosso":false' $t/s.json && echo "ok   60% libero finto: verde" || { echo "FAIL 60% finto: exit $rc"; fail=1; }
# bacino docker (06/12): col Docker rootless di offload acceso il guardiano lo vede
if [ -S "/run/user/$(id -u offload)/docker.sock" ]; then
  NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G" | grep -q "pulirei docker" && echo "ok   bacino docker visto" || { echo "FAIL bacino docker non visto"; fail=1; }
fi
systemctl is-active --quiet node-disk-guard.timer && echo "ok   timer attivo" || { echo "FAIL timer spento"; fail=1; }
exit $fail
