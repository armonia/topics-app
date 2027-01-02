#!/bin/bash
# Signal guard for the Topics native engine (see signal-guard.ts).
# Signal 0 only asks whether a process is there, and -l only names the signals.
# Scripts do both in loops, so they are answered before the process table is read.
# After -0, plain pids only: no second option.
if [ "${0##*/}" = kill ] && { [ "$1" = -l ] || [ "$1" = -L ] ||
    { [ "$1" = -0 ] && [[ "${*:2}" =~ ^[0-9]+(\ [0-9]+)*$ ]]; }; }; then
  IFS=:
  for d in $PATH; do
    case "$d" in "${0%/*}"|*/topics-signal-guard*) continue ;; esac
    [ -f "$d/kill" ] && [ -x "$d/kill" ] && exec "$d/kill" "$@"
  done
  unset IFS
fi
me=$(basename "$0")
dir=$(cd "$(dirname "$0")" && pwd)
root=$TOPICS_SIGNAL_GUARD_ROOT
ws=$TOPICS_SIGNAL_GUARD_WS
max=20
# EVERY guard folder leaves the PATH, not only this one: with two versions of the
# scripts in it, 'real kill' found the other guard, which found this one, for ever.
clean_path=$(printf '%s' "$PATH" | tr ':' '\n' | awk -v d="$dir" '$0 != d && !index($0, "/topics-signal-guard")' | paste -sd: -)
real() { PATH=$clean_path type -P "$1"; }

table=$(ps -axo pid=,ppid=,pgid=,uid= 2>/dev/null)
# A detached script outlives the tool's shell: what it started is still below it.
# Not when the guard replaced that shell (exec), nor when the parent is the server
# or runs it: an orphan falls to systemd --user, which hosts every chat.
caller=$PPID
[ "$$" = "$root" ] || printf '%s\n' "$table" | awk -v p="$TOPICS_SIGNAL_GUARD_PROTECT" -v c="$caller" '
  { par[$1]=$2 } END { n=0; while (p!="" && p>1 && n<4096) { if (p==c) exit 0; p=par[p]; n++ } exit 1 }' && caller=""
