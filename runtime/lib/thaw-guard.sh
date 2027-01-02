# The guard of one freeze: a process of its own, so that a stopped tree is
# continued even when whoever stopped it is dead or stuck. Both servers embed
# this file and run it as `sh -c <text> thaw-guard <record> <owner> <seconds>`.
#
# <record> holds one `pid start` line per stopped process, written before the
# signal: the start as `started_of` of `turn-host/src/chat_procs.rs` writes it, which
# neither the clock nor a time zone moves: on Linux as the kernel counts it, elsewhere
# the date of `ps` in UTC, joined by `_`. The guard ends quietly when the record is removed (the ordinary thaw).
# When the owner is gone, or after <seconds>, it sends SIGCONT to every recorded
# process whose start time still matches, to its group and to its descendants.
# A pid whose start time differs belongs to somebody else and is never signalled. A date
# with spaces, of an earlier server, says no zone, and a line may have no start at all: they
# prove nothing, so the pid is continued. It does nothing to one that runs.
PATH=/bin:/usr/bin:$PATH
LC_ALL=C
export PATH LC_ALL
record=$1
owner=$2
max=$3
# How long the guard asks who the recorded pids are before it continues them all.
patience=${4:-30}

date_of() { TZ=UTC ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//;s/ *$//;s/  */_/g'; }
mark_of() {
  [ -r "/proc/$1/stat" ] || return 0
  stat=$(cat "/proc/$1/stat" 2>/dev/null)
  # The name is in brackets and may hold spaces and brackets of its own.
  set -- ${stat##*) }
  [ $# -ge 20 ] || return 0
  shift 19
  read -r boot </proc/sys/kernel/random/boot_id || return 0
  echo "${boot%%-*}.$1"
}
# $2: what is written of it, which says in which words to ask again.
start_of() { case $2 in *_*) date_of "$1" ;; *) mark_of "$1" ;; esac; }

born=
# One that is gone already is not asked about: `ps` may not return.
if kill -0 "$owner" 2>/dev/null; then
  born=$(mark_of "$owner")
  [ -n "$born" ] || born=$(date_of "$owner")
fi
from=$(date +%s)
tick=0
while [ -f "$record" ]; do
  kill -0 "$owner" 2>/dev/null || break
  [ $(($(date +%s) - from)) -ge "$max" ] && break
  tick=$((tick + 1))
  if [ $((tick % 5)) -eq 0 ]; then
    case $(ps -o stat= -p "$owner" 2>/dev/null) in *Z*) break ;; esac
    now=$(start_of "$owner" "$born")
    [ -n "$born" ] && [ -n "$now" ] && [ "$now" != "$born" ] && break
  fi
  sleep 1
done

# `ps` may fail, or never return, and nobody else may hold this record: after a while
# whoever is alive is continued without asking. In doubt, as above.
main=$$
(
  sleep "$patience"
  [ -f "$record" ] || exit 0
  while read -r pid started; do
    case $pid in '' | *[!0-9]*) continue ;; esac
    [ "$pid" -gt 1 ] || continue
    kill -s CONT -- "-$pid" 2>/dev/null
    kill -s CONT -- "$pid" 2>/dev/null
  done <"$record"
  rm -f "$record"
  kill "$main" 2>/dev/null
) &

while [ -f "$record" ]; do
  unread=0
  roots=
  while read -r pid started; do
    case $pid in '' | *[!0-9]*) continue ;; esac
    [ "$pid" -gt 1 ] || continue
    case $started in
      '' | *' '*)
        kill -0 "$pid" 2>/dev/null && roots="$roots $pid"
        continue
        ;;
    esac
    now=$(start_of "$pid" "$started")
    if [ -z "$now" ]; then
      kill -0 "$pid" 2>/dev/null && unread=1
      continue
    fi
    [ "$now" = "$started" ] && roots="$roots $pid"
  done <"$record"
  if [ -n "$roots" ]; then
    targets=$(ps -axo pid=,ppid=,pgid= 2>/dev/null | awk -v roots="$roots" '
      { parent[$1] = $2; group[$1] = $3 }
      END {
        n = split(roots, r, " ")
        for (i = 1; i <= n; i++) want[r[i]] = 1
        more = 1
        while (more) {
          more = 0
          for (p in parent) if (!(p in want) && parent[p] + 0 > 1 && (parent[p] in want)) { want[p] = 1; more = 1 }
        }
        for (p in want) {
          if (group[p] + 0 > 1) print "-" group[p]
          print p
        }
      }')
    for target in ${targets:-$roots}; do kill -s CONT -- "$target" 2>/dev/null; done
  fi
  # A live pid `ps` said nothing about is asked again.
  [ "$unread" -eq 0 ] && { rm -f "$record"; break; }
  sleep 1
done
