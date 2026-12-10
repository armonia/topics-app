#!/bin/bash
# Proves a busy runner is never stopped nor rebooted under, past the 6 h deadline. Always dry (AUTOPATCH_DRY=1).
# Needs a live Runner.Worker to cover the busy branch: started as a fake process named Runner.Worker in a
# transient unit called test-autopatch-runner@busy.service.
set -u
S=${S:-/usr/local/sbin/security-autopatch}; t=$(mktemp -d); fail=0
cp /bin/sleep "$t/Runner.Worker"
systemd-run --quiet --unit=test-autopatch-runner@busy "$t/Runner.Worker" 300
trap 'systemctl stop test-autopatch-runner@busy 2>/dev/null; rm -rf "$t"' EXIT
sleep 1
touch "$t/flag"; echo $(( $(date +%s) - 30000 )) > "$t/pending"
run(){ AUTOPATCH_DRY=1 AUTOPATCH_SKIP_APT=1 AUTOPATCH_LOG=$t/log AUTOPATCH_REBOOT_FLAG=$t/flag AUTOPATCH_PENDING=$t/pending "$S"; }
run
grep -q "dry: systemctl stop test-autopatch-runner@busy" $t/log && { echo "FAIL busy runner stopped"; fail=1; } || echo "ok   busy runner not stopped"
grep -q "dry: systemctl reboot" $t/log && { echo "FAIL reboot with a job running"; fail=1; } || echo "ok   no reboot with a job running"
grep -q "draining" $t/log && echo "ok   drain announced" || { echo "FAIL no drain line: $(cat $t/log)"; fail=1; }
exit $fail
