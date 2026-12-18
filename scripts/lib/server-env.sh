# Env hygiene for scripts/start-prod.sh (sourced, bash only).
#
# `source ~/.topics-server-env` only ADDS to the supervisor's environment: a
# variable removed or commented out of the file stayed exported to every server
# relaunched by the loop until the supervisor itself restarted. These two
# functions give each launch a clean base: snapshot the environment once, before
# the file is read, then put it back before every read.

# Remember the environment as it is NOW (call once, before the first source).
server_env_snapshot() {
  SERVER_ENV_BASE_EXPORTS="$(export -p)"
  SERVER_ENV_BASE_NAMES=" $(compgen -e | tr '\n' ' ') "
}

# Drop every exported name that was not in the snapshot, then restore the
# snapshot values (a name the file overrode goes back to its base value).
server_env_restore() {
  local _name
  for _name in $(compgen -e); do
    case "$SERVER_ENV_BASE_NAMES" in
      *" $_name "*) ;;
      *) unset "$_name" 2>/dev/null ;;
    esac
  done
  # declare inside a function is local: -g makes the restore global.
  eval "${SERVER_ENV_BASE_EXPORTS//declare -x /declare -gx }" 2>/dev/null || true
}
