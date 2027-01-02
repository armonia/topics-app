#!/usr/bin/env bash
# TEMPORARY: bell-groups and needs-you-bell six times in a row, no retries.
set -uo pipefail
green=0
lines=()
for i in 1 2 3 4 5 6; do
  if E2E_PORT=13920 npx playwright test tests/e2e/bell-groups.spec.ts tests/e2e/needs-you-bell.spec.ts \
      --retries=0 --reporter=list --output="test-results/bells-$i" > "perf-out/bells-$i.txt" 2>&1; then
    green=$((green + 1)); verdict=green
  else
    verdict=red
  fi
  lines+=("round $i $verdict: $(grep -E '^ +[0-9]+ (passed|failed|flaky|skipped|did not run)' "perf-out/bells-$i.txt" | xargs)")
  pkill -f topics-server-rs || true
  sleep 3
done
out="green $green/6$(printf '%%0A%s' "${lines[@]}")"
echo "$out"
echo "::notice title=bells::$out"
[ "$green" = 6 ]
