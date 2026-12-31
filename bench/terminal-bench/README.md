# Terminal-Bench pilot

Topics native against Claude Code on the same Terminal-Bench tasks, same model
(`claude-sonnet-5-5`), same effort, each agent's default output cap, on the
Claude plan quota (no API keys). Harbor runs the tasks; `topics_agent.py` is
the Harbor adapter for the Topics arm, `run-pilot.sh` the driver,
`aggregate.py` writes `bench/results/terminal-bench-pilot-<date>.json`.

## Status

20-task pilot run on 2026-12-22
(`bench/results/terminal-bench-pilot-20261222.json`): the first 20 task names of
the dataset, sorted.

| arm | passed | input tokens (cache read) | output tokens |
| --- | --- | --- | --- |
| Topics native | 13 / 20 (65%) | 2.72M (2.59M) | 48k |
| Claude Code | 15 / 20 (75%) | 2.74M (2.44M) | 52k |

Both arms stopped on a refusal in `break-filter-js-from-html` and
`crack-7z-hash`, and both hit the task time limit in `caffe-cifar-10`. Only
Claude Code passed `build-pmars`, `chess-best-move` and `db-wal-recovery`;
only Topics passed `configure-git-webserver`. Topics did not beat or tie Claude
Code on this single sample. The full run that followed (3 samples) is in
`bench/results/terminal-bench-rerun-full-20261224.json`, its table in
`bench/README.md`: Topics 42/60, Claude Code 40/60.

The one-task dry run of 2026-12-21
(`bench/results/terminal-bench-dryrun-20261221.json`) predates the resume after
`max_tokens` (f61606ed) and the 1800 s hub proxy ceiling.

## Why Topics lost three tasks of the pilot

One sample per arm, so each cause is what the trajectories show and not a
measured effect. Paths are under `pilot-20261222/<arm>/<task>/<run>/<trial>/agent/`
on the node.

| task | cause | trajectory | fix |
| --- | --- | --- | --- |
| `build-pmars` | Bench, not engine: Harbor installs `curl nodejs npm procps` for Claude Code only (`trial.log:2`), and with them came the build tools the Topics container lacked | Topics `topics-chat.sse:183` `dpkg-source: not found`, `:235` `xz: Cannot exec`; Claude Code `claude-code.txt:9` `dpkg-source: info: applying manpage.patch` | the adapter installs the same packages |
| `db-wal-recovery` | Engine: the native context listed the project's files, and the first command acted on `main.db` before looking; the WAL was gone | Topics `topics-chat.sse:51` (`... sqlite3 main.db ...`), `:137` `cp: cannot stat 'main.db-wal'`; Claude Code `sessions/projects/-app/<id>.jsonl:24` `xxd *-wal` first | no file listing for the native runtime (CTX-NOLIST-01) |
| `chess-best-move` | Engine, weakest evidence: nothing asked to check a result; the move was worked out by hand and written, Claude Code computed it | Topics `topics-chat.sse:303` `echo e2e4`; Claude Code `claude-code.txt:12` `python3 -c "import chess..."` | same rules |

No truncated output, timeout or early stop was found in the three Topics runs.

### Rerun of the three tasks

2026-12-22, three samples each, `bench/results/terminal-bench-rerun-20261222.json`.

| task | Topics, working rules only | Claude Code | Topics with the fix (no listing) |
| --- | --- | --- | --- |
| `build-pmars` | 1/3 | 1/3 | 3/3 |
| `chess-best-move` | 2/3 | 0/3 | 0/3 |
| `db-wal-recovery` | 0/3 | 3/3 | 3/3 |

`build-pmars` ties once both arms have the same packages. `db-wal-recovery`
goes from 0/3 to 3/3 without the file listing; the working rules alone did not
change it. `chess-best-move` is not fixed and is not shown to be an engine gap:
the move is still written unchecked, and Claude Code also scored 0/3 on rerun.
The working rules have no measured effect on any of the three. Claude Code's
column was measured in the first rerun and was not repeated.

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

## The other arms

`BENCH_ARMS=jcode` runs jcode (`jcode_agent.py`, `JCODE_BENCH_DIR` is the
unpacked Linux release) with the same model and effort. `BENCH_ARMS=codex` runs
Harbor's Codex agent with `CODEX_AUTH_JSON_PATH` and an OpenAI model in
`TOPICS_BENCH_MODEL`: it cannot run the Claude model, so its number is not a
like for like one. An arm run alone gets its own report. `quota-probe.sh` (the
account serving now) and `quota-codex.py` (the ChatGPT plan) are the
`QUOTA_COMMAND` of the two.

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
same `BENCH_JOBS` skips the trials already done. `BENCH_TASK_LIST="a b c"` runs
only those tasks.

## Definitions and limits

- Dataset: `terminal-bench@2.0` (89 tasks). It is no longer the current one:
  the leaderboard moved to 4.1 (`terminal-bench/terminal-bench@4.1.0`, GPU
  tasks), see "Entering a public leaderboard" in `bench/README.md`. 2.0 is kept
  here so that every arm runs the same tasks.
- n = 20 tasks. The pilot took one sample each, the full run 3: in both a
  difference of one or two is noise.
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
