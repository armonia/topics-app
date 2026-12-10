#!/bin/bash
# The tree production runs from when the live checkout fails live-checkout-check.sh.
#
# Usage: live-checkout-fallback.sh APP_DIR   -> prints the folder to run server.ts from
#
# Topics is never left off (a server down at night is worse than one on the
# last good code): start-prod.sh runs the LAST SHA THAT PASSED THE CHECK
# (~/.topics/last-good-sha, written by live-checkout-check.sh; origin/main when
# missing) from a detached worktree, with the live state (TOPICS_DATA_DIR and
# TOPICS_PUBLIC_DIR point back at APP_DIR, set by the caller). What git does not
# track (node_modules, certs, .env...) is linked in from APP_DIR.
# Exit 1 when no such tree can be made: the caller then runs APP_DIR as is.
set -uo pipefail
APP_DIR="${1:?usage: live-checkout-fallback.sh APP_DIR}"
TREE="${TOPICS_FALLBACK_TREE:-$HOME/.topics/worktrees/_scratch/prod-fallback}"
g() { git -C "$APP_DIR" "$@"; }

sha=$(cat "$HOME/.topics/last-good-sha" 2>/dev/null)
g cat-file -e "${sha:-x}^{commit}" 2>/dev/null || sha=$(g rev-parse -q --verify origin/main) || exit 1

if [ -e "$TREE/.git" ]; then
  # The links of the previous round go first: a SHA that tracks one of those
  # paths would make the checkout refuse to overwrite it.
  find "$TREE" -maxdepth 1 -type l -delete
  rm -f "$TREE/client/node_modules" 2>/dev/null
  git -C "$TREE" checkout -q --detach "$sha" 2>/dev/null || exit 1
else
  mkdir -p "$(dirname "$TREE")"
  g worktree add -q --detach "$TREE" "$sha" >/dev/null 2>&1 || exit 1
fi
for rel in $(cd "$APP_DIR" && ls -A); do
  [ "$rel" = .git ] && continue
  [ -e "$TREE/$rel" ] || [ -L "$TREE/$rel" ] || ln -s "$APP_DIR/$rel" "$TREE/$rel"
done
[ -e "$TREE/client/node_modules" ] || ln -s "$APP_DIR/client/node_modules" "$TREE/client/node_modules" 2>/dev/null
echo "$TREE"
