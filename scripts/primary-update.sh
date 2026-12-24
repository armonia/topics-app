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
previous="$(git rev-parse HEAD)"
git merge --quiet --ff-only "$sha"
# A restart must never find new code with the wrong dependencies: back to what was there.
# --keep, not --hard: local changes of the checkout survive.
if ! bun install --frozen-lockfile; then
  git reset --quiet --keep "$previous"
  bun install --frozen-lockfile || echo "dependencies of $previous not restored: run bun install by hand" >&2
  echo "bun install failed: the checkout is back to $previous, nothing restarted" >&2
  exit 1
fi
state="${TOPICS_HOME:-$HOME/.topics}/daemon-state.json"
token="$(sed -n 's/.*"token"[: ]*"\([0-9a-f]*\)".*/\1/p' "$state")"
url="${TOPICS_URL:-http://127.0.0.1:3333}"
# The token goes through stdin (printf is a builtin): a command line is readable by every user of the machine.
printf 'Authorization: Bearer %s\n' "$token" |
  curl --fail --silent --show-error -X POST -H @- "$url/__daemon/restart-when-idle"
echo
