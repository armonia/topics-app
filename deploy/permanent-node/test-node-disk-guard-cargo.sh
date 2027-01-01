#!/bin/bash
# Cargo targets and test scratch of the guard, on a fake tree. Dry (NODE_DISK_DRY=1) except the last block, which calls
# the emergency function alone on its own fake folder. Linux only (GNU tools, flock, /proc): CI and the node.
set -u
G=${G:-/usr/local/sbin/node-disk-guard}; t=$(mktemp -d); holder=""
trap '[ -n "$holder" ] && kill $holder 2>/dev/null; rm -rf "$t"' EXIT; fail=0
export NODE_DISK_ROOT_HOME=$t/no-root NODE_DISK_OFFLOAD=$t/no-off  # never the real /root nor the real offload folder
# Builds that other jobs of the same user run meanwhile stay out of sight: only the fake cargo of case (c) counts.
mkdir -p "$t/bin"; real_ps=$(command -v ps)
cat > "$t/bin/ps" <<PS
#!/bin/sh
[ "\$*" = "-e -o euid=,comm=" ] || exec $real_ps "\$@"
$real_ps -e -o pid=,euid=,comm= | awk -v mine="\$(cat "$t/cargo.pid" 2>/dev/null)" '\$3 !~ /^(cargo|rustc|rustdoc|clippy|build-script)/ || \$1 == mine {print \$2, \$3}'
PS
# The first `du` after "$t/du.starts-cargo" appears starts a fake cargo before it answers.
cat > "$t/bin/du" <<DU
#!/bin/sh
if mv "$t/du.starts-cargo" "$t/du.started" 2>/dev/null; then
  "$t/bin/cargo" 300 >/dev/null 2>&1 & echo \$! > "$t/cargo.pid"; sleep 1
fi
exec $(command -v du) "\$@"
DU
chmod +x "$t/bin/ps" "$t/bin/du"; export PATH="$t/bin:$PATH"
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
  NODE_DISK_TOPICS_HOME=$t/no-home NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=$1 NODE_DISK_FREE_GB=100 NODE_DISK_STATE=$t/s.json bash "$G"; }
chk() { if printf '%s\n' "$out" | grep -qE "^(tolgo|toglierei) $1 .*$2"; then [ "$3" = drop ]; else [ "$3" = keep ]; fi && echo "ok   $2 $3 ($4)" || { echo "FAIL $2 should $3 ($4)"; fail=1; }; }
out=$(run 60)
chk cargo-target big_1 drop ok; chk cargo-target fresh_1 keep ok; chk cargo-target small_1 keep ok
chk cargo-target stale_1 drop ok; chk cargo-target busy_1 keep ok; chk cargo-target warm_1 keep ok
chk cargo-target old_1 drop ok; chk cargo-target new_1 keep ok
chk test-tmp old_1 drop ok; chk test-tmp new_1 keep ok; chk test-tmp old_2 drop ok; chk test-tmp old_3 keep ok
grep -q '"cargo-target":' "$t/s.json" && echo "ok   basin in the state" || { echo "FAIL basin missing from the state"; fail=1; }
out=$(run 10)
chk cargo-target warm_1 drop pressure; chk cargo-target fresh_1 keep pressure; chk cargo-target busy_1 keep pressure
said() { if printf '%s\n' "$out" | grep -qE "$1"; then echo "ok   $2"; else echo "FAIL $2"; fail=1; fi; }
said "^keeping cargo-target .*fresh_1.*over the 1G cap: written" "why an over-cap target stays is in the log"

# (e) a Topics checkout inside a copy, one level deeper; the same with its run alive stays
mk off/w/deep_1/repo/native/x/target 1100 120
mk off/w/live_1/repo/native/x/target 1100 120
# (f) a folder of w that is itself a target
mk off/w/bare_1 1100 120; mk off/w/barefresh_1 1100 5
mkdir -p "$t/off/w/.vivi"; echo run > "$t/off/w/.vivi/live_1"
out=$(run 60)
chk cargo-target deep_1 drop "(e) deeper level"; chk cargo-target live_1 keep "alive run"
chk cargo-target bare_1 drop "(f) the folder is the target"; chk cargo-target barefresh_1 keep "(f) written 5 minutes ago"

# Emergency under 12 GB free, on its own shared folder.
mk em/quiet 200 1; mk em/held 20 1; : > "$t/em/quiet/debug/.cargo-lock"
mk em-off/w/bare 200 1; mk em-off/w/copy/target 200 1
em() { NODE_DISK_SRV=$t/no-srv NODE_DISK_OFFLOAD=$t/em-off NODE_DISK_CARGO_SHARED=$t/em NODE_DISK_TMP=$t/tmp NODE_DISK_TOPICS_HOME=$t/no-home \
  NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_FREE_GB=$1 NODE_DISK_STATE=$t/s.json bash "$G"; }
stop() { kill $holder 2>/dev/null; wait $holder 2>/dev/null; holder=""; }
stop
sleep 300 < "$t/em/held/debug/deps/bin" & holder=$!; sleep 1
out=$(em 5)
chk cargo-shared quiet drop "(a) written a minute ago, 5 GB free"; chk cargo-shared held keep "(b) a file open"
chk cargo-shared em-off/w/bare drop "(a) a folder of w that is a target"; chk cargo-shared em-off/w/copy keep "(a) a copy with its target inside"
out=$(em 13)
chk cargo-shared quiet keep "(d) 13 GB free"
stop
cp "$(command -v sleep)" "$t/bin/cargo"; "$t/bin/cargo" 300 & holder=$!; echo $holder > "$t/cargo.pid"; sleep 1
out=$(em 5)
chk cargo-shared quiet keep "(c) cargo alive"
stop; : > "$t/cargo.pid"

# For real, on the fake folder only: a held lock keeps it, a free one empties it and leaves lock and tag.
real() { NODE_DISK_LIB=1 NODE_DISK_OFFLOAD=$t/em-off NODE_DISK_CARGO_SHARED=$t/em NODE_DISK_FREE_GB=5 NODE_DISK_STATE=$t/s.json NODE_DISK_DRY="" \
  bash -c '. "$1"; cargo_emergency' _ "$G"; }
( exec 9< "$t/em/quiet/debug/.cargo-lock"; flock 9; exec sleep 300 ) & holder=$!; sleep 1
out=$(real)
said "^keeping cargo-shared .*quiet: cargo lock not taken" "a held cargo lock keeps the folder"
stop
: > "$t/du.starts-cargo"
out=$(real); holder=$(cat "$t/cargo.pid")
said "^keeping cargo-shared .*quiet: cargo or rustc is running" "a cargo born while du measures keeps the folder"
[ -f "$t/em/quiet/debug/deps/bin" ] && echo "ok   its files are still there" || { echo "FAIL files deleted under a live cargo"; fail=1; }
stop; : > "$t/cargo.pid"
out=$(real)
chk cargo-shared quiet drop "free lock"
[ ! -e "$t/em/quiet/debug/deps/bin" ] && [ -f "$t/em/quiet/debug/.cargo-lock" ] && [ -f "$t/em/quiet/CACHEDIR.TAG" ] &&
  echo "ok   emptied, lock and tag stay" || { echo "FAIL emptied folder has the wrong content"; fail=1; }
[ ! -e "$t/em-off/w/bare/debug/deps/bin" ] && [ -f "$t/em-off/w/copy/target/debug/deps/bin" ] &&
  echo "ok   the folder of w that is a target is emptied, the copy is not" || { echo "FAIL wrong folder of w emptied"; fail=1; }
exit $fail
