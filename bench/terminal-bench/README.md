# Terminal-Bench pilot

Topics native against Claude Code on the same Terminal-Bench tasks, same model
(`claude-sonnet-5-5`), same effort, each agent's default output cap, on the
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

Since then: the native loop resumes after `max_tokens` (f61606ed), the hub
proxy ceiling is 1800 s, the output cap is optional and the model is
`claude-sonnet-5-5`. The 20-task pilot was launched on 2026-12-22.

## Unattended run

`run-pilot.sh` runs on the node under a transient systemd unit that starts
Docker and the relay, and stops Docker when the run ends. Where the node's
firewall drops inbound TCP from containers, the relay is a container with a port
published on the docker bridge address, forwarding through a unix socket to the
tunnel: no firewall rule is touched. On the machine that
holds the plan login, `keeper.sh` (a launchd job) keeps the reverse ssh tunnel
up, pushes the plan usage of the serving accounts to the node every minute, and
removes itself when the unit is gone. Usage that cannot be read, or older than
30 minutes, is not pushed, so the node's guard stops the run.

## How the Topics arm runs

Inside each task container the adapter unpacks a tarball of the server repo
(with `node_modules`) and a linux-x64 `bun`, writes a plan credentials file in
the container home, starts the server with `TOPICS_QUIET=1` (and
`TOPICS_QUIET_KEEP="chat turns"`, or quiet mode holds the turn) on plain HTTP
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
`harbor run -d terminal-bench@2.0 -i <task> -n 1 -m anthropic/claude-sonnet-5-5 --effort medium`
with `-a topics_agent:TopicsNativeAgent` (adapter folder on `PYTHONPATH`) or
`-a claude-code`. The task list is the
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
- Output cap: none injected; each arm keeps its default (the native engine asks
  for 64000 tokens per call, Claude Code picks its own). `BENCH_MAX_OUTPUT=<n>`
  pins the same cap on both (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `CLAUDE_MAX_TOKENS`).
  The model route must not cut long streams: the local usage hub used to cut at
  300 s, its ceiling is now 1800 s. Measured on the pilot route before the run:
  one stream of 32000 output tokens ended normally at 306 s.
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
