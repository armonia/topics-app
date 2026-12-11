#!/usr/bin/env bash
# Who took the AquaPub console down? Run ON the AquaPub server, as root.
#
# Read-only: it changes nothing, it only collects into one report what is
# needed to answer the question for the window around 9/11 (the "server
# cleanup"), when the containers were removed and the site was dropped from
# nginx.
#
# Usage: sudo scripts/aquapub-shutdown-forensics.sh [since] [until] > report.txt
#   since/until default to 2026-11-07 and 2026-11-12 (any `date -d` format).
set -uo pipefail

since="${1:-2026-11-07}"
until="${2:-2026-11-12}"
pattern='aquapub|docker (rm|stop|kill|compose|system prune|container prune)|compose (down|rm|stop)|sites-(enabled|available)|nginx|prune'

section() { printf '\n===== %s =====\n' "$*"; }

section "host"
hostname; date -Is; uptime

section "logins in the window (last, wtmp + rotated)"
for f in /var/log/wtmp /var/log/wtmp.1; do
  [ -r "$f" ] && last -F -f "$f" --since "$since" --until "$until" 2>/dev/null
done

section "ssh / sudo in the window (journal + auth.log)"
# Separate calls: journalctl ANDs a unit filter with a _COMM match.
{
  journalctl --since "$since" --until "$until" -u ssh -u sshd --no-pager 2>/dev/null
  journalctl --since "$since" --until "$until" _COMM=sudo + _COMM=su --no-pager 2>/dev/null
} | grep -Ei 'accepted|session opened|COMMAND=' | head -500
# auth.log has no year: keep the lines whose "Mon DD" falls in the window.
zgrep -hEi 'accepted|COMMAND=' /var/log/auth.log* 2>/dev/null \
  | awk -v s="$(date -d "$since" +%m%d)" -v u="$(date -d "$until" +%m%d)" '
      BEGIN { split("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec", m, " ")
              for (i = 1; i <= 12; i++) mon[m[i]] = sprintf("%02d", i) }
      $1 in mon { d = mon[$1] sprintf("%02d", $2); if (d >= s && d <= u) print; next }
      { print }' | head -500

section "shell histories mentioning docker/nginx/aquapub"
for h in /root/.bash_history /root/.zsh_history /home/*/.bash_history /home/*/.zsh_history; do
  [ -r "$h" ] || continue
  echo "--- $h ($(stat -c '%y' "$h"))"
  # HISTTIMEFORMAT histories carry "#<epoch>" lines: print them as dates.
  awk '/^#[0-9]+$/ { ts = strftime("%F %T", substr($0, 2)); next }
       { print (ts ? ts "  " : "") $0; ts = "" }' "$h" | grep -Ei "$pattern"
done

section "docker events still in the journal"
journalctl -u docker -u containerd --since "$since" --until "$until" --no-pager 2>/dev/null \
  | grep -Ei 'aquapub|remov|destroy|stop|kill|prune' | head -500

section "containers and images left"
docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.Image}}' 2>/dev/null
docker images --format '{{.Repository}}:{{.Tag}}\t{{.CreatedSince}}' 2>/dev/null | grep -i aquapub

section "nginx: what changed and when"
ls -la --time-style=full-iso /etc/nginx/sites-enabled /etc/nginx/sites-available /etc/nginx/conf.d 2>/dev/null
grep -rl aquapub /etc/nginx 2>/dev/null
journalctl -u nginx --since "$since" --until "$until" --no-pager 2>/dev/null | head -200

section "files touched in the window under /etc/nginx, /opt, /srv, /root, /home"
find /etc/nginx /opt /srv /root /home -xdev -newermt "$since" ! -newermt "$until" \
  -printf '%TY-%Tm-%Td %TH:%TM  %u  %p\n' 2>/dev/null | sort | head -500

section "scheduled jobs that could do a cleanup"
ls -la --time-style=full-iso /etc/cron.* /var/spool/cron/crontabs 2>/dev/null
crontab -l 2>/dev/null
systemctl list-timers --all --no-pager 2>/dev/null
grep -rEl "$pattern" /etc/cron* /var/spool/cron 2>/dev/null

section "auditd (if enabled)"
if command -v ausearch >/dev/null; then
  # ausearch takes a single -x and wants date and time as two arguments.
  for exe in docker nginx rm systemctl; do
    ausearch -ts "$(date -d "$since" +%x)" "$(date -d "$since" +%T)" \
      -te "$(date -d "$until" +%x)" "$(date -d "$until" +%T)" -x "$exe" 2>/dev/null | head -100
  done
fi

exit 0
