#!/usr/bin/env bash
# TEMPORARY: one measured round, two Playwright processes side by side like the e2e job.
#   run.sh <label>        the variant is whatever the caller put in the environment
set -uo pipefail
label="$1"
out="perf-out/$label"
mkdir -p "$out"
python3 .github/perf-bench/mem.py "$out/samples.jsonl" &
sampler=$!
sleep 6
export E2E_PROCS_PER_RUNNER=2
pids=()
first="${FIRST_PIECE:-1}"
for k in 1 2; do
  readarray -t SELECTORS < "plan/shard-$((first + k - 1)).txt"
  PWTEST_CACHE_DIR="${RUNNER_TEMP:-/tmp}/pw-cache-$k" E2E_PORT=$((13910 + k - 1)) \
  PLAYWRIGHT_JSON_OUTPUT_FILE="$PWD/$out/report-$k.json" \
  PLAYWRIGHT_HTML_OUTPUT_DIR="$PWD/$out/html-$k" PLAYWRIGHT_HTML_OPEN=never \
    npx playwright test "${SELECTORS[@]}" --reporter="${BENCH_REPORTERS:-list,json,html}" --output="test-results/bench-$k" ${BENCH_ARGS:-} \
    > "$out/log-$k.txt" 2>&1 &
  pids+=("$!")
done
rc=0
for p in "${pids[@]}"; do wait "$p" || rc=1; done
kill "$sampler" 2>/dev/null || true
node .github/perf-bench/summary.js "$label" "$out"
exit $rc
