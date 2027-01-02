#!/bin/bash
# Copy a release's client bundle into the checkout's public/, the folder the desktop shell
# serves the window from.
#
# Usage: release-mirror-public.sh <release public dir> <checkout public dir>
#
# Why (11/12): in release mode the server serves <release>/public, but the Tauri shell still
# disk-serves the checkout's public/ (its topics-dev.json marker, read once at launch), and
# nobody refreshed that folder any more. The window then booted an old bundle while the
# server announced the release's one: the "newer build ready" banner on every reload, and
# the reload loaded the same old files again.
#
# Order matters for the windows that are open while it runs: the new chunks first, without
# touching the ones already there (an open window may still load them), then the other
# top-level files, and index.html last through a rename, so the shell never serves an
# index.html that points at a chunk not copied yet.
# Exit: 0 copied · 1 the copy failed · 2 usage or no bundle in the release.
set -uo pipefail
src="${1:-}"; dest="${2:-}"
[ -n "$src" ] && [ -n "$dest" ] || { echo "usage: release-mirror-public.sh <src> <dest>" >&2; exit 2; }
[ -f "$src/index.html" ] || { echo "no index.html in $src" >&2; exit 2; }

mkdir -p "$dest" || exit 1
# -n keeps what is there: chunk names are content hashes, the same name is the same bytes.
cp -Rn "$src/." "$dest/" 2>/dev/null
for f in "$src"/*; do
  [ -f "$f" ] && [ "$(basename "$f")" != index.html ] && { cp -f "$f" "$dest/" || exit 1; }
done
# The glob above skips dotfiles: the generations ledger must follow the release.
[ -f "$src/.bundle-generations.json" ] && { cp -f "$src/.bundle-generations.json" "$dest/" || exit 1; }
cp -f "$src/index.html" "$dest/index.html.tmp" && mv -f "$dest/index.html.tmp" "$dest/index.html" || exit 1
# Sweep: the release is the authority (publishBundle keeps its last generations), so what it
# lacks and is older than 30 min goes. Two sorted lists + comm, no process per file. Never
# fatal, and skipped when the release has no assets (nothing to compare against).
sweep_stale_assets() {
  [ -d "$src/assets" ] && [ -d "$dest/assets" ] || return 0
  local keep stale
  keep=$(mktemp) && stale=$(mktemp) || return 0
  ( cd "$src/assets" && find . -type f | LC_ALL=C sort > "$keep" ) \
    && [ -s "$keep" ] \
    && ( cd "$dest/assets" && find . -type f -mmin +30 | LC_ALL=C sort | LC_ALL=C comm -23 - "$keep" > "$stale" ) \
    && ( cd "$dest/assets" && tr '\n' '\0' < "$stale" | xargs -0 rm )
  rm "$keep" "$stale"
  return 0
}
sweep_stale_assets 2>/dev/null || true
# A release folder is read-only: its copies must be writable for the next build or mirror.
chmod -R u+w "$dest" 2>/dev/null
exit 0
