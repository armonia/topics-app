#!/usr/bin/env bash
# Drop the runner's packages.microsoft.com apt source before `apt-get update`.
# It answered 403 on 27/11 and 14/12 and failed whole jobs (run 49200192995); every
# package these workflows install comes from Ubuntu's archive. Idempotent, hosted runners only.
set -euo pipefail
sudo grep -rlZ 'packages.microsoft.com' /etc/apt/sources.list.d/ 2>/dev/null | xargs -0 -r sudo rm -f
if grep -rqs 'packages.microsoft.com' /etc/apt/sources.list /etc/apt/sources.list.d/; then
  echo "::error::packages.microsoft.com is still an apt source"; exit 1
fi
echo "apt sources: packages.microsoft.com dropped"
