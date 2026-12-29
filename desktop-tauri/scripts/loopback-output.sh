#!/usr/bin/env bash
# A Mac with no loudspeaker that can still be listened to: the output becomes a
# loopback device, and `level` records it and prints the peak in dBFS.
# For CI machines only: `setup` installs a driver and changes the output.
set -euo pipefail
DEVICE="BlackHole 2ch"

case "${1:-}" in
  setup)
    [ "${CI:-}" = "true" ] || { echo "CI only: this changes the Mac's sound output" >&2; exit 2; }
    brew install --quiet blackhole-2ch switchaudio-osx sox
    sudo killall coreaudiod || true
    for _ in $(seq 30); do
      SwitchAudioSource -a -t output 2>/dev/null | grep -qF "$DEVICE" && break
      sleep 1
    done
    SwitchAudioSource -t output -s "$DEVICE"
    SwitchAudioSource -t system -s "$DEVICE"
    ;;
  level)
    sox -t coreaudio "$DEVICE" -n trim 0.2 1.5 stats 2>&1 \
      | awk '/^Pk lev dB/ { print ($4 == "-inf") ? -200 : $4; found = 1 } END { exit !found }'
    ;;
  *) echo "usage: $0 setup|level" >&2; exit 2 ;;
esac
