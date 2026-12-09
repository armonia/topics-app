#!/bin/bash
# Security patches right away, reboot as soon as the server is free. Installed by install-security-autopatch.sh.
#
# A busy GitHub runner is NEVER rebooted under: on 09/12 18:51 the old version forced the reboot after 6 h
# "despite: job CI" and killed unit (1) of run 48372069750 mid-job (exit 143, "runner has received a shutdown
# signal"). Past the 6 h deadline we now DRAIN instead: every idle runner unit is stopped (a Listener stopped
# before it acquires a job loses nothing, the job stays queued on GitHub, see ci-governor.py), busy ones finish
# their job (the governor caps a job's lifetime), and the reboot happens on the first round with no Worker left.
# Units stay enabled, so the boot brings them all back. Topics agents are still overridden after 6 h: the node
# restart is lossless for them (topics-lossless.conf), a CI job is not.
#
# Test hooks (test-security-autopatch.sh): AUTOPATCH_DRY=1 logs the actions without doing them,
# AUTOPATCH_REBOOT_FLAG / AUTOPATCH_PENDING / AUTOPATCH_LOG / AUTOPATCH_SKIP_APT relocate the state.
LOG=${AUTOPATCH_LOG:-/var/log/security-autopatch.log}
FLAG=${AUTOPATCH_REBOOT_FLAG:-/var/run/reboot-required}
pending=${AUTOPATCH_PENDING:-/var/lib/security-autopatch.pending}
stamp=${AUTOPATCH_APT_STAMP:-/var/lib/security-autopatch.apt}
DEADLINE_S=${AUTOPATCH_DEADLINE_S:-21600}
DRY=${AUTOPATCH_DRY:-0}
log(){ echo "$(date -Is) $*" >> "$LOG"; }
act(){ if [ "$DRY" = 1 ]; then log "dry: $*"; else "$@"; fi; }

# apt once an hour even though the timer ticks every 10 min (the short tick only serves the drain)
if [ "${AUTOPATCH_SKIP_APT:-0}" != 1 ] && [ $(( $(date +%s) - $(cat "$stamp" 2>/dev/null || echo 0) )) -ge 3300 ]; then
  date +%s > "$stamp"
  apt-get update -qq >/dev/null 2>&1 || { log "apt update failed"; exit 1; }
  before=$(dpkg-query -W -f='${Package}=${Version}\n' | sort)
  unattended-upgrade >/dev/null 2>&1 || log "unattended-upgrade exited $?"
  after=$(dpkg-query -W -f='${Package}=${Version}\n' | sort)
  changed=$(comm -13 <(echo "$before") <(echo "$after") | tr '\n' ' ')
  [ -n "$changed" ] && log "upgraded: $changed"
fi
[ -f "$FLAG" ] || exit 0
[ -f "$pending" ] || { date +%s > "$pending"; log "reboot requested by: $(tr '\n' ' ' < /var/run/reboot-required.pkgs 2>/dev/null)"; }
age=$(( $(date +%s) - $(cat "$pending") ))

# Runner units of every repo hosted here (ci-runner@, zenocms-runner@, auth-worker-runner@ ...).
runner_units(){ systemctl list-units --type=service --state=active --no-legend --plain '*runner@*' 2>/dev/null | awk '{print $1}'; }
# Busy = a Runner.Worker inside the unit's cgroup (the job's process tree lives there).
unit_busy(){
  local cg; cg=$(systemctl show -p ControlGroup --value "$1" 2>/dev/null)
  [ -n "$cg" ] && [ -d "/sys/fs/cgroup$cg" ] || return 1
  find "/sys/fs/cgroup$cg" -name cgroup.procs -exec cat {} + 2>/dev/null | while read -r p; do
    [ "$(cat /proc/$p/comm 2>/dev/null)" = Runner.Worker ] && echo y && break
  done | grep -q y
}
ci_busy(){ pgrep -x Runner.Worker >/dev/null || pgrep -f 'Runner.Worker' >/dev/null; }
agent_busy(){ pgrep -u topics -x claude >/dev/null; }

if [ "$age" -lt "$DEADLINE_S" ]; then
  busy=$(ci_busy && echo "CI job"; agent_busy && echo "Topics agent")
  [ -n "$busy" ] && { log "reboot postponed ($(echo $busy), waiting for $((age/60)) min)"; exit 0; }
else
  # Past the deadline: drain the idle runners, never touch a busy one.
  for u in $(runner_units); do
    unit_busy "$u" || { act systemctl stop "$u"; log "drain: stopped idle $u"; }
  done
  if ci_busy; then log "reboot postponed (CI job still running, draining, waiting for $((age/60)) min)"; exit 0; fi
fi
log "rebooting now (waiting for $((age/60)) min)"
act rm -f "$pending"
act systemctl reboot
