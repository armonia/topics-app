#!/usr/bin/env bash
# Pilot: the same 20 Terminal-Bench tasks on Topics native and on Claude Code,
# same model, same effort, on the Claude plan quota (no API keys).
# Docker runs on a node or a PC: set HARBOR_ENV to a remote Harbor environment
# (e.g. daytona/modal) or run this script there. Never on the laptop.
#
# QUOTA_COMMAND must print {"fiveHour":<pct>,"weekly":<pct>}; the run stops
# between tasks when either passes QUOTA_MAX (default 80).
set -euo pipefail
: "${TOPICS_BENCH_BUNDLE:?tarball of the built server}"
: "${QUOTA_COMMAND:?command printing plan usage as JSON}"
MODEL="${TOPICS_BENCH_MODEL:-claude-sonnet-4-6}"
EFFORT="${BENCH_EFFORT:-medium}"
N="${BENCH_TASKS:-20}"
QUOTA_MAX="${QUOTA_MAX:-80}"
OUT="${BENCH_OUT:-bench/results/terminal-bench-pilot-$(date +%Y%m%d).json}"
JOBS="$(mktemp -d)"
HARBOR_ENV="${HARBOR_ENV:-docker}"

# Same first N task ids for both arms: the list is sorted, so it is stable.
TASKS="$(harbor datasets list terminal-bench@4.1.0 --ids | sort | head -n "$N" | tr '\n' ' ')"

quota_ok() {
  echo "$($QUOTA_COMMAND)" | python3 -c \
    "import json,sys;d=json.load(sys.stdin);sys.exit(0 if max(d['fiveHour'],d['weekly'])<=$QUOTA_MAX else 1)"
}

for t in $TASKS; do
  quota_ok || { echo "quota > ${QUOTA_MAX}%: stop before $t" >&2; break; }
  harbor run -d terminal-bench@4.1.0 --task-id "$t" --env "$HARBOR_ENV" -m "anthropic/$MODEL" \
    --agent-import-path bench.terminal-bench.topics_agent:TopicsNativeAgent \
    --agent-kwarg effort="$EFFORT" -o "$JOBS/topics"
  harbor run -d terminal-bench@4.1.0 --task-id "$t" --env "$HARBOR_ENV" -m "anthropic/$MODEL" \
    -a claude-code --agent-kwarg effort="$EFFORT" -o "$JOBS/claude-code"
done

python3 bench/terminal-bench/aggregate.py "$JOBS" "$OUT" "$MODEL" "$EFFORT"
echo "written $OUT"
