# Terminal-Bench rounds

Topics against Claude Code on the same Terminal-Bench tasks, same model, same
effort, each agent's default output cap, on the Claude plan quota (no API keys).
A round is run, something is changed, and the same tasks are run again. Harbor
runs the tasks; `run-round.sh` is the driver, `topics_agent.py` the Harbor
adapter of the three Topics arms, `aggregate.py` the count.

| arm | what runs |
| --- | --- |
| `topics-chat` | a chat of the Rust server, rooted at the task folder |
| `topics-channel` | the chat a channel drives: 67,000 invented characters of instructions, a sender, the context sources a channel leaves out |
| `topics-card` | a card of the board, in a worktree |
| `claude-code` | Claude Code with nothing around it (Harbor's own adapter) |

## The runs of December 2026

They ran the Bun server, one Topics arm (a chat), with a driver since replaced by `run-round.sh`.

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

## A round

On a linux-x64 machine with Docker and Harbor (0.30), never the laptop:

```bash
export TOPICS_BENCH_BUNDLE=<bundle.tgz> TOPICS_BENCH_CREDENTIALS=<credentials file> TOPICS_BENCH_BASE_URL=<model endpoint from a container>
export ANTHROPIC_BASE_URL=<same endpoint> ANTHROPIC_AUTH_TOKEN=<token for it>
export QUOTA_COMMAND=<prints {"fiveHour":pct,"weekly":pct}> ROUND_QUOTA_MAX=<points of the week this round may use>
BENCH_ROUND=20270102-before BENCH_SAMPLES=3 BENCH_TASK_LIST="build-pmars db-wal-recovery" bash bench/terminal-bench/run-round.sh
```

- **It stops** (exit 3) before the next group of trials when the plan passes
  `QUOTA_MAX` (80%), when the round has used more than `ROUND_QUOTA_MAX` points of
  the week since its first reading, when `jobs/<round>/STOP` exists, and when the
  quota cannot be read. The plan has one meter: what others use meanwhile counts
  too, so a round stops early rather than late. A group already started ends.
- **It resumes** with the same command. Trials that came to a check stay, cut ones
  and those the machine broke run again, the points already used stay counted.
- **It counts** into `jobs/<round>/result.json` and a table: passed, tokens, share
  of the input read from the cache, time, each with the trials behind it.

`BENCH_ARMS`, `BENCH_ARMS_AT_ONCE` (2) and the rest are in the head of the script.
Two arms at a time, the 60 pairs of December took 403 s each on average (median
184 s): about 4 tasks an hour on four arms. The time of the card and the channel
is not measured yet.

`keeper.sh` (a launchd job on the machine that holds the plan login) keeps the
reverse ssh tunnel up and pushes the plan usage to the node every minute; usage
it cannot read, or older than 30 minutes, is not pushed. Where the node's firewall
drops inbound TCP from containers, the relay is a container with a port published
on the docker bridge address, forwarding through a unix socket to the tunnel.

## On the cloud node

`node/` is a round on `topics-permanent-node`, started from the Mac with
`node/tbench` (its head lists the verbs; `tbench install` copies it to
`~/.topics/tbench`). `before` and `after` are the two rounds; each measures
`/root/bench/round/bundle-<name>.tgz`.

- **What it counts.** Every model call of every arm passes through `meter.py`, which
  writes its tokens to `/root/bench/round/ledger.jsonl`: calls cut half-way and the
  server's own are in it, what others use on the same accounts is not. Points of the
  week = list price x the points per dollar Topics measures (never under 0.0266) x 1.5.
- **When it stops.** 5 points a round, 10 for both (the meter then refuses calls).
  It waits, and goes on by itself, when no account is under 90% of the week and 80% of
  the five hours, when a reading is missing or old, when the tunnel is down, and when
  the disk has less than 13 GB.
- **What brings it back.** systemd after a crash, the launchd job of the Mac after a
  reboot of the node. The Mac holds the tunnel: without it calls wait five minutes.
- Harbor runs from `/root/bench/hv`: the node's cleanup deletes a `uv` tool folder left
  alone for a week.

## The other arms

`BENCH_ARMS=jcode` runs jcode (`jcode_agent.py`, `JCODE_BENCH_DIR` is the
unpacked Linux release) with the same model and effort. `BENCH_ARMS=codex` runs
Harbor's Codex agent with `CODEX_AUTH_JSON_PATH` and an OpenAI model in
`TOPICS_BENCH_MODEL`: it cannot run the Claude model, so its number is not a
like for like one. An arm run alone gets its own report. `quota-probe.sh` (the
account serving now) and `quota-codex.py` (the ChatGPT plan) are the
`QUOTA_COMMAND` of the two.

## The bundle

`make-bundle.sh <topics-server-rs> <turn-host> <node> <out.tgz>`, on linux-x64 with
`patchelf` from pip and Node 22, compiles nothing. Ubuntu's own `patchelf` 0.18 with Node 26
makes a node that crashes, and then no task is ever handed over: run
`bin/node --version` from the bundle inside a task image first. The server is the artifact `topics-server-rs-Linux`

`patchelf`, compiles nothing. The server is the artifact `topics-server-rs-Linux`
of a `server-rs.yml` run (kept 7 days) whose `--program` says the key of the release
to measure (`scripts/server-program-key.sh . <release>`); the turn host is
`usr/bin/turn-host` in the `.deb` of the same release. Both need a newer libc than
half of the task images have, so the bundle carries its own.

## What each Topics arm does

The server starts without Bun (`TOPICS_RUST_SOLO=1`) on 127.0.0.1 inside the task
container, in quiet mode for a chat and a channel. `driver.mjs` hands over the
task and waits for the end or for Harbor's time limit.

**The card** measures the board's whole way: queue, worktree, the card's rules,
delivery. The task folder is committed (in a repository made for it when it has
none), the card works in its worktree, and once it is in review the files that
differ go back into the folder, as landing it would do; the check runs there.
Ignored files stay behind, and a card that never delivers brings nothing back: it
fails even if its worktree was right. Two things differ from landing: work the
agent wrote straight into the folder by its absolute path stays, and a repository
inside the folder reaches the worktree empty (`nestedRepos` in the trial).
The server runs a card on its own engine when that knows the model, as in
production, but starts one only where `claude` is installed.

## Without a model

`.github/workflows/terminal-bench-smoke.yml` runs the whole harness, four arms on
one task in a real container, against `fake_model.py`. The rules alone:

```bash
python3 -m unittest discover -s bench/terminal-bench && node --test bench/terminal-bench/driver.test.mjs
```

## Definitions and limits

- Dataset: `terminal-bench@2.0` (89 tasks). It is no longer the current one:
  the leaderboard moved to 4.1 (`terminal-bench/terminal-bench@4.1.0`, GPU
  tasks), see "Entering a public leaderboard" in `bench/README.md`. 2.0 is kept
  here so that every arm runs the same tasks.
- With 20 tasks and up to 3 samples a difference of one or two passes is noise.
- Effort: Harbor's `--effort` for Claude Code (`CLAUDE_CODE_EFFORT_LEVEL`);
  for Topics the same tier set on the chat or the board, which the native engine maps to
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
  summed over every session of the fresh server (sub-agents included); it counts
  what the server's own engine ran, and a trial with no count is left out of the
  token numbers. Calls the server makes for itself (choosing the machine of a
  card) are in no session: they are apart, in `side_tokens`. A stream cut before its usage frame counts zero on every arm.
- `infra` per task flags failures that are not the model's answer: harness
  exceptions, a Topics turn that ended on a provider error, Claude Code API
  retries. The task still counts as failed in the pass rate.
- Claude Code retries a dropped call; the native engine gives up on a call
  that already streamed content. On a flaky path that is a real difference,
  visible in the `infra` flags.
