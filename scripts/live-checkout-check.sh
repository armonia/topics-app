#!/bin/bash
# Is the production checkout fit to run? One check for every door that starts
# the server: the hot reload (server-reload-gate.sh) and every launch of
# start-prod.sh (boot, crash relaunch, restart-when-idle, launchd).
#
# Usage: live-checkout-check.sh APP_DIR
# Exit 0 when it may run, 1 (with the reason on stdout, and the alarm raised)
# when it may not. Only the MAIN working tree is judged: a linked worktree
# carries its own branch by design.
#
# Why (09/12): a native turn checked out topics/mercurial-orbit in the live
# checkout, merged origin/main into it, and the server restarted on that
# unmerged branch. post-checkout undoes a branch move, but other doors move main
# too (reset --hard, update-ref, rebase, bisect, a local commit or merge).
set -uo pipefail
APP_DIR="${1:?usage: live-checkout-check.sh APP_DIR}"
g() { git -C "$APP_DIR" "$@"; }

# Only the checkout start-prod.sh marked as production (topics.production): a
# developer's clone or a CI checkout on a detached PR head is none of this.
# The production callers (start-prod.sh, and the reload gate it runs through
# the watcher) set TOPICS_PRODUCTION_CHECK=1: for them a missing marker is an
# alarm of its own and the checkout is judged all the same, never a silent pass.
marker_missing=""
if [ "$(g config --bool topics.production 2>/dev/null)" != true ]; then
  [ "${TOPICS_PRODUCTION_CHECK:-}" = 1 ] || exit 0
  marker_missing="marcatore topics.production mancante"
fi
gd=$(g rev-parse --path-format=absolute --git-dir 2>/dev/null) || exit 0
[ "$gd" = "$(g rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ] || exit 0

refuse=""; late=""
branch=$(g symbolic-ref -q --short HEAD || echo "HEAD staccato su $(g rev-parse --short HEAD)")
if [ "$branch" != main ]; then
  refuse="e' su «${branch}», non su main"
elif g rev-parse -q --verify origin/main >/dev/null; then
  # Ahead of origin on main's own line: only the merges a Topics land makes,
  # which sit here until the push right after the land. A land merge is a
  # two-parent commit "merge task <uuid>..." that brings in that card's delivered commit
  # (the author cannot tell: every commit here carries the same identity).
  # Anything else is someone's commit or merge on production.
  db="${DATA_DIR:-$APP_DIR/data}/topics.db"
  foreign=""; oldest_land=""
  while IFS=$'\t' read -r sha ts parents subject; do
    id=$(printf '%s' "$subject" | sed -nE 's/^merge task ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}).*/\1/p')
    set -- $parents
    # The card's own delivered commit must come in through THIS merge (in its
    # second parent, not already on the first), and the card must have moved
    # in the last day: a hand-written "merge task <any uuid>" of some other
    # branch does not carry that commit.
    delivered=""
    if [ -n "$id" ] && [ $# -eq 2 ] && command -v sqlite3 >/dev/null 2>&1; then
      delivered=$(sqlite3 -readonly "$db" "select delivery_commit from tasks where id='$id' and delivery_commit <> '' and updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')" 2>/dev/null)
    fi
    if [ -n "$delivered" ] && g merge-base --is-ancestor "$delivered" "$2" 2>/dev/null \
       && ! g merge-base --is-ancestor "$delivered" "$1" 2>/dev/null; then
      oldest_land=$ts
    else
      foreign="$foreign$sha $subject; "
    fi
  done < <(g log --first-parent --format='%h%x09%ct%x09%P%x09%s' origin/main..HEAD 2>/dev/null)
  if [ -n "$foreign" ]; then
    refuse="ha su main commit che non sono su origin/main ne' land: ${foreign:0:200}"
  elif [ -n "$oldest_land" ] && [ $(( $(date +%s) - oldest_land )) -gt "${LAND_PUSH_GRACE_S:-1800}" ]; then
    # Not a reason to hold production on old code, but a failed push must not stay invisible.
    late="un land e' su main da oltre $(( ${LAND_PUSH_GRACE_S:-1800} / 60 )) minuti senza essere su origin"
  fi
fi
if [ -z "$refuse" ] && ! g diff --cached --quiet 2>/dev/null; then
  refuse="ha modifiche in staging ($(g diff --cached --name-only | head -3 | tr '\n' ' '))"
fi
# The last SHA fit for production: what start-prod.sh runs when a later check fails.
if [ -z "$refuse" ]; then
  mkdir -p "$HOME/.topics" 2>/dev/null && g rev-parse HEAD > "$HOME/.topics/last-good-sha" 2>/dev/null
fi
[ -n "$marker_missing" ] && late="${late:+$late; }$marker_missing"
[ -z "$refuse" ] && [ -z "$late" ] && exit 0

if [ -n "$refuse" ]; then
  msg="il checkout di produzione $refuse: il server non parte su codice non unito (gira l'ultimo SHA buono)"
else
  msg="il checkout di produzione: $late"
fi
echo "$msg"
# The alarm: the log line (read by the Punto), a Topics notification when the
# server answers, and a macOS banner. Each is best effort; the exit code is not.
# The same alarm at most once an hour (the periodic check runs every 10 minutes).
stamp="$HOME/.topics/live-checkout-alarm"
last=$(cat "$stamp" 2>/dev/null)
if [ "${last#* }" = "$msg" ] && [ $(( $(date +%s) - ${last%% *} )) -lt "${ALARM_REPEAT_S:-3600}" ]; then
  TOPICS_GATE_NO_NOTIFY=1
fi
if [ -z "${TOPICS_GATE_NO_NOTIFY:-}" ]; then
  mkdir -p "$HOME/.topics" 2>/dev/null && echo "$(date +%s) $msg" > "$stamp"
  mkdir -p "$HOME/.topics/logs" 2>/dev/null
  echo "== $(date '+%F %T') production refused: $msg" >> "$HOME/.topics/logs/live-checkout-refused.log" 2>/dev/null
  body=$(printf '{"title":"Topics: produzione fuori da main","body":%s,"dedupeKey":"live-checkout-%s"}' "$(printf '%s' "$msg" | sed 's/\\/\\\\/g; s/"/\\"/g; s/^/"/; s/$/"/')" "$(date +%Y%m%d%H)")
  curl -sk -m 3 -o /dev/null -X POST -H 'Content-Type: application/json' -d "$body" \
    "https://127.0.0.1:${TOPICS_PORT:-3333}/api/notifications" 2>/dev/null || true
  [ "${TOPICS_ALARM_BANNER:-1}" = 1 ] && command -v osascript >/dev/null 2>&1 \
    && osascript -e "display notification \"$(printf '%s' "$msg" | tr '"' "'")\" with title \"Topics: produzione fuori da main\"" >/dev/null 2>&1
fi
[ -n "$refuse" ] && exit 1
exit 0
