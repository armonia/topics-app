#!/bin/bash
# Reinstalls the dependencies of a release whose node_modules got emptied or lost.
#
# Usage: release-ensure-deps.sh <release-dir> <bun>
#
# A release is immutable, but its node_modules lives on disk like any other folder:
# a disk cleaner or a stray rm can empty it, and then every boot dies with "Cannot find
# module" and the supervisor loops. The lockfile is in the release, so a frozen install
# rebuilds the same tree (Bun's global cache makes it a few seconds). Exit 0 = deps fine
# or restored, 1 = install failed (the caller boots anyway and the boot check reports it).
set -uo pipefail
dir="${1:?release dir}"; bun="${2:?bun}"
missing() {
  # Every dependency declared in package.json must exist in node_modules.
  "$bun" -e '
    const fs = require("fs"), path = require("path");
    const pkg = JSON.parse(fs.readFileSync(path.join(process.argv[1], "package.json"), "utf8"));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    process.exit(names.some((n) => !fs.existsSync(path.join(process.argv[1], "node_modules", n, "package.json"))) ? 0 : 1);
  ' "$1" 2>/dev/null
}
rc=0
for d in "$dir" "$dir/client"; do
  [ -f "$d/package.json" ] || continue
  if missing "$d"; then
    echo "[release-deps] node_modules incomplete in $d: bun install --frozen-lockfile"
    ( cd "$d" && "$bun" install --frozen-lockfile ) || rc=1
  fi
done
exit $rc
