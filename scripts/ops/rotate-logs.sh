#!/bin/bash
# Log rotation: inode-safe truncate of unbounded service stdout logs.
# Keeps the last KEEP lines of any log over THRESHOLD bytes. No sudo, no deps.
# The cat-from-tail preserves the inode so the live process keeps appending.
set -euo pipefail
# LOG_DIR and LOG_FILES (space-separated names) tell which logs; EVENT_DIR is optional. With none set it does nothing.
LOGDIR="${LOG_DIR:-}"
THRESHOLD=$((50 * 1024 * 1024)) # 50 MB
KEEP=50000                      # lines retained per file

for f in ${LOG_FILES:-}; do
  [ -n "$LOGDIR" ] || break
  p="$LOGDIR/$f"
  [ -f "$p" ] || continue
  sz=$(stat -f%z "$p" 2>/dev/null || echo 0)
  [ "$sz" -gt "$THRESHOLD" ] || continue
  t=$(mktemp "${TMPDIR:-/tmp}/jlogrot.XXXXXX")
  tail -n "$KEEP" "$p" >"$t" && cat "$t" >"$p"
  rm -f "$t"
done

# Event records: nothing deleted them and they grew without limit. They are ephemeral and already
# consumed: past EVENT_DAYS they serve nobody.
# `rm` and not `trash` here: this runs every night, and sending tens of thousands of files to the
# Trash would make it grow in place of the folder.
EVENTDIR="${EVENT_DIR:-}"
EVENT_DAYS=30
if [ -n "$EVENTDIR" ] && [ -d "$EVENTDIR" ]; then
  find "$EVENTDIR" -maxdepth 1 -type f -name '*.json' -mtime +"$EVENT_DAYS" -delete 2>/dev/null || true
fi
