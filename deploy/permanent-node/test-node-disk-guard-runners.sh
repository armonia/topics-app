#!/bin/bash
# Runner basins of the guard, on a fake /srv, always dry (NODE_DISK_DRY=1): nothing is deleted or linked.
# @covers SYSTEM-DISK-05
# _diag: the runner never prunes its diagnostic logs (20/12: 9.7 GB over 14 runners, ~1.4 GB a day).
# dedup: the same browsers, node and Rust toolchains sit in every runner home (20/12: 28 GB of identical files).
set -u
G=${G:-/usr/local/sbin/node-disk-guard}; t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; fail=0
s=$t/srv
mkdir -p "$s/runner-a/_diag/pages" "$s/runner-b/_diag" "$s/runner-a/externals/node24/bin" "$s/rh-b/.cache/ms-playwright/chromium-1/bin" \
  "$s/rh-c/.rustup/toolchains/stable/bin"
head -c 2097152 /dev/urandom > "$s/runner-a/externals/node24/bin/node"
cp "$s/runner-a/externals/node24/bin/node" "$s/rh-b/.cache/ms-playwright/chromium-1/bin/chrome"   # same content: linked
head -c 2097152 /dev/urandom > "$s/rh-c/.rustup/toolchains/stable/bin/rustc"                       # different: kept apart
head -c 10240 /dev/urandom > "$s/runner-a/externals/node24/small"
cp "$s/runner-a/externals/node24/small" "$s/rh-c/.rustup/toolchains/stable/small"                  # under 1 MB: never linked
head -c 1048576 /dev/zero > "$s/runner-a/_diag/pages/old.log"; touch -d '-5 days' "$s/runner-a/_diag/pages/old.log"
: > "$s/runner-a/_diag/Runner_now.log"                                                              # the live listener log
: > "$s/runner-b/_diag/Worker_new.log"; touch -d '-1 hour' "$s/runner-b/_diag/Worker_new.log"
run() { NODE_DISK_SRV=$s NODE_DISK_OFFLOAD=$t/off NODE_DISK_CARGO_SHARED=$t/cargo NODE_DISK_TMP=$t/tmp \
  NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G"; }
ck() { if printf '%s\n' "$out" | grep -q -- "$1"; then echo "ok   $2"; else echo "FAIL $2"; fail=1; fi; }
nk() { if printf '%s\n' "$out" | grep -q -- "$1"; then echo "FAIL $2"; fail=1; else echo "ok   $2"; fi; }
out=$(run)
ck "runner-diag.*runner-a/_diag (1 file)" "diag older than 3 days listed"
nk "runner-diag.*runner-b" "diag written an hour ago kept"
ck "unirei 1 file uguali" "identical toolchain file across runners linked, the small and the different one not"
[ -f "$s/runner-a/_diag/pages/old.log" ] && echo "ok   dry deletes nothing" || { echo "FAIL dry deleted"; fail=1; }
[ "$(stat -c %h "$s/runner-a/externals/node24/bin/node")" = 1 ] && echo "ok   dry links nothing" || { echo "FAIL dry linked"; fail=1; }
exit $fail
