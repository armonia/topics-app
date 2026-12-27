# The signal guard on Windows, sourced before the agent's command and, through
# BASH_ENV, by every non-interactive bash below it. Git Bash has neither
# 'ps -axo' nor 'lsof', so a process cannot be placed in the workspace: only the
# background jobs of the shell that sends the signal take one.
__tsg_self=${BASH_SOURCE[0]}
case "$0" in "$(dirname "$__tsg_self")"/*) return 0 ;; esac  # the guard scripts themselves
export __tsg_dir=$(cd "$(dirname "$__tsg_self")" && pwd)
export BASH_ENV="$__tsg_self"
case ":$PATH:" in *":$__tsg_dir:"*) ;; *) export PATH="$__tsg_dir:$PATH" ;; esac
# Without the builtin, 'command kill' resolves to the refusing wrapper in PATH.
enable -n kill
__tsg_refuse() {
  echo "topics signal guard: refused, no signal sent: $1. On Windows only the background jobs of this command take a signal: start the process with & and use kill %1 or kill \$!." >&2
  return 1
}
kill() {
  local a own sent=0 i=1 args=("$@")
  own=" $(jobs -p | tr '\n' ' ') "
  case "${1-}" in
    -l|-L) ;;
    *)
      case "${1-}" in -s|-n) i=3; [ "${2-}" = 0 ] && sent=1 ;; --) i=2 ;; -0) i=2; sent=1 ;; -*) i=2 ;; esac
      # Signal 0 only asks whether the process is there.
      if [ $sent = 0 ]; then
        for a in "${args[@]:$((i-1))}"; do
          case "$a" in
            --|%*) ;;
            *) case "$own" in *" $a "*) ;; *) __tsg_refuse "$a is not a job of this shell"; return 1 ;; esac ;;
          esac
        done
      fi
      ;;
  esac
  enable kill
  builtin kill "$@"
  a=$?
  enable -n kill
  return $a
}
pkill() { __tsg_refuse "pkill picks its targets by name"; }
killall() { __tsg_refuse "killall picks its targets by name"; }
export -f __tsg_refuse kill pkill killall
