#!/bin/bash
# Test: the guard caps cargo target/ dirs of shared offload copies (10 GB, here 1 MB via override).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mk() {  # name sizeMB ageMin
  mkdir -p "$T/w/$1/target"; touch "$T/w/$1/target/CACHEDIR.TAG"
  head -c $(( $2 * 1024 * 1024 )) /dev/zero > "$T/w/$1/target/blob"
  touch -d "-$3 minutes" "$T/w/$1/target/blob" "$T/w/$1/target/CACHEDIR.TAG" "$T/w/$1/target"
}
mk big-old 3 120; mk big-fresh 3 5; mk small-old 0 120; mk big-private_r123 3 120
mkdir -p "$T/w/big-old/.offload-manifest"
run() { NODE_DISK_OFFLOAD=$T NODE_DISK_TARGET_CAP_GB=0 NODE_DISK_STATE=$T/state.json NODE_DISK_FREE_PCT=90 NODE_DISK_DRY= bash "$HERE/node-disk-guard.sh" >/dev/null 2>&1; }
# cap 0 GB means every non-empty target is over the cap; size-0 target still counts as "under" only when du < 0 MB, so use 1 MB blobs
run
fail=0
[ -e "$T/w/big-old/target" ] && { echo "FAIL: old big target kept"; fail=1; }
[ -e "$T/w/big-fresh/target" ] || { echo "FAIL: fresh target removed"; fail=1; }
[ -e "$T/w/big-private_r123/target" ] || { echo "FAIL: private copy touched by cargo cap"; fail=1; }
[ $fail = 0 ] && echo "ok"
exit $fail
