#!/bin/bash
# Which code the server runs: the release `current` points at (scripts/release.sh), or nothing.
#
# Usage: release-run-dir.sh   -> prints the release folder and exits 0 in release mode,
#                                exits 1 (printing nothing) when production still runs the checkout
#
# Release mode is on when $TOPICS_RELEASES_DIR/current (default ~/.topics/releases/current)
# points at a folder that release.sh marked ready. The switch is creating that link, the way
# back is removing it: start-prod.sh asks at every server launch, so both take effect with
# the next restart and nothing else. TOPICS_RELEASES=0 forces the checkout.
set -uo pipefail
[ "${TOPICS_RELEASES:-1}" = 0 ] && exit 1
link="${TOPICS_RELEASES_DIR:-$HOME/.topics/releases}/current"
[ -L "$link" ] || exit 1
dir=$(cd "$link" 2>/dev/null && pwd -P) || exit 1
[ -f "$dir/.release-ok" ] || exit 1
echo "$dir"
