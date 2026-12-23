#!/usr/bin/env bash
# scripts/playwright-install.sh - the Playwright browsers and, on a GitHub-hosted runner, their
# system libraries. One copy for every CI job that needs them (ci.yml e2e, the playwright-browsers
# composite action).
#
#   bash scripts/playwright-install.sh chromium webkit
#
# WHY. `npx playwright install --with-deps` always runs `apt-get update` and then lets apt resolve
# ~190 packages, even when every .deb is already in the cache: on 13/12/2026 that was 43 s of the
# 56 s an e2e shard spent before its first test (run 49075561548, e2e (1): update 19 s, dpkg 24 s),
# on every shard of every pull request and merge group. The cache keeps, next to the .deb, the apt
# package lists they were resolved against: apt then installs offline (`--no-download`), with the
# same answer it gave when the cache was made, and no `apt-get update`.
#
# ALL OR NOTHING. apt resolves before it touches anything: a cache that no longer fits the image
# (a version it lacks, a hole in the .deb set) stops apt before dpkg runs, and the full path
# (update + install, retried because the Ubuntu mirror answers 503 now and then) starts from a
# clean system. A first version installed the cached .deb with dpkg directly: a hole in the set
# left packages half-configured and apt then refused everything (run 49078625439, broken-set).
# The fast path counts only when every package of Playwright's own list is installed afterwards
# and dpkg reports nothing half-configured. The full path refreshes the cache (.deb and lists).
#
# ENV  APT_PLAYWRIGHT_CACHE  folder of the cached .deb (default ~/apt-playwright, restored by the job)
set -euo pipefail

browsers=("$@")
[ "${#browsers[@]}" -gt 0 ] || { echo "usage: playwright-install.sh <browser...>" >&2; exit 2; }

# Off GitHub's runners (ours, not root) the system libraries were installed with the machine.
if [ "${RUNNER_ENVIRONMENT:-}" != "github-hosted" ]; then
  exec npx playwright install "${browsers[@]}"
fi

cache="${APT_PLAYWRIGHT_CACHE:-$HOME/apt-playwright}"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
started=$SECONDS

# The packages Playwright still needs for these browsers, from its own dry run: it simulates the
# apt install, prints "Missing system dependencies (N):" with one "  pkg" per line and exits 1
# when something is missing (exit 0 and "All system dependencies are installed." otherwise).
# The exit code is data here, not a failure. Playwright 1.60 prints the older
# "apt-get install -y --no-install-recommends pkg1 pkg2" line instead: both forms are read.
dry_status=0
dry="$(npx playwright install-deps --dry-run "${browsers[@]}" 2>&1)" || dry_status=$?
wanted=()
while IFS= read -r pkg; do
  [ -n "$pkg" ] && wanted+=("$pkg")
done < <(printf '%s\n' "$dry" | sed -n \
  -e 's/^  \([a-z0-9][^ ]*\)$/\1/p' \
  -e 's/.*apt-get install -y --no-install-recommends \([^"]*\).*/\1/p' | tr ' ' '\n')
if [ "$dry_status" -ne 0 ] && [ "${#wanted[@]}" -eq 0 ]; then
  echo "::error::playwright install-deps --dry-run failed (exit $dry_status) without a package list, the system libraries cannot be checked: $dry"
  exit 1
fi

missing_packages() {
  local p
  for p in "${wanted[@]}"; do
    dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || echo "$p"
  done
}

fast=false
missing="$(missing_packages)"
if [ -z "$missing" ]; then
  fast=true
  echo "playwright-install: the image already has all the system packages"
elif compgen -G "$cache/*.deb" > /dev/null && [ -d "$cache/lists" ]; then
  sudo cp "$cache"/*.deb /var/cache/apt/archives/
  sudo cp -a "$cache/lists/." /var/lib/apt/lists/
  if sudo -E apt-get install -y -qq --no-install-recommends --no-download \
       -o Dpkg::Options::=--force-unsafe-io "${wanted[@]}" > "${RUNNER_TEMP:-/tmp}/apt-fast.log" 2>&1 \
     && [ -z "$(missing_packages)" ] && [ -z "$(dpkg --audit 2>/dev/null)" ]; then
    fast=true
    echo "playwright-install: installed offline from the cached .deb and lists, no apt-get update"
  else
    echo "::notice::playwright-install: the cache does not fit this image, full apt path"
    tail -20 "${RUNNER_TEMP:-/tmp}/apt-fast.log" 2>/dev/null || true
  fi
fi

if [ "$fast" != true ]; then
  if compgen -G "$cache/*.deb" > /dev/null; then
    sudo cp "$cache"/*.deb /var/cache/apt/archives/
  fi
  # The image ships a packages.microsoft.com source that Playwright's deps never come
  # from; on 27/11 it answered 403 and its `apt-get update` failed the whole install
  # (exit 100) three attempts in a row. Ubuntu's archive is all we need.
  sudo grep -rlZ 'packages.microsoft.com' /etc/apt/sources.list.d/ 2>/dev/null | xargs -0 -r sudo rm -f
  # A fast path that stopped halfway leaves packages unconfigured, and apt refuses
  # any install until they are fixed.
  if [ -n "$(dpkg --audit 2>/dev/null)" ]; then
    sudo apt-get update -qq && sudo -E apt-get -f install -y -qq
  fi
  for attempt in 1 2 3; do
    # Not under sudo: Playwright calls sudo itself, and sudo's PATH has no npx.
    npx playwright install-deps "${browsers[@]}" && break
    [ "$attempt" = 3 ] && exit 1
    echo "playwright install-deps failed (attempt $attempt)"; sleep $((attempt * 30))
  done
  # What apt installed goes back to the cache; autoclean drops superseded versions,
  # so a cache taken from an older image does not grow at every update.
  sudo apt-get autoclean -qq
  rm -rf "$cache" && mkdir -p "$cache"
  if compgen -G "/var/cache/apt/archives/*.deb" > /dev/null; then
    cp /var/cache/apt/archives/*.deb "$cache/"
  fi
  # The lists the .deb were resolved against, so the next run can install offline.
  mkdir -p "$cache/lists"
  sudo find /var/lib/apt/lists -maxdepth 1 -type f ! -name lock -exec cp -t "$cache/lists/" {} +
  sudo chown -R "$(id -u):$(id -g)" "$cache"
fi
echo "playwright-install: system libraries in $((SECONDS - started)) s (fast path: $fast)"

npx playwright install "${browsers[@]}"
