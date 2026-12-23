#!/bin/bash
# Signal guard for the Topics native engine (see signal-guard.ts).
me=$(basename "$0")
dir=$(cd "$(dirname "$0")" && pwd)
root=$TOPICS_SIGNAL_GUARD_ROOT
ws=$TOPICS_SIGNAL_GUARD_WS
max=20
clean_path=$(printf '%s' "$PATH" | tr ':' '\n' | grep -vxF "$dir" | paste -sd: -)
real() { PATH=$clean_path type -P "$1"; }

table=$(ps -axo pid=,ppid=,pgid= 2>/dev/null)
is_desc() { # $1 pid: descends from the tool's shell?
  [ -n "$root" ] || return 1
  printf '%s\n' "$table" | awk -v p="$1" -v r="$root" '
    { par[$1]=$2 } END { n=0; while (p!="" && p>1 && n<4096) { if (p==r) exit 0; p=par[p]; n++ } exit 1 }'
}
cwd_of() {
  if [ -e "/proc/$1/cwd" ]; then readlink "/proc/$1/cwd"; else lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1; fi
}
by_cwd=0
owned() { # $1 pid
  [ "$1" = "$$" ] && return 0
  is_desc "$1" && return 0
  if [ -n "$ws" ] && [ "$ws" != "/" ] && [ "$ws" != "$HOME" ]; then
    c=$(cwd_of "$1")
    case "$c/" in "$ws"/*) by_cwd=$((by_cwd+1)); [ "$by_cwd" -le "$max" ] && return 0 ;; esac
  fi
  return 1
}
refused=()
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
    echo "topics signal guard: refused, no signal sent. ${#refused[@]} target(s) are not processes of this agent (not started by this command, cwd not in the workspace): ${refused[*]:0:12}"
    echo "Kill only the precise pid you started (save \$! when you launch it). With lsof, put -a between EVERY filter: lsof -tnP -a -iTCP:PORT -sTCP:LISTEN, and check the list before killing it."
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
    case "$a" in %*) ;; *) [[ "$a" =~ ^-?[0-9]+$ ]] && targets+=("$a") ;; esac
  done
  [ "$sig" = "0" ] && return 2
  return 0
}

case "$me" in
  kill)
    if [ "$1" = "--check" ]; then shift; kill_targets "$@"; [ $? = 2 ] && exit 0
      check_pids "${targets[@]}"; [ ${#refused[@]} -eq 0 ] || deny; exit 0; fi
    kill_targets "$@"; if [ $? != 2 ]; then check_pids "${targets[@]}"; [ ${#refused[@]} -eq 0 ] || deny; fi
    exec "$(real kill)" "$@" ;;
  pkill)
    args=("$@"); [[ "${args[0]}" =~ ^-([0-9]+|[A-Z][A-Z0-9]*)$ ]] && args=("${args[@]:1}")
    pids=$("$(real pgrep)" "${args[@]}" 2>/dev/null | grep -vx "$$")
    check_pids $pids; [ ${#refused[@]} -eq 0 ] || deny
    exec "$(real pkill)" "$@" ;;
  killall)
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
