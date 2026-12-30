#!/usr/bin/env bash
# A Mac with no loudspeaker that can still be listened to: the output becomes a
# loopback device, and `level` prints the peak of what is played on it, in dBFS.
# For CI machines only: `setup` installs a driver, changes the output, and lets
# the job record without the dialog nobody is there to answer.
set -euo pipefail
DEVICE="BlackHole 2ch"
[ "${CI:-}" = "true" ] || { echo "CI only: this changes the Mac's sound output" >&2; exit 2; }
TOOL="${RUNNER_TEMP:-/tmp}/loopback-output"

# Every program the image already trusts with something may record too. The rows
# are copied from the ones there, so the columns are whatever this macOS has.
allow_recording() {
  local db
  for db in "$HOME/Library/Application Support/com.apple.TCC/TCC.db" "/Library/Application Support/com.apple.TCC/TCC.db"; do
    sudo sqlite3 "$db" "
      CREATE TEMP TABLE t AS SELECT * FROM access WHERE client_type = 1 GROUP BY client;
      UPDATE t SET service = 'kTCCServiceMicrophone', auth_value = 2, csreq = NULL,
        indirect_object_identifier = 'UNUSED', indirect_object_identifier_type = NULL, indirect_object_code_identity = NULL;
      INSERT OR REPLACE INTO access SELECT * FROM t;
      SELECT 'may record: ' || client FROM access WHERE service = 'kTCCServiceMicrophone';" || true
  done
  sudo killall tccd 2>/dev/null || true
}

case "${1:-}" in
  setup)
    brew install --quiet --cask blackhole-2ch
    swiftc -O -o "$TOOL" "$(dirname "$0")/loopback-output.swift"
    allow_recording
    sudo killall coreaudiod || true
    for _ in $(seq 30); do
      "$TOOL" use "$DEVICE" 2>/dev/null && break
      sleep 1
    done
    "$TOOL" use "$DEVICE"
    # A device that hears nothing would call every page silent. One listen lasts 1.3 s
    # and can fall between two sounds, or before the first one is out.
    (for _ in $(seq 15); do afplay /System/Library/Sounds/Submarine.aiff; done) &
    player=$!
    sleep 1
    is_heard() { awk -v heard="$heard" 'BEGIN { exit !(heard > -40) }'; }
    for _ in $(seq 6); do
      heard="$("$0" level)"
      echo "a known sound reads $heard dBFS"
      is_heard && break
    done
    # The loop first, or it would start the next sound; silence from here on.
    kill "$player" 2>/dev/null || true
    killall afplay 2>/dev/null || true
    wait "$player" 2>/dev/null || true
    is_heard
    ;;
  level)
    # A recording that is not allowed can hang: better an error than a stuck job.
    perl -e 'alarm 20; exec @ARGV' "$TOOL" level "$DEVICE"
    ;;
  *) echo "usage: $0 setup|level" >&2; exit 2 ;;
esac
