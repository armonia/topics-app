#!/bin/bash
# Runner basins of the guard, on a fake /srv, always dry (NODE_DISK_DRY=1): nothing is deleted or linked.
# @covers SYSTEM-DISK-05, SYSTEM-DISK-14
# _diag: the runner never prunes its diagnostic logs (20/12: 9.7 GB over 14 runners, ~1.4 GB a day).
# dedup: the same browsers, node and Rust toolchains sit in every runner home (20/12: 28 GB of identical files).
set -u
G=${G:-/usr/local/sbin/node-disk-guard}; t=$(mktemp -d); fail=0; holders=()
trap 'kill "${holders[@]}" 2>/dev/null; rm -rf "$t"' EXIT
export NODE_DISK_ROOT_HOME=$t/no-root  # never the real /root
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
# A fake systemd and cgroup tree: every runner unit under test holds a Listener, a real process.
mkdir -p "$t/bin"
printf '#!/bin/sh\n# show -p ControlGroup --value UNIT\nshift 4; echo "/$1"\n' > "$t/bin/systemctl"; chmod 755 "$t/bin/systemctl"
( exec -a /opt/fake/bin/Runner.Listener sleep 300 ) & listener=$!; holders+=("$listener")
unit() { mkdir -p "$t/cg/ci-runner$at$1.service"; echo "$listener" > "$t/cg/ci-runner$at$1.service/cgroup.procs"; }
unit 1
export PATH="$t/bin:$PATH" NODE_DISK_CGROUP="$t/cg" NODE_DISK_TMP_OWNER="$(id -u)"
for c in .npm/_cacache .bun/install/cache; do   # files nobody read for days: the bait of a by-age pruning
  head -c 2097152 /dev/urandom > "$t/off/$c/old"; touch -a -d '-5 days' "$t/off/$c/old"
