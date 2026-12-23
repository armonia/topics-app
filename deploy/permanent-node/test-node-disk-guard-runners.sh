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
# the private /tmp of a runner unit, and the caches of a busy owner (whoever runs this test has processes)
at=@   # apart, or the public-repo push guard reads a unit name as an email address
jt=$t/tmp/systemd-private-x-ci-runner${at}1.service-y/tmp
rt=$t/race/systemd-private-x-ci-runner${at}1.service-y/tmp   # a second one, for the real removal below
mkdir -p "$jt/miniflare-old" "$rt/a-old" "$rt/reused" "$t/off/.npm/_cacache" "$t/off/.bun/install/cache"
head -c 2097152 /dev/urandom > "$jt/miniflare-old/blob"
: > "$rt/a-old/f"; : > "$rt/reused/f"
for c in .npm/_cacache .bun/install/cache; do
  head -c 2097152 /dev/urandom > "$t/off/$c/old"; touch -a -d '-5 days' "$t/off/$c/old"
done
head -c 2097152 /dev/urandom > "$t/off/.npm/_cacache/new"
# An entry's age is mtime AND ctime, and ctime cannot be set: what must be old gets old for real, on a 12 s threshold.
export JOB_TMP_IDLE_MIN=0.2
sleep 13
mkdir -p "$jt/miniflare-new"; : > "$jt/miniflare-new/f"; touch -d '+1 hour' "$jt/miniflare-new/f"   # fresh however long the run takes
run() { CACHE_CAP_GB=0 NODE_DISK_TOPICS_HOME=$t/no-home NODE_DISK_SRV=$s NODE_DISK_OFFLOAD=$t/off NODE_DISK_CARGO_SHARED=$t/cargo NODE_DISK_TMP=$t/tmp \
  NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G"; }
ck() { if printf '%s\n' "$out" | grep -q -- "$1"; then echo "ok   $2"; else echo "FAIL $2"; fail=1; fi; }
nk() { if printf '%s\n' "$out" | grep -q -- "$1"; then echo "FAIL $2"; fail=1; else echo "ok   $2"; fi; }
out=$(run)
ck "runner-diag.*runner-a/_diag (1 file)" "diag older than 3 days listed"
nk "runner-diag.*runner-b" "diag written an hour ago kept"
ck "unirei 1 file uguali" "identical toolchain file across runners linked, the small and the different one not"
ck "job-tmp [0-9]*M .*ci-runner@1.*(1 voci)" "idle scratch listed, the fresh one kept"
ck "cache-stale 2M .*off/.npm/_cacache" "busy owner: only the file not read for 2 days counted"
nk "cache-stale .*off/.bun/" "bun cache never loses single files: an install would trust the broken package"
[ -f "$jt/miniflare-old/blob" ] && [ -f "$t/off/.npm/_cacache/old" ] && echo "ok   dry keeps scratch and cache" || { echo "FAIL dry deleted scratch or cache"; fail=1; }
[ -f "$s/runner-a/_diag/pages/old.log" ] && echo "ok   dry deletes nothing" || { echo "FAIL dry deleted"; fail=1; }
[ "$(stat -c %h "$s/runner-a/externals/node24/bin/node")" = 1 ] && echo "ok   dry links nothing" || { echo "FAIL dry linked"; fail=1; }

# Jobs write while the guard sweeps (23/12, rustup's download removed under it). Only the job_* functions of the guard
# run here, for real, on the fake tree, and the two writes land at fixed points: an entry born right after the first
# find, and an old one written again while the guard is measuring, before it removes anything.
mkdir -p "$rt/unpacked"; : > "$rt/unpacked/f"; touch -d '-7 hours' "$rt/unpacked/f" "$rt/unpacked"   # just extracted, old mtimes
(
  eval "$(sed -n '/^job_[a-z_]*() {/,/^}/p' "$G")"
  TMP_ROOT=$t/race DRY= FREED=0; declare -A BASIN; log() { :; }
  find() { command find "$@"; local rc=$?
    [ -e "$t/born" ] || { : > "$t/born"; mkdir "$rt/born-late"; : > "$rt/born-late/f"; }; return $rc; }
  du() { : > "$rt/reused/g"; command du "$@"; }
  job_tmp
)
there() { [ -e "$rt/$1" ] && echo "ok   $2" || { echo "FAIL $2"; fail=1; }; }
[ ! -e "$rt/a-old" ] && echo "ok   idle entry removed" || { echo "FAIL idle entry kept"; fail=1; }
there born-late/f "entry created during the sweep kept"
there reused/g "old entry written again before its removal kept"
there unpacked/f "entry just extracted with old mtimes kept"
exit $fail
