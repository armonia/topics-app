#!/usr/bin/env bash
# One round: the same Terminal-Bench tasks on every arm, same model, same effort,
# on the Claude plan quota (no API keys). Runs where Docker and Harbor are (a
# node, never the laptop). The same command again resumes a round that stopped.
#
# Required env:
#   BENCH_ROUND      name of the round: its folder is $BENCH_JOBS/<name>
#   QUOTA_COMMAND    prints {"fiveHour":<pct>,"weekly":<pct>}; read before every
#                    group of trials, and what cannot be read stops the round
#   ROUND_QUOTA_MAX  points of the week this round may use, counted from its first reading
#   ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN   model endpoint for Claude Code, as
#                    seen from inside the task containers
#   TOPICS_BENCH_BUNDLE, TOPICS_BENCH_CREDENTIALS, TOPICS_BENCH_BASE_URL
#                    for the Topics arms (see topics_agent.py)
# Optional: BENCH_ARMS ("topics-chat topics-card topics-channel claude-code"; also
#   jcode, see jcode_agent.py, and codex, which takes CODEX_AUTH_JSON_PATH and an
#   OpenAI model name in TOPICS_BENCH_MODEL),
#   BENCH_SAMPLES (1), BENCH_TASK_LIST (space separated names) or BENCH_TASKS (20:
#   the first names of the dataset), BENCH_ARMS_AT_ONCE (2), QUOTA_MAX (80),
#   BENCH_STOP_FILE (<round>/STOP: touch it to stop before the next group),
#   BENCH_DATASET (terminal-bench@2.0, or a folder of tasks), BENCH_TASK_DIR,
#   BENCH_JOBS ($PWD/jobs), BENCH_OUT, BENCH_EFFORT (medium), BENCH_MAX_OUTPUT
#   (output cap per call on the Topics and Claude Code arms; empty: each its own), TOPICS_BENCH_MODEL.
#
# Exit: 0 every trial done · 1 some trial never came to a check · 3 stopped by the brake
set -euo pipefail
: "${BENCH_ROUND:?name of the round}" "${QUOTA_COMMAND:?command printing plan usage as JSON}"
: "${ROUND_QUOTA_MAX:?points of the weekly quota this round may use}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DATASET="${BENCH_DATASET:-terminal-bench@2.0}"
MODEL="${TOPICS_BENCH_MODEL:-claude-sonnet-5-5}"
EFFORT="${BENCH_EFFORT:-medium}"
QUOTA_MAX="${QUOTA_MAX:-80}"
SAMPLES="${BENCH_SAMPLES:-1}"
AT_ONCE="${BENCH_ARMS_AT_ONCE:-2}"
JOBS="${BENCH_JOBS:-$PWD/jobs}/$BENCH_ROUND"
OUT="${BENCH_OUT:-$JOBS/result.json}"
STOP="${BENCH_STOP_FILE:-$JOBS/STOP}"
MAX_OUT="${BENCH_MAX_OUTPUT:-}"
export TOPICS_BENCH_MAX_TOKENS="$MAX_OUT" PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}"
read -ra ARMS <<< "${BENCH_ARMS:-topics-chat topics-card topics-channel claude-code}"
for arm in "${ARMS[@]}"; do
  case "$arm" in
    topics-chat | topics-card | topics-channel | claude-code | jcode | codex) ;;
    *) echo "unknown arm: $arm" >&2; exit 2 ;;
  esac
done
mkdir -p "$JOBS"

if [ -d "$DATASET" ]; then
  SOURCE=(-p "$DATASET") TASK_ROOT="$DATASET"
else
  SOURCE=(-d "$DATASET") TASK_ROOT="${BENCH_TASK_DIR:-${BENCH_JOBS:-$PWD/jobs}/dataset}/${DATASET%@*}"
  if [ -z "${BENCH_TASK_LIST:-}" ] && [ ! -d "$TASK_ROOT" ]; then
    harbor datasets download "$DATASET" -o "$(dirname "$TASK_ROOT")" > /dev/null
  fi
fi
# Sorted, so the list is stable.
if [ -n "${BENCH_TASK_LIST:-}" ]; then read -ra TASKS <<< "$BENCH_TASK_LIST"
else mapfile -t TASKS < <(cd "$TASK_ROOT" && printf '%s\n' */ | tr -d / | LC_ALL=C sort | sed -n "1,${BENCH_TASKS:-20}p"); fi
printf '%s\n' "${TASKS[@]}" > "$JOBS/tasks.txt"

brake() { # true when the next group may start
  local q why
  q="$($QUOTA_COMMAND)" || q=""
  echo "$(date -u +%FT%TZ) ${q:-unreadable}" >> "$JOBS/quota.log"
  why="$(python3 "$HERE/round_rules.py" brake "$JOBS" "$QUOTA_MAX" "$ROUND_QUOTA_MAX" "$STOP" <<< "$q")" && return 0
  echo "stop: ${why:-the brake itself failed}" >&2
  return 1
}

trial() { # trial <sample> <task> <arm>
  local agent=(-a claude-code) vendor=anthropic
  case "$3" in
    topics-*) agent=(-a topics_agent:TopicsAgent --ak "arm=${3#topics-}") ;;
    jcode) agent=(-a jcode_agent:JcodeAgent) ;;
    codex) agent=(-a codex) vendor=openai ;;
    *) [ -z "$MAX_OUT" ] || agent+=(--ae "CLAUDE_CODE_MAX_OUTPUT_TOKENS=$MAX_OUT") ;;
  esac
  harbor run "${SOURCE[@]}" -i "$2" -n 1 -y -q -o "$JOBS/s$1/$3/$2" \
    -m "$vendor/$MODEL" --effort "$EFFORT" "${agent[@]}" >> "$JOBS/s$1-$3-$2.log" 2>&1 || true
}

stopped=0
for ((s = 1; s <= SAMPLES && !stopped; s++)); do
  mkdir -p "$JOBS/s$s"
  for t in "${TASKS[@]}"; do
    read -ra left <<< "$(python3 "$HERE/round_rules.py" pending "$JOBS" "$s" "$t" "${ARMS[@]}")"
    for ((i = 0; i < ${#left[@]}; i += AT_ONCE)); do
      brake || { stopped=1; break 2; }
      group=("${left[@]:i:AT_ONCE}")
      echo "$(date -u +%FT%TZ) start s$s $t: ${group[*]}"
      for arm in "${group[@]}"; do trial "$s" "$t" "$arm" & done
      wait
      echo "$(date -u +%FT%TZ) end s$s $t: ${group[*]}"
    done
  done
done

python3 "$HERE/aggregate.py" "$JOBS" "$OUT" --model "$MODEL" --effort "$EFFORT" --dataset "$DATASET" \
  --samples "$SAMPLES" --arms "${ARMS[@]}"
[ "$stopped" = 0 ] || exit 3
for ((s = 1; s <= SAMPLES; s++)); do
  for t in "${TASKS[@]}"; do
    [ -z "$(python3 "$HERE/round_rules.py" pending "$JOBS" "$s" "$t" "${ARMS[@]}")" ] || exit 1
  done
done
