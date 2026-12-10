#!/bin/sh
# Exports the latest 500 rows of the macOS call history to a JSON file, read-only.
# Usage: export.sh <output.json> [limit]. Needs Full Disk Access for the process that runs it.
# The database path can be overridden with CALL_HISTORY_DB (used by tests).
set -eu
out="${1:?usage: export.sh <output.json> [limit]}"
limit="${2:-500}"
case "$limit" in ''|*[!0-9]*) echo "limit must be a number" >&2; exit 2;; esac
db="${CALL_HISTORY_DB:-$HOME/Library/Application Support/CallHistoryDB/CallHistory.storedata}"
tmp="$out.tmp"
sqlite3 -json "file:$(printf %s "$db" | sed 's/ /%20/g')?mode=ro" \
  "SELECT ZDATE, ZDURATION, ZADDRESS, ZORIGINATED, ZANSWERED FROM ZCALLRECORD ORDER BY ZDATE DESC LIMIT $limit;" > "$tmp"
mv "$tmp" "$out"
