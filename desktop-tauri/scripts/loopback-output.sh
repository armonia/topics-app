#!/usr/bin/env bash
# A Mac with no loudspeaker that can still be listened to: the output becomes a
# loopback device, and `level` records it and prints the peak in dBFS.
# For CI machines only: `setup` installs a driver, changes the output, and lets
# the job record without the dialog nobody is there to answer.
set -euo pipefail
DEVICE="BlackHole 2ch"
[ "${CI:-}" = "true" ] || { echo "CI only: this changes the Mac's sound output" >&2; exit 2; }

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
    brew install --quiet blackhole-2ch switchaudio-osx sox
    allow_recording
    sudo killall coreaudiod || true
    for _ in $(seq 30); do
      SwitchAudioSource -a -t output 2>/dev/null | grep -qF "$DEVICE" && break
      sleep 1
    done
    SwitchAudioSource -t output -s "$DEVICE"
    SwitchAudioSource -t system -s "$DEVICE"
    ;;
  level)
    # A recording that is not allowed hangs: better an error than a stuck job.
    perl -e 'alarm 20; exec @ARGV' sox -t coreaudio "$DEVICE" -n trim 0.2 1.5 stats 2>&1 \
      | awk '/^Pk lev dB/ { print ($4 == "-inf") ? -200 : $4; found = 1 } END { exit !found }'
    ;;
  *) echo "usage: $0 setup|level" >&2; exit 2 ;;
esac
