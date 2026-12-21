# Sourced by the native bash tool before the agent's command, and through
# BASH_ENV by every non-interactive bash below it (so 'bash -c' children too).
__tsg_self=${BASH_SOURCE[0]}
case "$0" in "$(dirname "$__tsg_self")"/*) return 0 ;; esac  # the guard scripts themselves
if [ -z "$TOPICS_SIGNAL_GUARD_ROOT" ]; then
  export TOPICS_SIGNAL_GUARD_ROOT=$$ TOPICS_SIGNAL_GUARD_WS="$(cd "$1" 2>/dev/null && pwd -P)"
fi
export __tsg_dir=$(cd "$(dirname "$__tsg_self")" && pwd)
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
