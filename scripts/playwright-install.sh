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
# on every shard of every pull request and merge group. With the .deb cached nothing needs apt:
# dpkg installs the cached packages the image lacks, and the result is checked package by package
# against the list Playwright itself asks for.
#
# FAIL CLOSED. The fast path counts only when afterwards every package of that list is installed
# and dpkg reports nothing half-configured. Anything else (cache from an older image, a dependency
# the image has at another version, a dpkg error) falls back to the full apt path, retried because
# the Ubuntu mirror answers 503 now and then, and the cache is refreshed from what apt fetched.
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

# The exact package list Playwright installs for these browsers, from its own dry run:
#   sh -c "apt-get update&& apt-get install -y --no-install-recommends pkg1 pkg2 ..."
dry="$(npx playwright install-deps --dry-run "${browsers[@]}")"
read -r -a wanted <<< "$(printf '%s\n' "$dry" | sed -n 's/.*apt-get install -y --no-install-recommends \([^"]*\).*/\1/p' | head -1)"
if [ "${#wanted[@]}" -eq 0 ]; then
  echo "::error::playwright install-deps --dry-run printed no package list, the system libraries cannot be checked: $dry"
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
  echo "playwright-install: the image already has all ${#wanted[@]} system packages"
elif compgen -G "$cache/*.deb" > /dev/null; then
  # Only the .deb of packages the image does not have: installing the others would
  # downgrade (or reinstall) what the image ships.
  debs=()
  for deb in "$cache"/*.deb; do
    name="$(dpkg-deb -f "$deb" Package)"
    dpkg-query -W -f='${Status}' "$name" 2>/dev/null | grep -q 'install ok installed' || debs+=("$deb")
  done
  if [ "${#debs[@]}" -gt 0 ] && sudo -E dpkg -i --force-unsafe-io "${debs[@]}" > "${RUNNER_TEMP:-/tmp}/dpkg-fast.log" 2>&1; then
    if [ -z "$(missing_packages)" ] && [ -z "$(dpkg --audit 2>/dev/null)" ]; then
      fast=true
      echo "playwright-install: ${#debs[@]} cached .deb installed with dpkg, no apt-get update"
    fi
  fi
  if [ "$fast" != true ]; then
    echo "::notice::playwright-install: the cached .deb did not complete the system libraries, full apt path"
    tail -20 "${RUNNER_TEMP:-/tmp}/dpkg-fast.log" 2>/dev/null || true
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
fi
echo "playwright-install: system libraries in $((SECONDS - started)) s (fast path: $fast)"

npx playwright install "${browsers[@]}"
