#!/bin/bash
# Runs a command inside a cgroup scope with a fixed CPU and memory quota, so the
# browser and the test server (its children) share the same small machine.
# Usage: scripts/in-quota.sh <command> [args...]
# Env: QUOTA_CPU (default 100%), QUOTA_MEM (default 2G).
# Prefers a user scope (no root), then passwordless sudo, then a one-core pin.
# Fails loud when nothing can constrain it:
# a bench that silently ran unconstrained would be green for the wrong reason.
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: in-quota.sh <command> [args...]" >&2; exit 64; }
cpu=${QUOTA_CPU:-100%}
mem=${QUOTA_MEM:-2G}
if systemd-run --user --scope --quiet -p "CPUQuota=$cpu" -p "MemoryMax=$mem" true 2>/dev/null; then
  echo "in-quota: branch=systemd-user (CPU $cpu, memory $mem enforced)" >&2
  exec systemd-run --user --scope --quiet -p "CPUQuota=$cpu" -p "MemoryMax=$mem" -- "$@"
fi
if sudo -n true 2>/dev/null; then
  echo "in-quota: branch=sudo-systemd (CPU $cpu, memory $mem enforced)" >&2
  exec sudo -E systemd-run --scope --quiet -p "CPUQuota=$cpu" -p "MemoryMax=$mem" \
    --uid="$(id -u)" --gid="$(id -g)" --working-directory="$PWD" -- env "PATH=$PATH" "$@"
fi
# Last resort on a runner with neither a user manager nor passwordless sudo:
# pin the whole tree to one core (browser and server share it, the same 1 CPU
# squeeze). The memory ceiling is not enforced in this mode; say so loudly.
if command -v taskset >/dev/null 2>&1; then
  first=$(taskset -pc $$ | sed 's/.*: //' | cut -d, -f1 | cut -d- -f1)
  echo "::warning title=in-quota::memory NOT limited, taskset fallback (CPU pin only)" >&2
  echo "in-quota: branch=taskset, pinned to CPU $first. MEMORY IS NOT LIMITED (ceiling $mem not enforced): only the CPU squeeze is real" >&2
  exec taskset -c "$first" "$@"
fi
echo "in-quota: cannot enforce any quota here" >&2
exit 69
