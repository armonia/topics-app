#!/usr/bin/env bash
# Pilot: the same Terminal-Bench tasks on Topics native and on Claude Code,
# same model, same effort, on the Claude plan quota (no API keys).
# Runs where Docker and Harbor are (a node, never the laptop). One task at a
# time, both arms of a task in parallel, quota checked before every task.
#
# Required env:
#   QUOTA_COMMAND   prints {"fiveHour":<pct>,"weekly":<pct>}; non-zero or a
#                   value above QUOTA_MAX stops the run before the next task
#   ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN   model endpoint for Claude Code,
#                   as seen from inside the task containers
#   TOPICS_BENCH_BUNDLE, TOPICS_BENCH_BUN, TOPICS_BENCH_CREDENTIALS,
#   TOPICS_BENCH_BASE_URL   for the Topics arm (see topics_agent.py)
# Optional: BENCH_DATASET (terminal-bench@2.0), BENCH_TASKS (20), BENCH_EFFORT
# (medium), BENCH_JOBS (jobs dir, reused so an interrupted run resumes),
# BENCH_OUT, QUOTA_MAX (80), BENCH_MAX_OUTPUT (empty: each arm keeps its default cap),
# BENCH_TASK_DIR (downloaded dataset, for the list), BENCH_TASK_LIST (space separated
# task names, instead of the first BENCH_TASKS), TOPICS_BENCH_MODEL (claude-sonnet-5-5),
# BENCH_ARMS (topics claude-code; also jcode, see jcode_agent.py, and codex, which
# takes CODEX_AUTH_JSON_PATH and an OpenAI model name in TOPICS_BENCH_MODEL).
set -euo pipefail
: "${QUOTA_COMMAND:?command printing plan usage as JSON}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DATASET="${BENCH_DATASET:-terminal-bench@2.0}"
MODEL="${TOPICS_BENCH_MODEL:-claude-sonnet-5-5}"
EFFORT="${BENCH_EFFORT:-medium}"
N="${BENCH_TASKS:-20}"
QUOTA_MAX="${QUOTA_MAX:-80}"
# Optional output cap per API call, applied to both arms. Empty (default): no
# cap is injected and each agent keeps its own default.
MAX_OUT="${BENCH_MAX_OUTPUT:-}"
export TOPICS_BENCH_MAX_TOKENS="$MAX_OUT"
CC_CAP=()
[ -z "$MAX_OUT" ] || CC_CAP=(--ae "CLAUDE_CODE_MAX_OUTPUT_TOKENS=$MAX_OUT")
JOBS="${BENCH_JOBS:-$PWD/jobs/terminal-bench-pilot}"
OUT="${BENCH_OUT:-bench/results/terminal-bench-pilot-$(date +%Y%m%d).json}"
TASK_DIR="${BENCH_TASK_DIR:-$JOBS/dataset}"
mkdir -p "$JOBS"

# Same first N task names for both arms: sorted, so the list is stable.
if [ ! -d "$TASK_DIR/${DATASET%@*}" ]; then
  harbor datasets download "$DATASET" -o "$TASK_DIR" >/dev/null
fi
TASKS="$(ls "$TASK_DIR/${DATASET%@*}" | sort | head -n "$N")"
[ -z "${BENCH_TASK_LIST:-}" ] || TASKS="$(printf '%s\n' $BENCH_TASK_LIST)"
echo "$TASKS" > "$JOBS/tasks.txt"

quota_ok() {
  local q
  q="$($QUOTA_COMMAND)" || { echo "quota unreadable" >&2; return 1; }
  echo "$(date -u +%FT%TZ) $q" >> "$JOBS/quota.log"
  echo "$q" | python3 -c \
    "import json,sys;d=json.load(sys.stdin);sys.exit(0 if max(d['fiveHour'],d['weekly'])<=$QUOTA_MAX else 1)"
}

arm() { # arm <name> <task> <agent args...>
  local name="$1" task="$2"; shift 2
  [ -n "$(ls -d "$JOBS/$name/$task"/*/"$task"__*/result.json 2>/dev/null)" ] && return 0
  local vendor=anthropic
  [ "$name" != codex ] || vendor=openai
  harbor run -d "$DATASET" -i "$task" -n 1 -y -q -o "$JOBS/$name/$task" \
    -m "$vendor/$MODEL" --effort "$EFFORT" "$@" > "$JOBS/$name-$task.log" 2>&1 || true
}

export PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}"
run_arm() { # run_arm <name> <task>
  case "$1" in
    topics) arm topics "$2" -a topics_agent:TopicsNativeAgent ;;
    claude-code) arm claude-code "$2" -a claude-code ${CC_CAP[@]+"${CC_CAP[@]}"} ;;
    jcode) arm jcode "$2" -a jcode_agent:JcodeAgent ;;
    codex) arm codex "$2" -a codex ;;
    *) echo "unknown arm $1" >&2; return 1 ;;
  esac
}

for t in $TASKS; do
  quota_ok || { echo "quota above ${QUOTA_MAX}% or unreadable: stop before $t" >&2; break; }
  echo "$(date -u +%FT%TZ) start $t"
  for a in ${BENCH_ARMS:-topics claude-code}; do run_arm "$a" "$t" & done
  wait
  echo "$(date -u +%FT%TZ) end $t"
done

python3 "$HERE/aggregate.py" "$JOBS" "$OUT" "$MODEL" "$EFFORT" "$DATASET"
echo "written $OUT"
