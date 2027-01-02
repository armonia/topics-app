#!/usr/bin/env bash
# TEMPORARY: bell-groups and needs-you-bell six times in a row, no retries.
set -uo pipefail
if [ "$VARIANT" = base ]; then git checkout -q "$(git merge-base origin/main HEAD)" -- tests/e2e/helpers/test-server.ts; fi
green=0
lines=()
for i in 1 2 3 4 5 6; do
  if E2E_PORT=13920 npx playwright test tests/e2e/bell-groups.spec.ts tests/e2e/needs-you-bell.spec.ts \
      --retries=0 --reporter=list --output="test-results/bells-$i" > "perf-out/bells-$i.txt" 2>&1; then
    green=$((green + 1)); verdict=green
  else
    verdict=red
    # Annotations are all we can read from outside: the failure goes into one.
    excerpt="$(grep -A30 -E '^ +1\) ' "perf-out/bells-$i.txt" | head -40)"
    excerpt="${excerpt//'%'/%25}"
    echo "::notice title=bells $VARIANT round $i red::${excerpt//$'\n'/%0A}"
  fi
  lines+=("round $i $verdict: $(grep -E '^ +[0-9]+ (passed|failed|flaky|skipped|did not run)' "perf-out/bells-$i.txt" | xargs)")
  pkill -f topics-server-rs || true
  sleep 3
done
out="green $green/6$(printf '%%0A%s' "${lines[@]}")"
echo "$out"
echo "::notice title=bells $VARIANT::$out"
[ "$green" = 6 ]
