#!/bin/bash
# Bar for "a job never outlives itself on the node" (04/12: two gates jobs alive 8h20 after
# GitHub had closed them, four orphan native tsc at 95% CPU each, load 46 on 16 cores).
# Run as root ON the node: bash test-job-cleanup.sh. Exit 0 = every case passes.
#
# Three fake runners (unit name *runner@*, processes named Runner.Listener / Runner.Worker, so
# ci-governor sees them like real ones) in a probe slice that copies the memory settings of
# the live ci-light.slice and the OOMPolicy/KillMode of the live ci-runner@l1:
#   stuck  the Worker hangs forever with an orphan busy loop (ppid 1) and a hung child: the
#          governor's per-job cap (CI_JOB_MAX, 1 min for ci-probe-runner) must kill all three
#          and leave the Listener alive.
#   memory the Worker's job needs 4.5 GB, over the light runners' old MemoryHigh (4G): with no
#          swap a MemoryHigh only throttles, so the job crawled for hours instead of finishing
#          (or dying of OOM). It must finish within 60 s.
#   ended  the Worker exits leaving an orphan `bash` busy loop: the reaper must kill it (it used
#          to skip anything named bash/sh/sleep).
set -uo pipefail
D=/var/lib/ci-probe; U=ci-probe-runner
cleanup() {
  for c in stuck memory ended; do systemctl stop "$U@$c.service" 2>/dev/null; done
  rm -rf "$D" /run/systemd/system/$U@.service /run/systemd/system/ci-probe.slice
  systemctl daemon-reload
}
trap cleanup EXIT
mkdir -p "$D"

high=$(systemctl show -p MemoryHigh --value ci-light.slice)
max=$(systemctl show -p MemoryMax --value ci-light.slice)
oom=$(systemctl show -p OOMPolicy --value ci-runner@l1.service)
kill_mode=$(systemctl show -p KillMode --value ci-runner@l1.service)
echo "copied from the live runners: MemoryHigh=$high MemoryMax=$max OOMPolicy=$oom KillMode=$kill_mode"
printf '[Slice]\nMemoryHigh=%s\nMemoryMax=%s\n' "$high" "$max" > /run/systemd/system/ci-probe.slice
cat > /run/systemd/system/$U@.service <<EOS
[Service]
Slice=ci-probe.slice
DynamicUser=yes
OOMPolicy=$oom
KillMode=$kill_mode
Environment=CASE=%i
ExecStart=$D/Runner.Listener
EOS

cat > "$D/Runner.Listener" <<'EOS'
#!/bin/bash
/var/lib/ci-probe/Runner.Worker &
while :; do sleep 1; done
EOS
cat > "$D/Runner.Worker" <<'EOS'
#!/bin/bash
case "$CASE" in
  stuck)
    ( setsid yes > /dev/null & )          # orphan: ppid 1, like the native tsc
    tail -f /dev/null &                   # hung child
    while :; do sleep 1; done ;;          # the Worker itself never finishes
  memory)
    python3 -c 'b = b"x" * (4500 << 20); print(len(b))'
    while :; do sleep 1; done ;;          # stays "in a job" so only the step is measured
  ended)
    ( setsid bash -c 'while :; do :; done' & )
    exit 0 ;;
esac
EOS
chmod 755 "$D/Runner.Listener" "$D/Runner.Worker"
systemctl daemon-reload

pids_of() { cat /sys/fs/cgroup/ci.slice/ci-probe.slice/$U@$1.service/cgroup.procs 2>/dev/null; }
comms_of() { for p in $(pids_of "$1"); do cat /proc/$p/comm 2>/dev/null; done | sort | tr '\n' ' '; }

for c in stuck memory ended; do systemctl start "$U@$c.service"; done
t0=$(date +%s); ok_stuck=; ok_mem=; ok_end=
while [ $(( $(date +%s) - t0 )) -lt 200 ]; do
  s=$(comms_of stuck); m=$(comms_of memory); e=$(comms_of ended); el=$(( $(date +%s) - t0 ))
  if [ -z "$ok_stuck" ] && systemctl is-active -q $U@stuck && [[ "$s" == *Runner.Listener* ]] \
     && [[ "$s" != *Runner.Worker* && "$s" != *yes* && "$s" != *tail* ]]; then ok_stuck=$el; fi
  if [ -z "$ok_mem" ] && [ "$el" -le 60 ] && [[ "$m" == *Runner.Worker* && "$m" != *python3* ]]; then ok_mem=$el; fi
  if [ -z "$ok_end" ] && [[ "$e" == *Runner.Listener* && "$e" != *bash* ]] && [ "$el" -gt 3 ]; then ok_end=$el; fi
  [ -n "$ok_stuck" ] && [ -n "$ok_mem" ] && [ -n "$ok_end" ] && break
  sleep 2
done
if [ -n "$ok_stuck" ]; then echo "stuck: PASS in ${ok_stuck}s"; else echo "stuck: FAIL, left: $(comms_of stuck)"; fi
if [ -n "$ok_mem" ]; then echo "memory: PASS in ${ok_mem}s"; else echo "memory: FAIL, left: $(comms_of memory) high events $(awk '/^high/{print $2}' /sys/fs/cgroup/ci.slice/ci-probe.slice/memory.events 2>/dev/null)"; fi
if [ -n "$ok_end" ]; then echo "ended: PASS in ${ok_end}s"; else echo "ended: FAIL, left: $(comms_of ended)"; fi
[ -n "$ok_stuck" ] && [ -n "$ok_mem" ] && [ -n "$ok_end" ]
