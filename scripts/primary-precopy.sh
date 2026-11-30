#!/bin/sh
# Copies the attachment folder ahead of a primary switch, resumable and rate limited,
# into the receiver's pre-copy folder (<state dir>/primary-precopy/media). The receiver
# only reads these files until a switch commit adopts the ones whose hash matches.
# Run from the machine that holds the attachments, e.g. from a nightly scheduled job.
#
#   PRECOPY_DEST=user@host:/path/to/state/primary-precopy/media/   (required)
#   PRECOPY_SRC=<attachment folder>        default: $APP_DATA_DIR/media or ~/.topics/media
#   PRECOPY_FILES_FROM=<path>              a list of names relative to PRECOPY_SRC, one per line
#                                           (`bun run scripts/primary-working-set.ts`): only those
#                                           copy, with `rsync --files-from`. Unset = the whole folder,
#                                           as before.
#   PRECOPY_BWLIMIT_KBPS=1200              rsync --bwlimit
#   PRECOPY_WINDOW=23-07                   local hours the copy may run in (start-end); empty = any time
#   PRECOPY_GATE_CMD='...'                 optional: copy only when this command exits 0
#   RSYNC_RSH='ssh -i KEY -o IdentitiesOnly=yes'   rsync reads it: use it for a key that is not the default one
#   PRECOPY_DRY_RUN=1                      list what would be copied, copy nothing
# Prints one summary line: files, bytes, exit code. Exit 0 = nothing left to copy or finished.
set -u
: "${PRECOPY_DEST:?set PRECOPY_DEST to user@host:/dir/}"
SRC="${PRECOPY_SRC:-${APP_DATA_DIR:-$HOME/.topics}/media}"
BW="${PRECOPY_BWLIMIT_KBPS:-1200}"
if [ -n "${PRECOPY_GATE_CMD:-}" ] && ! sh -c "$PRECOPY_GATE_CMD"; then echo "precopy: gate closed, not copying"; exit 3; fi
secs=""
if [ -n "${PRECOPY_WINDOW:-}" ]; then
  start=${PRECOPY_WINDOW%-*}; end=${PRECOPY_WINDOW#*-}
  now=$(date +%H); now=${now#0}; start=${start#0}; end=${end#0}; now=${now:-0}; start=${start:-0}; end=${end:-0}
  if [ "$start" -gt "$end" ]; then inside=$([ "$now" -ge "$start" ] || [ "$now" -lt "$end" ] && echo 1 || echo 0); else inside=$([ "$now" -ge "$start" ] && [ "$now" -lt "$end" ] && echo 1 || echo 0); fi
  [ "$inside" = 1 ] || { echo "precopy: outside the window $PRECOPY_WINDOW"; exit 4; }
  # Seconds until the window closes: rsync is stopped there and the next run resumes.
  secs=$(( ( (end - now + 24) % 24 ) * 3600 - $(date +%M | sed "s/^0//;s/^$/0/") * 60 - $(date +%S | sed "s/^0//;s/^$/0/") ))
fi
args="-a --partial --inplace --bwlimit=$BW --stats"
[ "${PRECOPY_DRY_RUN:-}" = 1 ] && args="$args --dry-run"
[ -n "${PRECOPY_FILES_FROM:-}" ] && args="$args --files-from=$PRECOPY_FILES_FROM"
# --size-only is not used: a changed file with the same size must be copied again (rsync compares mtime too).
if [ -n "$secs" ]; then
  out=$(perl -e 'alarm shift; exec @ARGV' "$secs" rsync $args "$SRC/" "$PRECOPY_DEST" 2>&1); code=$?
else
  out=$(rsync $args "$SRC/" "$PRECOPY_DEST" 2>&1); code=$?
fi
files=$(printf '%s\n' "$out" | sed -n 's/^Number of regular files transferred: *//p')
bytes=$(printf '%s\n' "$out" | sed -n 's/^Total transferred file size: *//p')
echo "precopy: files=${files:-?} bytes=${bytes:-?} exit=$code"
[ "$code" = 0 ] || printf '%s\n' "$out" | tail -5
exit $code