is_desc() { # $1 pid: descends from the tool's shell, or from the calling process?
  [ -n "$root" ] || return 1
  printf '%s\n' "$table" | awk -v p="$1" -v r="$root" -v c="$caller" '
    { par[$1]=$2 } END { n=0; while (p!="" && p>1 && n<4096) { if (p==r || p==c) exit 0; p=par[p]; n++ } exit 1 }'
}
started_of() { # $1 pid: the start mark, as chat-processes.ts records it
  local s f boot
  if [ -r "/proc/$1/stat" ]; then
    s=$(cat "/proc/$1/stat" 2>/dev/null); read -ra f <<< "${s##*) }"
    read -r boot < /proc/sys/kernel/random/boot_id
    echo "${boot%%-*}.${f[19]}"
  else
    read -ra f <<< "$(LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null)"
    local IFS=_; echo "${f[*]}"
  fi
}
by_chat() { # $1 pid: it, or a process above it, was left running by this chat
  local p=$1 n=0 found=1
  [ -n "$TOPICS_SIGNAL_GUARD_OWNED" ] || return 1
  while [ -n "$p" ] && [ "$p" -gt 1 ] && [ "$n" -lt 4096 ]; do
    [ "$p" = "$TOPICS_SIGNAL_GUARD_PROTECT" ] && return 1 # never the server, nor what it runs
    case " $TOPICS_SIGNAL_GUARD_OWNED " in
      *" $p:"*) case " $TOPICS_SIGNAL_GUARD_OWNED " in *" $p:$(started_of "$p") "*) found=0 ;; esac ;;
    esac
    p=$(printf '%s\n' "$table" | awk -v p="$p" '$1==p {print $2}'); n=$((n+1))
  done
  return $found
}
cwd_of() {
  if [ -e "/proc/$1/cwd" ]; then readlink "/proc/$1/cwd"; else lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1; fi
}
argv_of() { # $1 pid: fills argv
  argv=()
  if [ -r "/proc/$1/cmdline" ]; then
    while IFS= read -r -d '' a; do argv+=("$a"); done 2>/dev/null < "/proc/$1/cmdline"
  else
    read -r -a argv <<< "$(ps -ww -o command= -p "$1" 2>/dev/null)"
  fi
}
test_path() { # $1 path: sets folder when it is inside a test temp folder
  local p=$1 r
  case "$p" in /private/tmp/*) p=${p#/private} ;; esac
  case "$p/" in */../*|*/./*|*//*) return 1 ;; esac
  case "$p" in /tmp/topics-tt-?*/?*) ;; *) return 1 ;; esac
  if [ -e "$p" ]; then # a link that leaves the folder does not count
    r=$(readlink -f "$p" 2>/dev/null)
    case "$r" in /private/tmp/*) r=${r#/private} ;; esac
    case "$r" in /tmp/topics-tt-?*/?*) p=$r ;; *) return 1 ;; esac
  fi
  r=${p#/tmp/}; folder=/tmp/${r%%/*}
}
runs_test_file() { # $1 pid: its program, or the script it interprets, is a test's
  local exe
  exe=$(readlink "/proc/$1/exe" 2>/dev/null)
  test_path "${exe% (deleted)}" && return 0
  argv_of "$1"
  test_path "${argv[0]}" && return 0
  case "${argv[0]##*/}" in
    sh|bash|dash|zsh|node|perl|ruby|python*|Python) test_path "${argv[1]}" ;;
    bun) if [ "${argv[1]}" = run ]; then test_path "${argv[2]}"; else test_path "${argv[1]}"; fi ;;
    *) return 1 ;;
  esac
}
cwds() { # "pid cwd" of every process
  if [ -d /proc/self ]; then
    ls -l /proc/[0-9]*/cwd 2>/dev/null | sed -n 's|.* /proc/\([0-9]*\)/cwd -> |\1 |p'
  else
    lsof -d cwd -Fpn 2>/dev/null | awk '/^p/ {p=substr($0,2)} /^n/ {print p, substr($0,2)}'
  fi
}
folder_in_use() { # $1 test temp folder: does a live test use it?
  [ -e "$1" ] || return 1
  local owner="" tests t
  tests=$(ps -axww -o pid=,command= 2>/dev/null | grep -E '^ *[0-9]+ +([^ ]*/)?bun +(.* )?test( |$)')
  if [ -f "$1/.owner-pid" ]; then
    read -r owner < "$1/.owner-pid"
    [ -n "$owner" ] && ps -p "$owner" >/dev/null 2>&1 && return 0
  elif [ -n "$tests" ]; then
    return 0
  fi
  [ -n "$tests" ] || return 1
  case "$tests " in *"${1##*/}/"*|*"${1##*/} "*) return 0 ;; esac
  for t in $(cwds | F="/${1##*/}/" awk 'index($0 "/", ENVIRON["F"]) {print $1}'); do
    printf '%s\n' "$tests" | awk -v p="$t" '$1==p {f=1} END {exit !f}' && return 0
  done
  return 1
}
term_only=1
test_orphan() { # $1 pid: else sets why to the condition that failed
  local ppid uid
  read -r ppid uid <<< "$(printf '%s\n' "$table" | awk -v p="$1" '$1==p {print $2, $4}')"
  if ! runs_test_file "$1"; then why="its program or script is not under a topics-tt- temp folder"
  elif [ "$ppid" != 1 ]; then why="its parent is not 1, so it is not an orphan"
  elif [ "$uid" != "$(id -u)" ]; then why="it belongs to another user"
  elif folder_in_use "$folder"; then why="a live test uses $folder"
  elif [ $term_only != 1 ]; then why="an orphan of a test takes TERM only"
  else return 0
  fi
  return 1
}
by_cwd=0
owned() { # $1 pid
  [ "$1" = "$$" ] && return 0
  is_desc "$1" && return 0
  by_chat "$1" && return 0
  if [ -n "$ws" ] && [ "$ws" != "/" ] && [ "$ws" != "$HOME" ]; then
    c=$(cwd_of "$1")
    case "$c/" in "$ws"/*) by_cwd=$((by_cwd+1)); [ "$by_cwd" -le "$max" ] && return 0 ;; esac
  fi
  [ ${#whys[@]} -lt 12 ] || return 1 # already refused: spare the lookups
  test_orphan "$1" && return 0
  whys+=("$1: $why")
  return 1
}
refused=()
whys=()
check_pids() {
  for p in "$@"; do
    case "$p" in
      -*) g=${p#-}; members=$(printf '%s\n' "$table" | awk -v g="$g" '$3==g {print $1}')
          [ -n "$members" ] || { refused+=("$p"); continue; }
          for m in $members; do owned "$m" || { refused+=("$p"); break; }; done ;;
      *) ps -p "$p" >/dev/null 2>&1 || continue; owned "$p" || refused+=("$p") ;;
    esac
  done
}
deny() {
  {
    echo "topics signal guard: refused, no signal sent. ${#refused[@]} target(s) are not processes of this chat (not started by this command or an earlier one of this chat or its sub-agents, cwd not in the workspace): ${refused[*]:0:12}"
    echo "You can stop what this chat started, also in an earlier command: kill that exact pid (save \$! when you launch it); one started with run_command or run_script takes stop_process. Anything else is not yours: leave it, or ask the person to stop it. With lsof, put -a between EVERY filter: lsof -tnP -a -iTCP:PORT -sTCP:LISTEN, and check the list before killing it."
    [ ${#whys[@]} -eq 0 ] || { echo "Not an orphan of a test either:"; printf '  %s\n' "${whys[@]}"; }
  } >&2
  exit 1
}

# kill: parse like the bash builtin / BSD kill, keep only process targets.
kill_targets() {
  local opts=1 sig=""
  targets=()
  while [ $# -gt 0 ]; do
    a=$1; shift
    if [ $opts = 1 ]; then
      case "$a" in
        --) opts=0; continue ;;
        -l|-L) return 2 ;;
        -s|-n) sig=$1; shift; continue ;;
        -[0-9]*|-[A-Za-z]*) sig=${a#-}; opts=0; continue ;;
      esac
    fi
    opts=0
    case "$a" in
      %*|--) ;;
      *) if [[ "$a" =~ ^-?[0-9]+$ ]]; then targets+=("$a"); else term_only=0; fi ;; # an option not parsed above may change the signal
    esac
  done
  [ "$sig" = "0" ] && return 2
  case "$sig" in ""|15|TERM|SIGTERM|term|sigterm) ;; *) term_only=0 ;; esac
  return 0
}

term_args() { # pkill/killall: any option beyond these may change the signal
  local a
  for a in "$@"; do case "$a" in -f|-x|-15|-TERM|-SIGTERM) ;; -*) term_only=0 ;; esac; done
}

case "$me" in
  kill)
    if [ "$1" = "--check" ]; then shift; kill_targets "$@"; [ $? = 2 ] && exit 0
      check_pids "${targets[@]}"; [ ${#refused[@]} -eq 0 ] || deny; exit 0; fi
    kill_targets "$@"; if [ $? != 2 ]; then check_pids "${targets[@]}"; [ ${#refused[@]} -eq 0 ] || deny; fi
    exec "$(real kill)" "$@" ;;
  pkill)
    term_args "$@"
    args=("$@"); [[ "${args[0]}" =~ ^-([0-9]+|[A-Z][A-Z0-9]*)$ ]] && args=("${args[@]:1}")
    pids=$("$(real pgrep)" "${args[@]}" 2>/dev/null | grep -vx "$$")
    check_pids $pids; [ ${#refused[@]} -eq 0 ] || deny
    exec "$(real pkill)" "$@" ;;
  killall)
    term_args "$@"
    names=(); skip=0
    for a in "$@"; do
      if [ $skip = 1 ]; then skip=0; continue; fi
      case "$a" in -[cjtu]) skip=1 ;; -*) ;; *) names+=("$a") ;; esac
    done
    pids=""; for n in "${names[@]}"; do pids="$pids $("$(real pgrep)" -x "$n" 2>/dev/null)"; done
    check_pids $pids; [ ${#refused[@]} -eq 0 ] || deny
    exec "$(real killall)" "$@" ;;
esac
echo "topics signal guard: unknown entry $me" >&2; exit 1
