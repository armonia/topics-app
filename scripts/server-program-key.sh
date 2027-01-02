#!/bin/bash
# The key of the Rust server a commit needs: one hash over the git trees its program is built
# out of (native/, server-rs/ and the migrations: runtime/db/migrations, or server/db/migrations on a
# commit from before they moved). Two commits with the same key run the same
# program. CI stamps it into the build (.github/workflows/server-rs.yml), and release.sh and
# start-prod.sh compare it (scripts/server-program.ts).
#
# Usage: server-program-key.sh <checkout> [rev]     (default rev: HEAD)
# Exit: 0 key printed · 1 the commit or one of the three trees is not there
set -uo pipefail
dir="${1:?usage: server-program-key.sh <checkout> [rev]}"
rev="${2:-HEAD}"
trees=$(git -C "$dir" rev-parse --verify -q "$rev:native" 2>/dev/null \
  && git -C "$dir" rev-parse --verify -q "$rev:server-rs" 2>/dev/null \
  && { git -C "$dir" rev-parse --verify -q "$rev:runtime/db/migrations" \
    || git -C "$dir" rev-parse --verify -q "$rev:server/db/migrations"; } 2>/dev/null) || exit 1
printf '%s\n' "$trees" | git hash-object --stdin
