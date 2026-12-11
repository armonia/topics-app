#!/bin/bash
# The health check of a release, on the restart that actually runs it (start-prod.sh starts
# one per server launch in release mode).
#
# Usage: release-boot-check.sh <sha>
#
# Why here and not in release.sh switch (10/12): the switch only moves `current` and asks the
# server for restart-when-idle, which waits for the agents to stop, up to 25 minutes. Judging
# the release inside the switch meant rolling back a perfectly good release just because the
# agents were busy. The judgement belongs to the boot that runs it:
#   - healthz answers with <sha> within RELEASE_BOOT_S (180 s): the release is marked healthy
#     ($RELEASES/.healthy) and later boots of it are not judged again;
#   - it does not: `current` goes back to `previous` (if that is another ready release), the
#     failure is written to the release log and stdout (topics-server.log), and the server is
#     stopped so the supervisor loop relaunches on the previous release.
# One check per release at a time (a lock directory): a boot loop relaunching every few
# seconds does not stack checks, and the clock runs from the first launch.
set -uo pipefail
sha="${1:?usage: release-boot-check.sh <sha>}"
RELEASES="${TOPICS_RELEASES_DIR:-$HOME/.topics/releases}"
URL="${TOPICS_RELEASE_URL:-https://127.0.0.1:3333}"
DAEMON_STATE="${TOPICS_RELEASE_DAEMON_STATE:-$HOME/.topics/daemon-state.json}"
BOOT_S="${RELEASE_BOOT_S:-180}"
LOG="${RELEASE_LOG:-$HOME/.topics/logs/release.log}"
PIDFILE="${SERVER_PIDFILE:-/tmp/topics-server.pid}"

[ "$(cat "$RELEASES/.healthy" 2>/dev/null)" = "$sha" ] && exit 0
mkdir -p "$(dirname "$LOG")"
say() { echo "[$(date '+%d/%m %H:%M:%S')] release: $*" | tee -a "$LOG"; }
lock="$RELEASES/.boot-check-$sha"
if ! mkdir "$lock" 2>/dev/null; then
  kill -0 "$(cat "$lock/pid" 2>/dev/null || echo 0)" 2>/dev/null && exit 0
  rm -rf "$lock"; mkdir "$lock" 2>/dev/null || exit 0
fi
echo $$ >"$lock/pid"
trap 'rm -rf "$lock"' EXIT

hz() {
  curl -sk -m5 -H "Authorization: Bearer $(jq -r .token "$DAEMON_STATE" 2>/dev/null)" "$URL/__daemon/healthz" 2>/dev/null \
    | jq -r ".$1 // empty" 2>/dev/null
}
target() { [ -L "$RELEASES/$1" ] && basename "$(readlink "$RELEASES/$1")"; }

t0=$SECONDS
while [ $((SECONDS - t0)) -lt "$BOOT_S" ]; do
  if [ "$(hz commit)" = "$sha" ]; then
    echo "$sha" >"$RELEASES/.healthy.tmp" && mv -f "$RELEASES/.healthy.tmp" "$RELEASES/.healthy"
    say "${sha:0:10} sana: healthz risponde in $((SECONDS - t0))s"
    # The desktop shell serves the window from the checkout's public/, not from the release:
    # it gets this release's bundle now that the server runs it, or every window stays on the
    # old bundle while the server announces the new one (release-mirror-public.sh).
    # The state root: passed by start-prod.sh, or the one every supervisor exports.
    state="${TOPICS_STATE_ROOT:-${TOPICS_SUPERVISOR_STATE_DIR:-}}"
    if [ -n "$state" ]; then
      /bin/bash "$(dirname "$0")/release-mirror-public.sh" "$RELEASES/$sha/public" "$state/public" \
        && say "public/ del checkout dal bundle di ${sha:0:10}" \
        || say "ATTENZIONE: public/ del checkout non aggiornato da ${sha:0:10}: le finestre restano sul bundle di prima"
    fi
    exit 0
  fi
  # Another switch moved `current` meanwhile: this release is not the one to judge any more.
  [ "$(target current)" = "$sha" ] || exit 0
  sleep 1
done

prev=$(target previous)
if [ -z "$prev" ] || [ "$prev" = "$sha" ] || [ ! -f "$RELEASES/$prev/.release-ok" ]; then
  say "ATTENZIONE: ${sha:0:10} non risponde a healthz in ${BOOT_S}s e non c'e' una release precedente a cui tornare"
  exit 1
fi
[ "$(target current)" = "$sha" ] || exit 0
ln -sfn "$RELEASES/$prev" "$RELEASES/.current.tmp" \
  && { mv -fh "$RELEASES/.current.tmp" "$RELEASES/current" 2>/dev/null || mv -fT "$RELEASES/.current.tmp" "$RELEASES/current"; } \
  || { say "ATTENZIONE: ${sha:0:10} non risponde e current non torna su ${prev:0:10}"; exit 1; }
date -u +%FT%TZ >"$RELEASES/.failed-$sha" 2>/dev/null
say "ROLLBACK AL RIAVVIO: ${sha:0:10} non risponde a healthz in ${BOOT_S}s, current rimesso su ${prev:0:10}"
pid=$(cat "$PIDFILE" 2>/dev/null)
[ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null
exit 2
