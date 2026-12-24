#!/bin/bash
# Puts a chosen commit of origin/main into production on the primary (MACHINE-18): fast-forward only,
# then the restart that waits for the turns. Never a SIGKILL. Run as the server's user.
#
#   scripts/primary-update.sh <commit>
set -euo pipefail
[ $# = 1 ] || { echo "usage: $0 <commit>" >&2; exit 2; }
cd "$(dirname "$0")/.."
git fetch --quiet origin main
sha="$(git rev-parse --verify --quiet "$1^{commit}")" || { echo "unknown commit: $1" >&2; exit 1; }
git merge-base --is-ancestor "$sha" origin/main || { echo "$1 is not on origin/main" >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "the checkout is not on main" >&2; exit 1; }
git merge-base --is-ancestor HEAD "$sha" || { echo "$1 is behind what runs: only forward" >&2; exit 1; }
git merge --quiet --ff-only "$sha"
bun install --frozen-lockfile
state="${TOPICS_HOME:-$HOME/.topics}/daemon-state.json"
token="$(sed -n 's/.*"token"[: ]*"\([0-9a-f]*\)".*/\1/p' "$state")"
url="${TOPICS_URL:-http://127.0.0.1:3333}"
curl --fail --silent --show-error -X POST -H "Authorization: Bearer $token" "$url/__daemon/restart-when-idle"
echo
