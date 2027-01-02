#!/bin/bash
# Prova del guardiano sul caso finto: 10% libero finto e niente da togliere deve dare rosso (exit 1, rosso:true nello
# stato), 60% finto deve dare verde. Sul nodo sempre a secco (NODE_DISK_DRY=1): cancella solo in alberi finti suoi.
# @covers SYSTEM-DISK-06, SYSTEM-DISK-15
set -u
G=${G:-/usr/local/sbin/node-disk-guard}; t=$(mktemp -d); holders=(); fail=0
trap '[ ${#holders[@]} -gt 0 ] && kill "${holders[@]}" 2>/dev/null; rm -rf "$t"' EXIT
# the real /srv only slows this down (the daily dedup scan): the runner basins have test-node-disk-guard-runners.sh
export NODE_DISK_SRV=$t/no-srv NODE_DISK_ROOT_HOME=$t/no-root
NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=10 NODE_DISK_STATE=$t/s.json "$G" >/dev/null; rc=$?
[ $rc = 1 ] && grep -q '"rosso":true' $t/s.json && echo "ok   10% libero finto: rosso" || { echo "FAIL 10% finto: exit $rc $(cat $t/s.json)"; fail=1; }
grep -q '"pressure":1' $t/s.json && echo "ok   10% libero finto: pulizia sotto soglia avviata" || { echo "FAIL pressione non avviata"; fail=1; }
NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G" >/dev/null; rc=$?
[ $rc = 0 ] && grep -q '"rosso":false' $t/s.json && echo "ok   60% libero finto: verde" || { echo "FAIL 60% finto: exit $rc"; fail=1; }
# bacino docker (06/12): col Docker rootless di offload acceso il guardiano lo vede
if [ -S "/run/user/$(id -u offload)/docker.sock" ]; then
  NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=60 NODE_DISK_STATE=$t/s.json "$G" | grep -q "pulirei docker" && echo "ok   bacino docker visto" || { echo "FAIL bacino docker non visto"; fail=1; }
fi
systemctl is-active --quiet node-disk-guard.timer && echo "ok   timer attivo" || { echo "FAIL timer spento"; fail=1; }

# Offload working copies under the threshold: 6 hours without a process or a write, on a fake offload tree. A ctime
# cannot be set, so "7 hours later" moves the guard's clock (NODE_DISK_NOW) instead of the files.
o=$t/off; w=$o/w
for c in idle7h idle5h deep5h busy broken_du broken_find linked extracted; do
  mkdir -p "$w/$c/src"; : > "$w/$c/src/f"; : > "$w/$c/.offload-manifest"
done
touch -d '+2 hour' "$w/idle5h/src/f" "$w/deep5h/src/f"   # written 5 hours before the shifted clock
: > "$t/shared-blob"; ln "$t/shared-blob" "$w/linked/src/blob"
# old enough for the former 1-day rule too: what keeps these must be the new one
find "$w/broken_du" "$w/extracted" -exec touch -d '-2 days' {} +
touch -d '-2 days' "$w/broken_find/.offload-manifest"
( cd "$w/busy/src" && exec sleep 300 >/dev/null 2>&1 ) & holders+=("$!")
born=$(date +%s)
mkdir -p "$t/bin"
for c in du find; do   # a measure that fails on one copy
  printf '#!/bin/sh\ncase "$*" in *broken_%s*) exit 1 ;; esac\nexec %s "$@"\n' "$c" "$(command -v "$c")" > "$t/bin/$c"
