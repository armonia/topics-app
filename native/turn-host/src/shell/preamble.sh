# Sourced by the native bash tool before the agent's command, and through
# BASH_ENV by every non-interactive bash below it (so 'bash -c' children too).
__tsg_self=${BASH_SOURCE[0]}
# No subshell and no 'dirname' here: this file runs in every bash an agent starts.
__tsg_up=${__tsg_self%/*}; [ "$__tsg_up" != "$__tsg_self" ] || __tsg_up=.
case "$0" in "$__tsg_up"/*) return 0 ;; esac  # the guard scripts themselves
if [ -z "$TOPICS_SIGNAL_GUARD_ROOT" ]; then
  export TOPICS_SIGNAL_GUARD_ROOT=$$ TOPICS_SIGNAL_GUARD_WS="$(cd "$1" 2>/dev/null && pwd -P)"
fi
case "$__tsg_up" in /*) export __tsg_dir="$__tsg_up" ;; *) export __tsg_dir=$(cd "$__tsg_up" && pwd) ;; esac
unset __tsg_up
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
