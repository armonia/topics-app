# Sourced by the native bash tool before the agent's command, and through
# BASH_ENV by every non-interactive bash below it (so 'bash -c' children too).
# Every bash below an agent runs this first: no process to find its own folder.
__tsg_self=${BASH_SOURCE[0]}
# An untidy one is made plain: PATH must hold it as the guard names itself.
case "$__tsg_self" in [!/]*|*//*|*/./*|*/../*)
  __tsg_self=$(cd "$(dirname "$__tsg_self")" && pwd)/${__tsg_self##*/} ;;
esac
export __tsg_dir=${__tsg_self%/*}
case "$0" in "$__tsg_dir"/*) return 0 ;; esac  # the guard scripts themselves
if [ -z "$TOPICS_SIGNAL_GUARD_ROOT" ]; then
  export TOPICS_SIGNAL_GUARD_ROOT=$$ TOPICS_SIGNAL_GUARD_WS="$(cd "$1" 2>/dev/null && pwd -P)"
fi
export BASH_ENV="$__tsg_self"
case ":$PATH:" in *":$__tsg_dir:"*) ;; *) export PATH="$__tsg_dir:$PATH" ;; esac
# Without the builtin, 'command kill' resolves to the wrapper in PATH and
# 'builtin kill' fails. The function maps job specs (%1) to pids first.
enable -n kill
kill() {
  local a out=()
  for a in "$@"; do case "$a" in %*) out+=($(jobs -p "$a")) ;; *) out+=("$a") ;; esac; done
  "$__tsg_dir/kill" "${out[@]}"
}
readonly -f kill
