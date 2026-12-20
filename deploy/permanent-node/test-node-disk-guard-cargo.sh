#!/bin/bash
# Cargo targets and test scratch of the guard, on a fake tree, always dry (NODE_DISK_DRY=1): nothing is deleted.
set -u
G=${G:-/usr/local/sbin/node-disk-guard}; t=$(mktemp -d); holder=""
trap '[ -n "$holder" ] && kill $holder 2>/dev/null; rm -rf "$t"' EXIT; fail=0
mk() {  # path under $t, MB, minutes old
  local d=$t/$1; mkdir -p "$d/debug/deps"; : > "$d/CACHEDIR.TAG"
  fallocate -l "$2M" "$d/debug/deps/bin" 2>/dev/null || dd if=/dev/zero of="$d/debug/deps/bin" bs=1M count="$2" status=none
  find "$t/$(echo "$1" | cut -d/ -f1-3)" -exec touch -d "-$3 min" {} +
}
mk off/w/big_1/services/ch/target 1100 120     # over the cap, idle: dropped
mk off/w/fresh_1/target 1100 5                 # over the cap, written 5 minutes ago: kept
mk off/w/small_1/target 200 120                # under the cap, 2 hours idle: kept (still a warm build)
mk off/w/stale_1/desktop/target 200 2000       # under the cap, idle for more than a day: dropped
mk off/w/busy_1/sub/target 1100 120            # over the cap, a process works in the copy: kept
mk off/w/warm_1/target 200 240                 # under the cap, 4 hours idle: kept, dropped only under the threshold
mk shared/cargo/old_1 200 2000                 # the Topics node's shared target dir, idle for a day: dropped
mk shared/cargo/new_1 200 60                   # same, one hour: kept
mkdir -p "$t/tmp/topics-tt-old_1/x" "$t/tmp/topics-tt-new_1/x" "$t/tmp/topics-test-data-old_2" "$t/tmp/other-old_3"
find "$t/tmp/topics-tt-old_1" "$t/tmp/topics-test-data-old_2" "$t/tmp/other-old_3" -exec touch -d "-2000 min" {} +
( cd "$t/off/w/busy_1/sub" && exec sleep 300 ) & holder=$!; sleep 1
run() { NODE_DISK_SRV=$t/no-srv NODE_DISK_OFFLOAD=$t/off NODE_DISK_CARGO_SHARED=$t/shared/cargo NODE_DISK_TMP=$t/tmp TARGET_CAP_GB=1 \
  NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=$1 NODE_DISK_STATE=$t/s.json "$G"; }
chk() { if printf '%s\n' "$out" | grep -q "$1.*$2"; then [ "$3" = drop ]; else [ "$3" = keep ]; fi && echo "ok   $2 $3 ($4)" || { echo "FAIL $2 should $3 ($4)"; fail=1; }; }
out=$(run 60)
chk cargo-target big_1 drop ok; chk cargo-target fresh_1 keep ok; chk cargo-target small_1 keep ok
chk cargo-target stale_1 drop ok; chk cargo-target busy_1 keep ok; chk cargo-target warm_1 keep ok
chk cargo-target old_1 drop ok; chk cargo-target new_1 keep ok
chk test-tmp old_1 drop ok; chk test-tmp new_1 keep ok; chk test-tmp old_2 drop ok; chk test-tmp old_3 keep ok
grep -q '"cargo-target":' "$t/s.json" && echo "ok   basin in the state" || { echo "FAIL basin missing from the state"; fail=1; }
out=$(run 10)
chk cargo-target warm_1 drop pressure; chk cargo-target fresh_1 keep pressure; chk cargo-target busy_1 keep pressure
exit $fail