done
# An entry's age is mtime AND ctime, and ctime cannot be set: what must be old gets old for real, on a 12 s threshold.
export JOB_TMP_IDLE_MIN=0.2
sleep 13
mkdir -p "$jt/miniflare-new"; : > "$jt/miniflare-new/f"; touch -d '+1 hour' "$jt/miniflare-new/f"   # fresh however long the run takes
run() { CACHE_CAP_GB=0 NODE_DISK_SRV=$s NODE_DISK_OFFLOAD=$t/off NODE_DISK_CARGO_SHARED=$t/cargo NODE_DISK_TMP=$t/tmp \
  NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G"; }
ck() { if printf '%s\n' "$out" | grep -q -- "$1"; then echo "ok   $2"; else echo "FAIL $2"; fail=1; fi; }
nk() { if printf '%s\n' "$out" | grep -q -- "$1"; then echo "FAIL $2"; fail=1; else echo "ok   $2"; fi; }
out=$(run)
ck "runner-diag.*runner-a/_diag (1 file)" "diag older than 3 days listed"
nk "runner-diag.*runner-b" "diag written an hour ago kept"
ck "unirei 1 file uguali" "identical toolchain file across runners linked, the small and the different one not"
ck "job-tmp [0-9]*M .*ci-runner@1.*(1 voci)" "idle scratch listed, the fresh one kept"
nk "cache[a-z-]* .*$t/off/" "busy owner: its caches are left alone, never file by file"
[ -f "$jt/miniflare-old/blob" ] && [ -f "$t/off/.npm/_cacache/old" ] && echo "ok   dry keeps scratch and cache" || { echo "FAIL dry deleted scratch or cache"; fail=1; }
[ -f "$s/runner-a/_diag/pages/old.log" ] && echo "ok   dry deletes nothing" || { echo "FAIL dry deleted"; fail=1; }
[ "$(stat -c %h "$s/runner-a/externals/node24/bin/node")" = 1 ] && echo "ok   dry links nothing" || { echo "FAIL dry linked"; fail=1; }

# Everything below removes for real, on fake trees only, by sourcing the guard's functions. A guard without the
# library hook would run a whole real round when sourced: stop before that.
grep -q NODE_DISK_LIB "$G" || { echo "FAIL $G cannot be sourced"; exit 1; }
lib() {  # fake root: source the guard on it (call inside a subshell)
  export NODE_DISK_LIB=1 NODE_DISK_SRV=$1/srv NODE_DISK_OFFLOAD=$1/off NODE_DISK_TOPICS_HOME=$1/home \
    NODE_DISK_TMP=$1/tmp NODE_DISK_STATE=$1/s.json NODE_DISK_DRY=
  . "$G"; declare -gA BASIN=(); log() { :; }  # sourced inside a function: the array must be global
}
gone() { [ ! -e "$1" ] && echo "ok   $2" || { echo "FAIL $2"; fail=1; }; }
there() { [ -e "$1" ] && echo "ok   $2" || { echo "FAIL $2"; fail=1; }; }

# Jobs write while the guard sweeps (23/12, rustup's download removed under it): an entry born right after the first
# find, and an old one written again while the guard is measuring, before it removes anything.
mkdir -p "$rt/unpacked"; : > "$rt/unpacked/f"; touch -d '-7 hours' "$rt/unpacked/f" "$rt/unpacked"   # just extracted, old mtimes
(
  lib "$t/race"; TMP_ROOT=$t/race
  find() { command find "$@"; local rc=$?
    case "$1" in "$rt"/*) [ -e "$t/born" ] || { : > "$t/born"; mkdir "$rt/born-late"; : > "$rt/born-late/f"; } ;; esac; return $rc; }
  du() { : > "$rt/reused/g"; command du "$@"; }
  job_tmp
)
gone "$rt/a-old" "idle entry removed"
there "$rt/born-late/f" "entry created during the sweep kept"
there "$rt/reused/g" "old entry written again before its removal kept"
there "$rt/unpacked/f" "entry just extracted with old mtimes kept"

# Private /tmp folders whose entries are all old: what keeps each one is not its age.
priv() { echo "$t/$1/tmp/systemd-private-x-ci-runner$at$2.service-y/tmp"; }
for n in "job 2" "nocg 3" "empty 4" "held 5" "late 6" "findfail 7" "owner 8"; do
  set -- $n; mkdir -p "$(priv "$1" "$2")/old"; : > "$(priv "$1" "$2")/old/f"
done
h=$(priv held 5); mkdir -p "$h/cwd" "$h/read" "$h/free"; : > "$h/read/f"
victim=$t/victim; mkdir -p "$victim/old" "$t/link/tmp/systemd-private-x-ci-runner${at}9.service-y" "$t/plink/tmp" "$t/plink/real/tmp/old"
: > "$victim/old/f"; ln -s "$victim" "$t/link/tmp/systemd-private-x-ci-runner${at}9.service-y/tmp"
ln -s "$t/plink/real" "$t/plink/tmp/systemd-private-x-ci-runner${at}10.service-y"
for n in 2 5 6 7 8 9 10; do unit $n; done
mkdir -p "$t/cg/ci-runner${at}4.service"; : > "$t/cg/ci-runner${at}4.service/cgroup.procs"   # unit 3 has no cgroup at all
( exec -a /opt/fake/bin/Runner.Worker sleep 300 ) & worker=$!; holders+=("$worker")
echo "$worker" >> "$t/cg/ci-runner${at}2.service/cgroup.procs"
( cd "$h/cwd" && exec sleep 300 ) & holders+=("$!"); echo "$!" >> "$t/cg/ci-runner${at}5.service/cgroup.procs"
sleep 300 < "$h/read/f" & holders+=("$!"); echo "$!" >> "$t/cg/ci-runner${at}5.service/cgroup.procs"
bin=$t/bins/off/cestino-x; mkdir -p "$bin/.hidden" "$bin/plain" "$t/aside"; : > "$bin/.hidden/f"
sleep 13
mkdir "$t/aside/moved"; touch -d '-9 days' "$t/aside/moved"; mv "$t/aside/moved" "$bin/"
( lib "$t/bins"; empty_bins 0.2 )
gone "$bin/.hidden" "old bin entry whose name starts with a dot removed"; gone "$bin/plain" "old bin entry removed"
there "$bin/moved" "old folder moved to the bin just now kept"
( lib "$t/job"; job_tmp )
( lib "$t/nocg"; job_tmp )
( lib "$t/empty"; job_tmp )
( lib "$t/held"; job_tmp )
( lib "$t/late"; du() { echo "$worker" >> "$t/cg/ci-runner${at}6.service/cgroup.procs"; command du "$@"; }; job_tmp )
( lib "$t/findfail"; find() { case "$1" in "$t"/findfail/*) return 1 ;; esac; command find "$@"; }; job_tmp )
( export NODE_DISK_TMP_OWNER=$(( $(id -u) + 1 )); lib "$t/owner"; job_tmp )
( lib "$t/link"; job_tmp )
( lib "$t/plink"; job_tmp )
there "$(priv job 2)/old/f" "unit with a job running left alone"
there "$(priv nocg 3)/old/f" "unit whose cgroup cannot be read left alone"
there "$(priv empty 4)/old/f" "unit with no process listed left alone"
there "$h/cwd" "idle folder a process works in kept"
there "$h/read/f" "idle file a process reads kept"
gone "$h/free" "idle folder nobody holds removed"
there "$(priv late 6)/old/f" "job started between listing and removal: kept"
there "$(priv findfail 7)/old/f" "find failed: not taken for old"
there "$(priv owner 8)/old/f" "folder not owned by systemd's uid left alone"
there "$victim/old/f" "a tmp that is a link is never followed"
there "$t/plink/real/tmp/old" "a unit folder that is a link is never followed"

# The trash of the node's Topics: an entry goes 60 days after it was thrown away, identical files share one copy.
trash=$t/trash/home/.local/share/Trash; mkdir -p "$trash/info"
for n in "old 61" "new 59" "undated 61"; do
  set -- $n; mkdir -p "$trash/files/$1"; head -c 20480 /dev/zero > "$trash/files/$1/same"; echo "$1" > "$trash/files/$1/own"
  printf '[Trash Info]\nPath=/x/%s\nDeletionDate=%s\n' "$1" "$(date -d "-$2 days" +%FT%T)" > "$trash/info/$1.trashinfo"
done
sed -i '/^DeletionDate/d' "$trash/info/undated.trashinfo"; touch -d '-61 days' "$trash/files/undated"
linked() { [ "$trash/files/new/same" -ef "$trash/files/undated/same" ]; }
( lib "$t/trash"; DRY=1; topics_trash )
there "$trash/files/old/own" "dry: nothing leaves the trash"; linked && { echo "FAIL dry linked the trash"; fail=1; }
( lib "$t/trash"; topics_trash )
gone "$trash/files/old" "trash entry of 61 days removed"; gone "$trash/info/old.trashinfo" "its record too"
there "$trash/files/new/own" "trash entry of 59 days kept"; there "$trash/files/undated/own" "trash entry with no date kept"
linked && echo "ok   identical files of the trash share one copy" || { echo "FAIL trash not linked"; fail=1; }
[ "$(cat "$trash/files/new/own" "$trash/files/undated/own" | tr '\n' ' ')" = "new undated " ] && echo "ok   different files of the trash untouched" || { echo "FAIL trash files changed"; fail=1; }

# Caches go only with an idle owner, asked again right before the removal. `ps` is faked: whoever runs this is busy.
me=$(id -u)
fresh() { rm -rf "$t/c"; mkdir -p "$t/c/srv/rh-1/.npm/_cacache" "$t/c/off" "$t/c/home"; : > "$t/c/srv/rh-1/.npm/_cacache/f"; }
cache=$t/c/srv/rh-1/.npm/_cacache
idle_ps() { echo "$me /x/bin/Runner.Listener run"; }
fresh; ( lib "$t/c"; ps() { idle_ps; }; caches 0 ); gone "$cache" "idle owner: cache removed whole"
fresh; ( lib "$t/c"; caches 0 ); there "$cache/f" "busy owner: cache kept"
fresh; ( lib "$t/c"; ps() { return 1; }; caches 0 ); there "$cache/f" "ps failed: cache kept"
fresh; ( lib "$t/c"; ps() { [ -e "$t/c/started" ] && echo "$me bun install"; idle_ps; }
  du() { : > "$t/c/started"; command du "$@"; }; caches 0 ); there "$cache/f" "owner started working during the measure: cache kept"
fresh; ( lib "$t/c"; ps() { idle_ps; }; du() { return 1; }; caches 1 ); there "$cache/f" "size unknown: cache under a cap kept"
fresh; ( lib "$t/c"; ps() { idle_ps; }; BUSY=; caches 0 ); there "$cache/f" "no list of busy folders: nothing removed"

# Checkouts and _temp of the runners: pgrep has to answer "no match", nothing else.
co=$t/c/srv/runner-a/_work/repo; tf=$t/c/srv/runner-a/_work/_temp/x
checkout() { rm -rf "$t/c"; mkdir -p "$co" "$tf" "$t/c/off/dr/prev"; : > "$co/f"; touch -d '-3 hours' "$tf"
  : > "$t/c/off/dr/prev.last"; touch -d '-9 days' "$t/c/off/dr/prev.last"; echo 999999 > "$t/c/off/dr/prev.sid"; }
checkout; ( lib "$t/c"; pgrep() { return 1; }; runner_temp; runner_work; preview_copies 7 )
gone "$co" "runner with no job: checkout removed"; gone "$tf" "runner with no job: _temp removed"; gone "$t/c/off/dr/prev" "dead preview removed"
checkout; ( lib "$t/c"; pgrep() { return 3; }; runner_temp; runner_work; preview_copies 7 )
there "$co/f" "pgrep failed: checkout kept"; there "$tf" "pgrep failed: _temp kept"; there "$t/c/off/dr/prev" "pgrep failed: preview kept"
checkout; ( lib "$t/c"; pgrep() { [ ! -e "$t/c/started" ] && return 1; return 0; }
  du() { : > "$t/c/started"; command du "$@"; }; runner_work ); there "$co/f" "job started while its checkout was measured: kept"
exit $fail
