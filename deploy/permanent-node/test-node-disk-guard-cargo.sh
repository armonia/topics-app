#!/bin/bash
# Test: the guard caps cargo target/ dirs of shared offload copies (10 GB, here 0 via override).
# Runs in dry mode: it reads the "toglierei" lines, so nothing outside the temp dir is ever touched.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mk() {  # name sizeMB ageMin
  mkdir -p "$T/w/$1/target/debug/deps"; touch "$T/w/$1/target/CACHEDIR.TAG"
  head -c $(( $2 * 1024 * 1024 + 1 )) /dev/zero > "$T/w/$1/target/debug/deps/blob"
  touch -d "-$3 minutes" "$T/w/$1/target/debug/deps/blob" "$T/w/$1/target/debug/deps" "$T/w/$1/target/debug" "$T/w/$1/target/CACHEDIR.TAG" "$T/w/$1/target"
}
mk big-old 1 120; mk big-fresh 1 5; mk big-private_r123 1 120; mk big-busyfile 1 120
touch "$T/w/big-busyfile/target/debug/deps/blob"   # old target dir, fresh file deep inside
OUT=$(NODE_DISK_OFFLOAD=$T NODE_DISK_TARGET_CAP_GB=0 NODE_DISK_STATE=$T/state.json NODE_DISK_FREE_PCT=90 NODE_DISK_DRY=1 bash "$HERE/node-disk-guard.sh" 2>&1)
fail=0
has() { printf '%s\n' "$OUT" | grep -q "cargo-target.*$1/target"; }
has big-old || { echo "FAIL: old big target not marked"; fail=1; }
has big-fresh && { echo "FAIL: fresh target marked"; fail=1; }
has big-busyfile && { echo "FAIL: target with a fresh file inside marked"; fail=1; }
has big-private_r123 && { echo "FAIL: private copy touched by cargo cap"; fail=1; }
[ $fail = 0 ] && echo "ok"
exit $fail
