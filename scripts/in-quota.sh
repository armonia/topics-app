#!/bin/bash
# Runs a command inside a cgroup scope with a fixed CPU and memory quota, so the
# browser and the test server (its children) share the same small machine.
# Usage: scripts/in-quota.sh <command> [args...]
# Env: QUOTA_CPU (default 100%), QUOTA_MEM (default 2G).
# Prefers a user scope (no root); falls back to sudo where the user manager is
# missing, as on a bare CI runner. Fails loud when neither can enforce the quota:
# a bench that silently ran unconstrained would be green for the wrong reason.
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: in-quota.sh <command> [args...]" >&2; exit 64; }
cpu=${QUOTA_CPU:-100%}
mem=${QUOTA_MEM:-2G}
if systemd-run --user --scope --quiet -p "CPUQuota=$cpu" -p "MemoryMax=$mem" true 2>/dev/null; then
  exec systemd-run --user --scope --quiet -p "CPUQuota=$cpu" -p "MemoryMax=$mem" -- "$@"
fi
exec sudo -E systemd-run --scope --quiet -p "CPUQuota=$cpu" -p "MemoryMax=$mem" \
  --uid="$(id -u)" --gid="$(id -g)" --working-directory="$PWD" -- env "PATH=$PATH" "$@"
