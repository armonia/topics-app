#!/usr/bin/env bash
# Drop the runner's packages.microsoft.com apt source before `apt-get update`.
# It answered 403 on 27/11 and 14/12 and failed whole jobs (run 49200192995); every
# package these workflows install comes from Ubuntu's archive. Idempotent: no such
# source is not an error. APT_DIR and SUDO exist for scripts/ci-apt-drop-microsoft.test.ts.
set -euo pipefail
apt_dir=${APT_DIR:-/etc/apt}
sudo=${SUDO-sudo}
if [ -d "$apt_dir/sources.list.d" ]; then
  # grep exits 1 when no file matches (fine) and 2 on a real error (still fatal). --null, not -Z: on
  # BSD grep (macOS) -Z means decompress, the names came out newline-separated and nothing was removed.
  { $sudo grep -rl --null 'packages.microsoft.com' "$apt_dir/sources.list.d/" || [ $? -eq 1 ]; } | xargs -0 -r $sudo rm -f
fi
if grep -rqs 'packages.microsoft.com' "$apt_dir/sources.list" "$apt_dir/sources.list.d/"; then
  echo "::error::packages.microsoft.com is still an apt source"; exit 1
fi
echo "apt sources: packages.microsoft.com dropped"
