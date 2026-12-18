#!/bin/bash
# Cargo target cap of the guard: an idle shared offload copy with an oversized target/ loses it, a recent one stays.
# Runs on a fake offload root with TARGET_CAP_GB=1, never touches the real one. Red on a guard without cargo_targets.
set -u
G=${G:-$(dirname "$0")/node-disk-guard.sh}; t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; fail=0
mk() {  # copy name, age in minutes of the target
  mkdir -p "$t/off/w/$1/target"; : > "$t/off/w/$1/target/CACHEDIR.TAG"
  head -c 2097152 /dev/zero > "$t/off/w/$1/target/big"
  touch -d "$2 minutes ago" "$t/off/w/$1/target" "$t/off/w/$1/target/big" "$t/off/w/$1/target/CACHEDIR.TAG"
}
mk idle 120; mk fresh 5
NODE_DISK_OFFLOAD=$t/off TARGET_CAP_GB=0 NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G" | grep -q "toglierei cargo-target .*/idle/target" \
  && echo "ok   idle oversized target seen" || { echo "FAIL idle target not seen"; fail=1; }
NODE_DISK_OFFLOAD=$t/off TARGET_CAP_GB=0 NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G" | grep -q "cargo-target .*/fresh/" \
  && { echo "FAIL fresh target would be dropped"; fail=1; } || echo "ok   fresh target untouched"
NODE_DISK_OFFLOAD=$t/off TARGET_CAP_GB=0 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G" >/dev/null
[ ! -d "$t/off/w/idle/target" ] && [ -d "$t/off/w/fresh/target" ] && echo "ok   idle target removed, fresh kept" || { echo "FAIL removal"; fail=1; }
exit $fail
