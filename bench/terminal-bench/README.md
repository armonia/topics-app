# Terminal-Bench pilot

Topics native against Claude Code on the same Terminal-Bench tasks, same model
(`claude-sonnet-4-6`), same effort, same output cap per API call, on the
Claude plan quota (no API keys). Harbor runs the tasks; `topics_agent.py` is
the Harbor adapter for the Topics arm, `run-pilot.sh` the driver,
`aggregate.py` writes `bench/results/terminal-bench-pilot-<date>.json`.

## Status

Dry run only (2026-12-21, `bench/results/terminal-bench-dryrun-20261221.json`):
one task, `adaptive-rejection-sampler`, both arms through `run-pilot.sh`, read
back by `aggregate.py`. Claude Code passed (452k input incl. 406k cache read,
36k output). Topics failed: its first call spent the whole 16000-token cap
thinking and the native engine ends the turn on `max_tokens`, where Claude Code
continues. The 20-task pilot has NOT run: with the cap the comparison measures
that difference, without it the ~300 s stream cut below kills long calls on
both arms. It needs the cut removed first.

Since then: the native loop resumes after `max_tokens` (f61606ed) and the hub
proxy ceiling is 1800 s (built and hot-reloaded on the hub host). The 20-task
pilot was NOT started: the weekly plan window read 89% (> 80% stop rule), so
nothing ran and Docker on the node stays off. Before the run: wait for the
weekly window to drop below 80%, confirm the node's model route ends at the
reloaded hub (the dry-run tunnel on the node's port 3301 points at another
local port, not at the hub's), then rerun without `BENCH_MAX_OUTPUT` pinned
(the 16000 cap is only superfluous once that route is confirmed).

## How the Topics arm runs

Inside each task container the adapter unpacks a tarball of the server repo
(with `node_modules`) and a linux-x64 `bun`, writes a plan credentials file in
the container home, starts the server with `TOPICS_QUIET=1` on plain HTTP
127.0.0.1, opens one topic rooted at the task working directory with the
effort tier set on the topic, and sends the instruction to `POST /api/chat`
with provider `topics`. It waits for `data: [DONE]` or for Harbor's agent
timeout. No curl or python is needed in the image: the driver is a bun script.

## Regenerate

On a machine with Docker and Harbor (0.30):

```bash
export TOPICS_BENCH_BUNDLE=<server repo tarball> TOPICS_BENCH_BUN=<bun binary>
export TOPICS_BENCH_CREDENTIALS=<credentials file> TOPICS_BENCH_BASE_URL=<model endpoint from a container>
export ANTHROPIC_BASE_URL=<same endpoint> ANTHROPIC_AUTH_TOKEN=<token for it>
export QUOTA_COMMAND=<prints {"fiveHour":pct,"weekly":pct}>
bash bench/terminal-bench/run-pilot.sh
```

Per task and arm this is
`harbor run -d terminal-bench@2.0 -i <task> -n 1 -m anthropic/claude-sonnet-4-6 --effort medium`
with `-a topics_agent:TopicsNativeAgent` (adapter folder on `PYTHONPATH`) or
`-a claude-code --ae CLAUDE_CODE_MAX_OUTPUT_TOKENS=16000`. The task list is the
first `BENCH_TASKS` (20) names of the dataset in sorted order. A rerun with the
same `BENCH_JOBS` skips the trials already done.

## Definitions and limits

- Dataset: `terminal-bench@2.0` (89 tasks). There is no `terminal-bench@4.1.0`
  in the Harbor registry; 2.0 is the current official version.
- n = 20 tasks, one sample each, no repeats: a difference of one or two tasks
  is noise.
- Effort: Harbor's `--effort` for Claude Code (`CLAUDE_CODE_EFFORT_LEVEL`);
  for Topics the same tier set on the topic, which the native engine maps to
  its thinking config. Same word, two implementations.
- Output cap: 16000 tokens per API call on both arms (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`
  and `CLAUDE_MAX_TOKENS`). The plan endpoint used for the pilot cut every
  single stream at about 300 s (measured: a plain 64k-token stream ends at
  301 s, curl exit 18), which killed the first turn of both arms in the dry run.
  The cap keeps a call under that limit; it is lower than either agent's default.
  Cause of the cut: the model proxy the tunnel points at (a local usage hub,
  outside this repo) forwards every request with a fixed total timeout of 300 s,
  `PROXY_TIMEOUT` at `proxy.rs:17`, applied by `forward()` at `proxy.rs:738-739`
  in its `sb` module. It is not in the bench path (relay, tunnel) and not in
  the product. The pilot with default limits needs that constant raised on the
  machine that runs the hub, or a direct route to the API. The 16000 cap goes
  away once the native loop resumes after `max_tokens` (task f61606ed).
- Tokens: Harbor's definition for Claude Code, applied to both. `input_tokens`
  = input + cache read + cache write, `cache_read_tokens` = cache read,
  `output_tokens` = output. Topics reads them from `GET /api/usage/sessions`,
  summed over every session of the fresh server (sub-agents included). A
  stream cut before its usage frame counts zero on both arms.
- `infra` per task flags failures that are not the model's answer: harness
  exceptions, a Topics turn that ended on a provider error, Claude Code API
  retries. The task still counts as failed in the pass rate.
- Claude Code retries a dropped call; the native engine gives up on a call
  that already streamed content. On a flaky path that is a real difference,
  visible in the `infra` flags.
- Quota guard: checked before every task; the run stops when the five-hour
  or weekly window passes 80%. Both arms of a task run in parallel.
