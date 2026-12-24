_topics_group_listens() {
  if command -v lsof >/dev/null 2>&1; then _topics_l=$(lsof -a -g "$$" -iTCP -sTCP:LISTEN -t 2>/dev/null); [ -n "$_topics_l" ]; return "$?"; fi
  command -v ss >/dev/null 2>&1 || return 1
  _topics_l=$(ss -ltnHp 2>/dev/null)
  for _topics_p in $(ps -o pid=,pgid= -g "$$" 2>/dev/null | while read -r _topics_a _topics_b; do [ "$_topics_b" = "$$" ] && printf '%s
' "$_topics_a"; done); do
    case "$_topics_l" in *"pid=$_topics_p,"*) return 0 ;; esac
  done
  return 1
}