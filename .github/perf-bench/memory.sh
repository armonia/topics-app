#!/usr/bin/env bash
# TEMPORARY: two Playwright processes side by side, like the e2e job, while memory is sampled.
set -uo pipefail
mkdir -p bench/mem
free -m
sudo python3 .github/perf-bench/mem.py bench/mem/samples.jsonl &
sleep 10
export E2E_PROCS_PER_RUNNER=2
pids=()
for k in 1 2; do
  readarray -t SELECTORS < "plan/shard-$k.txt"
  PWTEST_CACHE_DIR="$RUNNER_TEMP/pw-cache-$k" E2E_PORT=$((13910 + k - 1)) \
    npx playwright test "${SELECTORS[@]}" --reporter=list --output="test-results/bench-mem-$k" \
    > >(sed -u "s/^/[p$k] /") 2>&1 &
  pids+=("$!")
done
rc=0
for p in "${pids[@]}"; do wait "$p" || rc=1; done
sudo pkill -f perf-bench/mem.py || true
node .github/perf-bench/mem-summary.js bench/mem/samples.jsonl
exit $rc
