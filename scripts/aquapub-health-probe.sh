#!/usr/bin/env bash
# External probe for the AquaPub console (app.aquapub.net).
#
# On 10/12 the console had been down for weeks (containers removed, site dropped
# from nginx around 9/11) and nobody noticed until a user could not log in.
# This probe runs from outside the server, so it still fails when the server,
# nginx or Docker is gone.
#
# Usage: scripts/aquapub-health-probe.sh [url]
# Exit 0 when the health endpoint answers 2xx, 1 otherwise. A single blip is
# not an outage: it retries a few times before giving up.
set -uo pipefail

url="${1:-${AQUAPUB_HEALTH_URL:-https://app.aquapub.net/api/health}}"
attempts="${AQUAPUB_PROBE_ATTEMPTS:-3}"
pause="${AQUAPUB_PROBE_PAUSE:-20}"

for ((i = 1; i <= attempts; i++)); do
  if out=$(curl -sf --max-time 15 -w ' [http %{http_code}, %{time_total}s]' "$url" 2>&1); then
    echo "OK $url $out"
    exit 0
  fi
  echo "attempt $i/$attempts failed: $url -> ${out:-no response}" >&2
  ((i < attempts)) && sleep "$pause"
done

echo "DOWN $url after $attempts attempts" >&2
exit 1
