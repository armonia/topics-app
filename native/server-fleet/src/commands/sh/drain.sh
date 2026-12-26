_topics_group_has_peers() {
  _topics_scan_parent="${TMPDIR:-/tmp}"
  if [ ! -d "$_topics_scan_parent" ]; then
    _topics_rows=$(ps -A -o pid=,ppid=,pgid= 2>/dev/null) || return 2
    _topics_found=0
    set -f; set -- $_topics_rows; set +f
    while [ "$#" -ge 3 ]; do
      if [ "$3" = "$$" ] && [ "$1" != "$$" ] && [ "$2" != "$$" ]; then _topics_found=1; fi
      shift 3
    done
    [ "$_topics_found" -eq 1 ]
    return
  fi
  [ -n "$_topics_uid" ] || _topics_uid=$(id -u)
  _topics_snap="$_topics_scan_parent/topics-ps-snapshot-$_topics_uid"
  _topics_now=$(date +%s)
  case "$_topics_now$_topics_uid" in ""|*[!0-9]*) return 2 ;; esac
  _topics_ts=0
  { IFS= read -r _topics_ts; } 2>/dev/null < "$_topics_snap"
  case "$_topics_ts" in ""|*[!0-9]*) _topics_ts=0 ;; esac
  _topics_fresh=1
  if [ -n "$_topics_marker" ]; then [ "$_topics_snap" -nt "$_topics_marker" ] || _topics_fresh=0; fi
  if [ "$_topics_fresh" -eq 0 ] || [ $((_topics_now - _topics_ts)) -ge "${_topics_window:-1}" ]; then
    _topics_lock="$_topics_snap.lock"
    _topics_got_lock=0
    if mkdir "$_topics_lock" 2>/dev/null; then _topics_got_lock=1; else
      _topics_holder=""
      { IFS= read -r _topics_holder; } 2>/dev/null < "$_topics_lock/pid"
      case "$_topics_holder" in ""|*[!0-9]*) _topics_holder=""; _topics_lock_blank=$((${_topics_lock_blank:-0} + 1)) ;; *) _topics_lock_blank=0 ;; esac
      if { [ -n "$_topics_holder" ] && ! kill -0 "$_topics_holder" 2>/dev/null; } || [ "${_topics_lock_blank:-0}" -ge 3 ]; then
        rm -rf "$_topics_lock" 2>/dev/null; _topics_lock_blank=0
        mkdir "$_topics_lock" 2>/dev/null && _topics_got_lock=1
      fi
    fi
    if [ "$_topics_got_lock" -eq 1 ]; then
      printf "%s\n" "$$" > "$_topics_lock/pid" 2>/dev/null
      : > "$_topics_snap.$$.s"
      if ps -A -o pid=,ppid=,pgid= > "$_topics_snap.$$" 2>/dev/null; then
        { printf "%s
" "$_topics_now"; cat "$_topics_snap.$$"; } > "$_topics_snap.$$.n" && touch -r "$_topics_snap.$$.s" "$_topics_snap.$$.n" && mv -f "$_topics_snap.$$.n" "$_topics_snap"
        _topics_scan_rc=$?
      else _topics_scan_rc=2; fi
      rm -f "$_topics_snap.$$" "$_topics_snap.$$.n" "$_topics_snap.$$.s"
      rm -f "$_topics_lock/pid"; rmdir "$_topics_lock" 2>/dev/null
      [ "$_topics_scan_rc" -eq 0 ] || return 2
    else
      sleep 0.3
      [ -r "$_topics_snap" ] || return 2
      if [ -n "$_topics_marker" ] && ! [ "$_topics_snap" -nt "$_topics_marker" ]; then return 0; fi
    fi
  fi
  [ -r "$_topics_snap" ] || return 2
  _topics_found=0
  _topics_first=1
  while IFS=" " read -r _topics_pid _topics_ppid _topics_pgid; do
    if [ "$_topics_first" -eq 1 ]; then _topics_first=0; continue; fi
    if [ "$_topics_pgid" = "$$" ] && [ "$_topics_pid" != "$$" ] && [ "$_topics_ppid" != "$$" ]; then _topics_found=1; fi
  done 2>/dev/null < "$_topics_snap"
  [ "$_topics_found" -eq 1 ]
} 2>/dev/null
_topics_drain_cleanup() {
  rm -f "$_topics_marker"
  [ -n "$_topics_marker_dir" ] || return 0
  [ -z "$(find "$_topics_marker_dir" -maxdepth 1 -name "topics-ps-marker-*" 2>/dev/null)" ] && rm -f "$_topics_marker_dir/topics-ps-snapshot-${_topics_uid:-$(id -u)}"
  return 0
}
_topics_drain_is_slow() {
  [ "$_topics_round" -ge "$_topics_fast_rounds" ] && ! { [ -n "$_topics_stop" ] && [ -e "$_topics_stop" ]; }
}
_topics_drain_pause() {
  if ! _topics_drain_is_slow; then
    _topics_round=$((_topics_round + 1)); sleep 1; return 0
  fi
  _topics_woken=0
  trap '_topics_woken=1; _topics_round=0' TERM
  sleep 10 </dev/null >/dev/null 2>&1 &
  if [ -n "$_topics_stop" ] && [ -e "$_topics_stop" ]; then _topics_woken=1; else wait "$!"; fi
  trap "" TERM
  [ "$_topics_woken" -eq 0 ] || { kill -KILL "$!"; wait "$!"; }
} 2>/dev/null
_topics_wait_for_group_members() {
  _topics_scan_failures=0
  _topics_marker_dir="${TMPDIR:-/tmp}"; [ -d "$_topics_marker_dir" ] || _topics_marker_dir=""
  _topics_marker=""
  if [ -n "$_topics_marker_dir" ]; then _topics_marker="$_topics_marker_dir/topics-ps-marker-$$"; { : > "$_topics_marker"; } 2>/dev/null || _topics_marker=""; fi
  _topics_round=0
  _topics_fast_rounds=30
  while :; do
    _topics_window=1; if _topics_drain_is_slow; then _topics_window=5; fi
    _topics_group_has_peers
    case "$?" in
      0) _topics_scan_failures=0 ;;
      1) _topics_drain_cleanup; return 0 ;;
      *) _topics_scan_failures=$((_topics_scan_failures + 1)); [ "$_topics_scan_failures" -lt 30 ] || { _topics_drain_cleanup; return 0; } ;;
    esac
    _topics_drain_pause
  done
}