done
chmod 755 "$t/bin/du" "$t/bin/find"
sleep 3; ln "$t/shared-blob" "$t/shared-blob.2"   # another copy links the same cache file: ctime moves, nothing written
fake() {  # pct [env...]: a dry round on the fake tree only
  local pct=$1; shift
  env PATH="$t/bin:$PATH" NODE_DISK_OFFLOAD="$o" NODE_DISK_CARGO_SHARED="$t/no-cargo" NODE_DISK_TMP="$t/no-tmp" \
    NODE_DISK_TOPICS_HOME="$t/no-home" NODE_DISK_DRY=1 NODE_DISK_FREE_PCT="$pct" NODE_DISK_STATE="$t/f.json" "$@" "$G"
}
listed() { printf '%s\n' "$out" | grep -qE "offload-[a-z]+ .* $w/$1\$"; }
ck() {  # copy drop|keep label
  if listed "$1"; then [ "$2" = drop ]; else [ "$2" = keep ]; fi && echo "ok   $1 $2: $3" || { echo "FAIL $1 should $2: $3"; fail=1; }
}
later=$((born + 6 * 3600 + 1))   # 6 hours after the copies were made, before 6 hours after the second link
out=$(fake 10 NODE_DISK_NOW=$((born + 7 * 3600)))
ck idle7h drop "idle for 7 hours"
ck idle5h keep "idle for 5 hours"
ck deep5h keep "a file deep inside written 5 hours ago"
ck busy keep "a process inside"
ck broken_du keep "du fails"
ck broken_find keep "find fails"
out=$(fake 10 NODE_DISK_NOW=$later)
ck linked drop "a hard link made elsewhere is not a write"
out=$(fake 10)
ck extracted keep "just extracted with old dates"
out=$(fake 60 NODE_DISK_NOW=$((born + 7 * 3600)))
ck idle7h keep "over the threshold nothing changes"
ck extracted keep "over the threshold nothing changes"
touch -d '-8 days' "$w/extracted/.offload-manifest" "$w/extracted"
out=$(fake 60)
ck extracted drop "over the threshold the 7 day rule stays"

# Build output outside the offload copies: only a cargo target, idle a day.
b=$t/stray
tag() { mkdir -p "$1"; echo '# This file is a cache directory tag created by cargo.' > "$1/CACHEDIR.TAG"; }
tag "$b/job/repo/services/x/target"; tag "$b/.cache/rust-target-1"; tag "$b/w/copy/target"; tag "$b/running/target"
mkdir -p "$b/job/repo/node_modules/dep" "$b/job/repo/out" "$b/other/target"
: > "$b/job/repo/package.json"; : > "$b/job/repo/out/result"; : > "$b/other/target/result"
( cd "$b/running" && exec sleep 300 >/dev/null 2>&1 ) & holders+=("$!"); sleep 1
strays() {  # hours from now, free % (60), env...
  local h=$1 pct=${2:-60}; shift $(( $# > 2 ? 2 : $# ))
  env NODE_DISK_OFFLOAD="$b" NODE_DISK_STATE="$t/b.json" NODE_DISK_DRY=1 NODE_DISK_FREE_PCT="$pct" \
    NODE_DISK_TMP="$t/no-tmp" NODE_DISK_TOPICS_HOME="$t/no-home" NODE_DISK_CARGO_SHARED="$t/no-cargo" \
    NODE_DISK_NOW=$(( $(date +%s) + h * 3600 )) "$@" "$G" | grep ' stray-build ' | awk '{print $NF}' | sort
}
out=$(strays 25)
want=$(printf '%s\n' "$b/.cache/rust-target-1" "$b/job/repo/services/x/target" | sort)
[ "$out" = "$want" ] && echo "ok   idle builds outside the copies go, nothing else" || { echo "FAIL strays: $out"; fail=1; }
[ -z "$(strays 23)" ] && echo "ok   written 23 hours ago: kept" || { echo "FAIL strays under a day"; fail=1; }

# The same builds left by root, over ssh: in its .cache, in a checkout of its home, in /tmp. Cargo's own folder carries
# the same tag and stays; so does a build whose checkout has a process. Under the threshold 3 hours are enough.
r=$t/root; m=$t/tmp-root
tag "$r/.cache/steady-target"; tag "$r/bench/native/x/target"; tag "$m/job/target"; tag "$m/mine-target"
tag "$r/.cargo/registry"; tag "$r/.rustup/x"; tag "$r/live/target"; mkdir -p "$r/.cache/browser" "$m/elsewhere"
for d in "$r/live" "$r/.cache/browser" "$m/elsewhere"; do ( cd "$d" && exec sleep 200 >/dev/null 2>&1 ) & holders+=("$!"); done; sleep 1
by_root() { strays "$1" "$2" NODE_DISK_OFFLOAD="$t/no-off" NODE_DISK_ROOT_HOME="$r" NODE_DISK_TMP="$m"; }
want=$(printf '%s\n' "$r/.cache/steady-target" "$r/bench/native/x/target" "$m/job/target" "$m/mine-target" | sort)
same() { [ "$1" = "$2" ] && echo "ok   $3" || { echo "FAIL $3: $1"; fail=1; }; }
same "$(by_root 25 60)" "$want" "root's idle builds go after a day, cargo's own folder and a live checkout stay"
same "$(by_root 23 60)" "" "root's builds written 23 hours ago stay"
same "$(by_root 4 10)" "$want" "under the threshold 4 hours are enough"
same "$(by_root 2 10)" "" "under the threshold 2 hours are not"

# Real removal on fake trees, sourcing the guard's functions. A guard without them would fail here, not run a round.
grep -q '^offload_pressure()' "$G" || { echo "FAIL $G has no offload_pressure"; exit 1; }
real() (  # fake root, scenario function
  root=$1; scenario=$2
  export NODE_DISK_LIB=1 NODE_DISK_OFFLOAD=$root NODE_DISK_STATE=$root/s.json NODE_DISK_DRY= NODE_DISK_FREE_PCT=
  . "$G"; declare -gA BASIN=(); log() { :; }  # sourced inside a function: the array must be global
  NODE_DISK_NOW=$(( $(date +%s) + 8 * 3600 ))
  "$scenario"
  offload_pressure
)
seed() {  # fake root: three idle copies, written in the order a, b, c
  local c
  for c in c a b; do mkdir -p "$1/w/$c"; : > "$1/w/$c/f"; done
  touch -d '+1 min' "$1/w/a/f"; touch -d '+2 min' "$1/w/b/f"; touch -d '+3 min' "$1/w/c/f"
}
gone() { [ ! -e "$1" ] && echo "ok   $2" || { echo "FAIL $2"; fail=1; }; }
there() { [ -e "$1" ] && echo "ok   $2" || { echo "FAIL $2"; fail=1; }; }
# the target is reached once two copies are left
until_target() { TARGET=40; free_pct() { [ "$(ls "$OFF/w" | wc -l)" -le 2 ] && echo 45 || echo 10; }; }
no_df() { free_pct() { :; }; }
starts_meanwhile() {  # a process enters a while it is being measured
  free_pct() { echo 10; }
  du() {
    case "$*" in *"$OFF/w/a") if [ ! -e "$t/entered" ]; then
      ( cd "$OFF/w/a" && exec sleep 300 >/dev/null 2>&1 ) & echo $! > "$t/entered"; sleep 1; fi ;; esac
    command du "$@"
  }
}
written_meanwhile() {  # a is written while it is being measured
  free_pct() { echo 10; }
  du() { case "$*" in *"$OFF/w/a") touch -d '+8 hour' "$OFF/w/a/new" ;; esac; command du "$@"; }
}
seed "$t/r1"; real "$t/r1" until_target
gone "$t/r1/w/a" "oldest copy removed first"; there "$t/r1/w/b" "stops once over the target"; there "$t/r1/w/c" "newest kept"
seed "$t/r2"; real "$t/r2" no_df
there "$t/r2/w/a" "disk use unreadable: nothing removed"
seed "$t/r3"; real "$t/r3" starts_meanwhile
[ -s "$t/entered" ] && holders+=("$(cat "$t/entered")")
there "$t/r3/w/a" "a process that entered during the measure keeps the copy"; gone "$t/r3/w/b" "the idle one next to it goes"
seed "$t/r4"; real "$t/r4" written_meanwhile
there "$t/r4/w/a" "a write during the measure keeps the copy"; gone "$t/r4/w/b" "the idle one next to it goes"
exit $fail
