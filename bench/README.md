# The Topics bench

One command, `bun run bench`, that prints one table a human can read and writes
one JSON a machine can diff.

Topics is the workspace that drives `claude` and `codex`. It is not one of those
CLIs, so a table of TUI startup times would compare a Rust binary to a WebView
and answer a question nobody asked. What this suite borrows from
[jcode](https://github.com/1jehuang/jcode), whose README publishes a memory table
anyone can re-run, is the SHAPE: a harness in the repo, units named out loud,
numbers published with the machine they came from, and a knob that injects the
very defect each measurement exists to catch. Its unit is a session; ours are the
three this product is made of, a TOPIC, a TASK, and a DISPATCHED AGENT.

**The claim worth measuring is the cost of the Nth unit.** A workspace pays for
its shell once and then per topic; N terminal tabs pay for everything N times.
That is a graph that gets better with N, and it is the first section of the
table.

## Run it

```bash
bun run bench                       # collect, print the table, write bench/results/summary-latest.json
bun run bench --markdown            # the same rows as the table below
bun run bench --update-readme       # refresh the generated block in this file
bun run bench --max-age-days 30     # exit 1 if any published number is older than that
bun run scripts/bench/first-request.ts   # tokens of a new chat's first native request, in process, no server
bun run bench --require-all         # exit 1 if a declared harness never ran on this machine
```

`bun run bench` **collects**. It re-measures nothing: it reads the artefacts the
four harnesses wrote plus the six baselines the gates already hold, checks that
every number still carries its machine and its day, and prints them. Measuring
here as well would give one axis two numbers taken two ways, which is exactly the
mistake the memory harness exists to avoid.

Three exits: `0` report produced, `1` the report cannot be trusted (an artefact
is unreadable, a number lost its machine or its day, a row is staler than asked
for), `2` nothing measurable at all.

`first-request.ts` builds the body with the native provider's own functions on
a new chat of this repo (`--project DIR` for another folder) and writes
`bench/results/first-request.json`. With `ANTHROPIC_API_KEY` set the totals are
counted by the API (`count_tokens`); without it they are characters / 3.5 and
the row says `est`.

## The numbers

<!-- BENCH:TABLE -->

_Collected 2026-08-15 by `bun run bench`, which reads the artefacts below and re-measures nothing._

### THE COST OF THE Nth UNIT

The claim: a workspace pays for its shell once and then per unit, where N terminal tabs pay for everything N times. The slope is the architecture; the total flatters whoever ships the smaller shell.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| the shell, before any topic<br>phys_footprint summed over server + pty bridge + the renderer, at their idle prompt. | `208.6 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| the FIRST topic<br>the chat machinery, paid once. | `39.8 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| the Nth topic after that<br>r2 0.091: not resolvable above this box's own jitter. Steps 1-&gt;5: 5.1 MB, 5-&gt;10: -5 MB, 10-&gt;25: 1.3 MB. The lever that makes it resolvable: --ballast-mb 20 moved it to 20.4 MB at r2 0.999. | `0.3 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| the Nth agent, inside Topics<br>a `claude` at its prompt plus the server-side session that owns it. | `219.2 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| the same agent, bare CLI, no Topics<br>the control arm: the same binary in a bare PTY, same metric, same tree walk. | `204.2 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| what Topics adds per agent<br>the difference of the two rows above, and it sits inside the CLI's own run-to-run spread. | `15 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| the Nth board card, painted _(derived)_<br>from the 50-card and 500-card board paints below: 450 more cards cost 51.6 ms on top of a fixed ~435 ms. | `0.11 ms` | Apple M2 Max, 12 cores, 32 GB | 2026-08-15 | `latency` |
| a text chunk, long thread over short<br>1.0 would mean the cost of a chunk does not know how long the conversation is. 2000 messages against 6. | `1.11 x` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |
| a tool chunk, long thread over short<br>same burst, cumulative tool output instead of text deltas. | `1.09 x` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |

### MEMORY, resident (MB of phys_footprint (macOS), summed over the whole process tree)

Never RSS: shared pages would be counted once per process. On Linux the same harness reads Pss from smaps_rollup, which is what jcode sums.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| Topics idle (server + shell, zero topics)<br>8 processes in the tree | `208.6 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| Topics with 1 topic open<br>8 processes in the tree | `248.4 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| Topics with 5 topics open<br>8 processes in the tree | `268.6 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| Topics with 10 topics open<br>8 processes in the tree | `243.8 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| Topics with 25 topics open<br>8 processes in the tree | `263.1 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| Topics with 1 agent at their prompt<br>11 processes in the tree | `494.6 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| Topics with 4 agents at their prompt<br>17 processes in the tree | `1152.3 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| 1 bare `claude` at their prompt, no Topics<br>1 process in the tree | `215.4 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |
| 4 bare `claude` at their prompt, no Topics<br>4 processes in the tree | `828.1 MB` | Mac14,6, 12 cores, 32 GB | 2026-08-15 | `memory` |

### LATENCY, gesture to ink (ms, median of the samples in the artefact)

The milliseconds between the gesture and the frame that PAINTED the answer, not the frame that received the data. Shell: chromium 147.0.7727.15, 1600x900, headless.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| app boot, first frame<br>range 88-96 ms · first-contentful-paint from navigation start | `92 ms` | Apple M2 Max, 12 cores, 32 GB | 2026-08-15 | `latency` |
| app boot, sidebar usable<br>range 119.1-131.9 ms | `126.3 ms` | Apple M2 Max, 12 cores, 32 GB | 2026-08-15 | `latency` |
| open a topic, COLD<br>320 ms of it is LIST_REVEAL_FLOOR_MS, a CONSTANT in MessageList.tsx: the list is held hidden so nobody watches the virtualiser re-anchor. The app's own work is 78.6 ms. Reported, never gated. | `398.6 ms` | Apple M2 Max, 12 cores, 32 GB | 2026-08-15 | `latency` |
| open a topic, WARM<br>the same click as switching between two open topics: one measurement, printed once. | `14.6 ms` | Apple Silicon, model not recorded | 2026-08-14 | `ink` |
| open a task card, drawer readable<br>23.3-23.9 | `23.5 ms` | Apple Silicon, model not recorded | 2026-08-14 | `ink` |
| send a message, readable in the list<br>10.2-15.7 | `12.4 ms` | Apple Silicon, model not recorded | 2026-08-14 | `ink` |
| board painted, 50 cards<br>from navigation start, so the shell boot above is inside this number. | `435.5 ms` | Apple M2 Max, 12 cores, 32 GB | 2026-08-15 | `latency` |
| board painted, 200 cards | `453.9 ms` | Apple M2 Max, 12 cores, 32 GB | 2026-08-15 | `latency` |
| board painted, 500 cards<br>500 cards really in the DOM: the todo column is never paged, and the spec asserts the count. | `487.1 ms` | Apple M2 Max, 12 cores, 32 GB | 2026-08-15 | `latency` |

### STREAMING, what one chunk costs (us per chunk, page clock, median of 3 bursts of 1500 chunks)

Frames are injected into a real WebSocket route; progress is counted off the PAINTED page, not off the driver.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| text delta, 6-message thread | `373.4 us` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |
| text delta, 2000-message thread | `416 us` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |
| tool output, 6-message thread | `666.6 us` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |
| tool output, 2000-message thread | `724.5 us` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |
| text chunks absorbed, long thread<br>a FLOOR, not a ceiling: the client was caught up milliseconds after the driver stopped handing off. | `2404 chunks/s` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |
| long tasks during a burst<br>0 in every scenario. A long task is 50 ms of blocked main thread. | `0 count` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |
| layout shift outside the message list<br>the product invariant: a streaming answer must not move the rest of the app. | `0 CLS` | Apple M2 Max, 12 cores | 2026-08-15 | `streaming` |

### THE TURN, the legs this repo owns (ms, median)

Never summed: two of these overlap in wall clock, because the client is already painting its bubble while the server is still writing the row.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| Enter, to the request leaving the client | `0.3 ms` | Apple M2 Max, 12 cores, darwin 25.2.0 | 2026-08-15 | `turn` |
| request, to the turn existing<br>in-flight gate, the SQLite write of the user row, the broadcast and one WebSocket hop back. | `10.6 ms` | Apple M2 Max, 12 cores, darwin 25.2.0 | 2026-08-15 | `turn` |
| first provider event, to first token readable | `17.2 ms` | Apple M2 Max, 12 cores, darwin 25.2.0 | 2026-08-15 | `turn` |
| mid-stream event, to that token readable<br>the one that runs hundreds of times a turn. | `23.1 ms` | Apple M2 Max, 12 cores, darwin 25.2.0 | 2026-08-15 | `turn` |
| accepted, to the first provider event<br>not measured by construction: the default mode never calls a model, so this leg is absent rather than fast. Re-run with BENCH_AI_REAL=1 against a logged-in provider to measure it. It belongs to the provider and the network and moves for reasons this repo does not control. | **not measured** | - | - | `turn` |

### THE FIRST REQUEST, tokens before the conversation (tokens of the first request a new chat sends: system prompt + tool schemas + context)

What every agent pays before the person has said anything. Topics native is built in process by the provider's own functions on a new chat of this repo; the other rows are medians recorded from session logs.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| Topics native<br>tools 15904, system 481, context 26315; 47 tools deferred behind tool_search. counted by the API. | `42700 tokens` | Apple M2 Max, 12 cores, 32 GB, darwin arm64 | 2026-12-21 | `first-request` |
| Topics native, no user config<br>the same chat on an empty home (no global rules, memory index or skills): what Topics itself adds. | `20768 tokens` | Apple M2 Max, 12 cores, 32 GB, darwin arm64 | 2026-12-21 | `first-request` |
| Topics native before this change<br>recorded 2026-12-21 from session logs, not re-run by this command. | `60600 tokens` | session logs | 2026-12-21 | `first-request` |
| Claude Code, empty folder<br>recorded 2026-12-21 from session logs, not re-run by this command. | `44800 tokens` | session logs | 2026-12-21 | `first-request` |
| jcode, user config<br>recorded 2026-12-21 from session logs, not re-run by this command. | `34600 tokens` | session logs | 2026-12-21 | `first-request` |
| jcode, clean<br>recorded 2026-12-21 from session logs, not re-run by this command. | `12800 tokens` | session logs | 2026-12-21 | `first-request` |
| Codex, median of 38 sessions<br>recorded 2026-12-21 from session logs, not re-run by this command. | `34100 tokens` | session logs | 2026-12-21 | `first-request` |

### FRAMES AND BYTES, from the gates that already measure them

These are baselines a check compares against. This command reads them; it never re-measures them, and it never re-judges them.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| board drag, 95th percentile frame<br>budget 16.7 ms, which is 60 FPS. Long tasks during the drag: 0. | `9.5 ms` | not recorded | 2026-08-15 | `drag` |
| chat scroll, frames delivered late<br>worst gap 18 ms against a machine cadence of 8.3 ms. | `20 %` | macOS arm64, model not recorded | 2026-08-14 | `scroll` |
| GET a topic's messages<br>on a seeded corpus of 150 topics / 3000 messages / 150 tasks. | `3.38 ms` | not recorded | 2026-08-14 | `route` |
| GET every board's tasks | `0.75 ms` | not recorded | 2026-08-14 | `route` |
| entry bundle, gzipped<br>raw 1169907 bytes. What the browser must have before the app can paint. | `363223 bytes` | not recorded | 2026-08-13 | `bundle` |
| critical path, gzipped<br>6 eager assets in index.html. | `533227 bytes` | not recorded | 2026-08-13 | `bundle` |

### DECLARED, NOT MEASURED HERE

Axes this suite names on purpose and does not have a number for. A gap that is written down can be closed; a gap nobody printed cannot.

| what | value | machine | measured | source |
| --- | --- | --- | --- | --- |
| memory on Linux (Pss) and on Windows<br>the Linux path reads Pss from /proc/&lt;pid&gt;/smaps_rollup and is unit-tested, but it has never run: this box is macOS. A Pss number and a phys_footprint number are not the same measurement and are never printed in one column. | **not measured** | - | - | `memory` |
| memory of the shipped Tauri shell<br>the memory rows are taken with Chromium (Playwright) as the renderer, because the WKWebView shell's children are XPC services reparented to pid 1 and the window cannot be driven from a script on a private port. The totals are Chromium totals; the slope is the product's. | **not measured** | - | - | `memory` |
| the board feed, bytes per task<br>measured, but as a GATE with no artefact: tests/integration/board-payload-weight.test.ts asserts the invariants and a per-task ceiling on a 300-task fixture and never writes a number out. Its header records the live-database figures (467 real roots) and this suite cannot re-run those, so it does not republish them. | **not measured** | - | - | `board-feed` |
| other vendors' CLIs, side by side<br>the only control arm is `claude`, because it is the binary this machine has. A row for a CLI this repo cannot launch would be a number copied from someone else's README. | **not measured** | - | - | `memory` |

### Where these come from

| source | file | kind | re-run |
| --- | --- | --- | --- |
| `memory` | `bench/results/memory-latest.json` | report | `bun run scripts/bench/memory.ts --port 13500 --bundle <bundle> --topics 1,5,10,25 --agents 1,4` |
| `latency` | `test-results/bench-latency.json` | report | `E2E_PORT=13510 TOPICS_E2E_BUNDLE_DIR=<bundle> bun run scripts/bench/latency.ts` |
| `streaming` | `test-results/bench-streaming.json` | report | `E2E_PORT=13520 TOPICS_E2E_BUNDLE_DIR=<bundle> bun run scripts/bench/streaming.ts` |
| `turn` | `bench/results/ai-latency-latest.json` | report | `E2E_PORT=13540 TOPICS_E2E_BUNDLE_DIR=<bundle> bun run scripts/bench/ai-latency.ts` |
| `ink` | `tests/e2e/ink-budget.json` | gate | `bun run check:ink` |
| `drag` | `scripts/drag-frames-baseline.json` | gate | `bun run check:drag` |
| `scroll` | `scripts/scroll-fluidity-baseline.json` | gate | `bun run check:scroll-fluidity` |
| `route` | `scripts/route-latency-baseline.json` | gate | `bun run check:route-latency` |
| `bundle` | `scripts/bundle-baseline.json` | gate | `bun run check:bundle` |
| `board-feed` | `tests/integration/board-payload-weight.test.ts` | gate | `bun test tests/integration/board-payload-weight.test.ts` |

<!-- /BENCH:TABLE -->

## The native runtime: what a session costs when it stops being a process

The headline in the root README — 200 sessions answering at once in 162 MB —
comes from here. `bun run bench` does not collect it: it needs real turns against
a real model, so it costs money and runs on demand.

| N | answered | MB per session | server footprint | wall |
| --- | --- | --- | --- | --- |
| 8 | 8/8 | 0.7–2.7 | | ~2 s |
| 32 | 32/32 | 0.8–1.0 | | ~2.9 s |
| 64 | 64/64 | 0.25–0.9 | | 3.9–4.7 s |
| 100 | 100/100 | 0.87 | 101 → 135 MB | 5.1 s |
| 200 | 200/200 | 0.71 | → 162 MB | 5.6 s |

Per-session cost FALLS as N rises: the fixed cost of a turn spreads. Quoting one
band for the whole range would be wrong — at N=8 it reaches 2.7 MB, ten times the
best figure at N=64.

**The only honest cross-runtime number is 188x**, at three sessions each: ~432 MB
for a CLI session against 2.3 MB native, same machine, same model, same trivial
turn. Do not pair the 432 MB with the 64-way figures: the CLI was never put
through that run. For scale, 200 CLI processes at 432 MB would be ~86 GB — an
arithmetic projection, not a measurement, and the reason that comparison was
never attempted.

Two more limits. The first turn on a cold server costs ~11 MB (code paths running
for the first time): warm-up, not the price of a session. And the turn is trivial
("count to 20"), so this measures a session that ANSWERS, not an agent working a
real repository.

```bash
# An ISOLATED server: pointing this at your dev server creates real topics in
# your real database. Credentials must be in place BEFORE it starts — the test
# server sandboxes HOME, and one started without them answers every turn with
# "Not logged in" while still looking healthy. The script's preflight catches
# that before it spends 64 turns on it.
export DATA_DIR=/tmp/bench-conc BUN_PORT=39480
mkdir -p "$DATA_DIR/.home/.claude"
cp ~/.claude/.credentials.json "$DATA_DIR/.home/.claude/"   # or ~/.jcode/auth.json → .home/.jcode/
TOPICS_HOME="$DATA_DIR/.topics-home" ./scripts/start-test-server.sh &

scripts/bench/native-concurrency.sh --base https://127.0.0.1:39480 --scale 8,32,64
```

> Copying a `~/.claude/.credentials.json` whose access token has **expired** makes
> the test server refresh it — and the refresh token *rotates*, which breaks your
> real `claude` login. Use one that is still valid, or expect to run `/login`
> again.

`answered` means the reply CONTAINS the answer. Counting `[DONE]` instead marked
four turns as successful while every one of them said "Not logged in": the stream
closes cleanly on an auth failure, so the only honest check is the content.

Raw runs: [`results/native-concurrency.json`](results/native-concurrency.json).
Where the memory of the app itself goes, plus two saving hypotheses that
measurement demolished: [`results/memory-anatomy.json`](results/memory-anatomy.json).

## What a second project costs (Cursor, VS Code, Topics)

Measured 2026-08-16 on this machine (12 cores / 32 GB, macOS 26.2), opening the
same three repositories in each app, in the same order. `phys_footprint` summed
over every process the app owns — the metric Activity Monitor shows, and the one
`mem-report.ts` uses, validated against `vmmap` (203 vs 202.6 MB on one pid).

Two independent series per app: once by hand with ~50 s of settling, once with
`scripts/bench/ide-footprint.sh` at 90 s. **The absolute numbers move with how
long you wait; the slope does not**, which is why the slope is the answer.

**Empty, before anything is open.** Topics.app is 164 MB on disk against 1.3 GB
(Cursor) and 1.5 GB (VS Code) — `du -sh` on the bundles. A Topics server on an
empty database starts at 91 MB of RAM, measured on a clean git worktree with its
own `DATA_DIR`, so nothing from the running install could leak into it. That is
the **server process alone**; the memory table above reports 208.6 MB for the
whole idle tree (8 processes, shell included), which is the number to compare
against an IDE.

| | 1 project | 2 | 3 | per extra project |
| --- | --- | --- | --- | --- |
| Cursor (50 s) | 1356 | 2373 | 3434 MB | +1039 MB |
| Cursor (90 s) | 1610 | 2496 | 3388 MB | +889 MB |
| VS Code (50 s) | 431 | 731 | 953 MB | +261 MB |
| VS Code (90 s) | 801 | 1018 | 1326 MB | +262 MB |
| Topics | — | — | 619–745 MB | **+0.07 MB** |

VS Code repeats its slope to within 1 MB across the two series. Cursor's lands
between +889 and +1039 — a window is close to a whole second copy of the app;
extrapolating its slope backwards leaves a shared base of only ~300 MB.

Topics never had "one project open", and that asymmetry is the finding rather
than a trick. Its 619–745 MB is the whole app as it runs here with **22 projects
and 993 topics** in the database. The slope was measured separately: creating
three topics moved the server from 113.0 to 113.2 MB, ~0.07 MB each.

**What this is not.** Not a feature comparison. An IDE with a project open runs
language servers, indexes, and type-checks; Topics does none of that and would
lose a different benchmark. This measures one axis only — whether the second
project costs like the first — because that is the axis the products disagree
about. Fair reading: "an IDE buys you an IDE per project, and charges one".

Re-run it: `scripts/bench/ide-footprint.sh ~/p1 ~/p2 ~/p3` (add `--apps "Zed"`
for others, `--settle 90` to match the second series). It quits each app first,
so nothing left open from a previous run leaks into the base.

Two traps it now avoids, both paid for in wrong numbers. `pgrep -f "Visual
Studio Code"` also matches **Cursor**, a VS Code fork whose paths contain
"Code" — that read 1368 MB for a VS Code that was closed. Filtering on the
bundle path alone fails the other way: helpers rename themselves ("Cursor
Helper: shared-process") and lose the path, dropping six processes of thirteen
and nearly halving the total.

## Topics against Claude Code on terminal-bench

Full rerun of the pilot, 2026-12-22 to 24: the first 20 tasks of
`terminal-bench@2.0`, Sonnet 5.5, effort medium, 3 samples per task and arm, on
the Topics server of 2026-12-22
(`bench/results/terminal-bench-rerun-full-20261224.json`, how to run it in
`bench/terminal-bench/README.md`).

**Topics passed 42 of 60 (70%), Claude Code 40 of 60 (67%).** Two trials out of
60 is noise: the two are even, and the pilot's gap (13 against 15) is gone.
Per sample Topics scored 14, 14, 14 and Claude Code 13, 13, 14. Topics read 20%
more input tokens (8.59M against 7.15M, of which 8.12M and 6.29M from cache, so
fewer uncached ones: 0.47M against 0.86M) and wrote 4% more (156k against 150k).

| task | Topics | Claude Code | Topics tokens, in / out | Claude Code tokens, in / out |
| --- | --- | --- | --- | --- |
| `adaptive-rejection-sampler` | 1/3 | 1/3 | 308k / 30k | 409k / 36k |
| `bn-fit-modify` | 3/3 | 3/3 | 280k / 5k | 317k / 5k |
| `break-filter-js-from-html` | 0/3 | 0/3 | 53k / 0k | 0k / 0k |
| `build-cython-ext` | 3/3 | 3/3 | 1.39M / 15k | 1.06M / 13k |
| `build-pmars` | 3/3 | 1/3 | 296k / 3k | 412k / 4k |
| `build-pov-ray` | 2/3 | 2/3 | 796k / 7k | 568k / 5k |
| `caffe-cifar-10` | 0/3 | 0/3 | 341k / 5k | 385k / 6k |
| `cancel-async-tasks` | 3/3 | 3/3 | 129k / 5k | 110k / 5k |
| `chess-best-move` | 1/3 | 1/3 | 271k / 6k | 251k / 7k |
| `circuit-fibsqrt` | 3/3 | 3/3 | 491k / 23k | 370k / 21k |
| `cobol-modernization` | 3/3 | 3/3 | 328k / 9k | 345k / 8k |
| `code-from-image` | 3/3 | 3/3 | 227k / 2k | 207k / 2k |
| `compile-compcert` | 1/3 | 2/3 | 1.25M / 9k | 961k / 9k |
| `configure-git-webserver` | 1/3 | 0/3 | 886k / 14k | 292k / 6k |
| `constraints-scheduling` | 3/3 | 3/3 | 175k / 4k | 175k / 4k |
| `count-dataset-tokens` | 3/3 | 3/3 | 375k / 4k | 350k / 4k |
| `crack-7z-hash` | 0/3 | 0/3 | 106k / 0k | 141k / 1k |
| `custom-memory-heap-crash` | 3/3 | 3/3 | 527k / 7k | 443k / 6k |
| `db-wal-recovery` | 3/3 | 3/3 | 186k / 3k | 187k / 2k |
| `distribution-search` | 3/3 | 3/3 | 172k / 5k | 169k / 6k |
| **total** | **42/60** | **40/60** | 8.59M / 156k | 7.15M / 150k |

Both arms were refused by the model on `break-filter-js-from-html` and
`crack-7z-hash` (6 trials each) and hit the task time limit in
`caffe-cifar-10`. Claude Code retried dropped calls in one trial of
`build-cython-ext`, which it passed 3/3 anyway, and in one of
`configure-git-webserver`, which it failed in all three samples, the two
without retries included. The plan's weekly usage peaked at 81%: the guard is
checked before each task, so the task already running can cross 80%.

## Topics, Claude Code, jcode and Codex

Same 20 tasks, effort medium, 3 samples per task and arm, 2026.

| harness | model | run on | passed | input tokens | of which not cached | output tokens |
| --- | --- | --- | --- | --- | --- | --- |
| Topics | Sonnet 5.5 | 12-22 to 24 | **42/60** (70%) | 8.59M | 0.47M | 156k |
| Claude Code | Sonnet 5.5 | 12-22 to 24 | **40/60** (67%) | 7.15M | 0.86M | 150k |
| jcode 1.12.0 | Sonnet 5.5 | 12-30 to 31 | **41/60** (68%) | 8.65M | 0.60M | 161k |
| Codex 0.179.0 | `gpt-6.3-astra`, **another model** | 12-30 to 31 | **44/60** (73%) | 12.80M | 0.53M | 106k |

**On the same model Topics, jcode and Claude Code are even** (42, 41, 40 of 60:
one or two trials are noise). **Codex passed 44, but on a different model**, so
it does not rank the harnesses. Token counts are what each harness reports to
Harbor, and Codex's are not comparable across models.

The jcode and Codex arms ran a week after the other two, each alone, so the day
and the load of the serving plan are not the same. The three arms on Claude were
all refused by the model on `break-filter-js-from-html` and `crack-7z-hash`; Codex
was refused on the first only.

| task | Topics | Claude Code | jcode | Codex |
| --- | --- | --- | --- | --- |
| `adaptive-rejection-sampler` | 1/3 | 1/3 | 0/3 | 1/3 |
| `bn-fit-modify` | 3/3 | 3/3 | 3/3 | 3/3 |
| `break-filter-js-from-html` | 0/3 | 0/3 | 0/3 | 0/3 |
| `build-cython-ext` | 3/3 | 3/3 | 3/3 | 3/3 |
| `build-pmars` | 3/3 | 1/3 | 3/3 | 3/3 |
| `build-pov-ray` | 2/3 | 2/3 | 3/3 | 2/3 |
| `caffe-cifar-10` | 0/3 | 0/3 | 0/3 | 1/3 |
| `cancel-async-tasks` | 3/3 | 3/3 | 3/3 | 3/3 |
| `chess-best-move` | 1/3 | 1/3 | 0/3 | 3/3 |
| `circuit-fibsqrt` | 3/3 | 3/3 | 3/3 | 3/3 |
| `cobol-modernization` | 3/3 | 3/3 | 2/3 | 3/3 |
| `code-from-image` | 3/3 | 3/3 | 3/3 | 3/3 |
| `compile-compcert` | 1/3 | 2/3 | 3/3 | 3/3 |
| `configure-git-webserver` | 1/3 | 0/3 | 0/3 | 0/3 |
| `constraints-scheduling` | 3/3 | 3/3 | 3/3 | 3/3 |
| `count-dataset-tokens` | 3/3 | 3/3 | 3/3 | 3/3 |
| `crack-7z-hash` | 0/3 | 0/3 | 0/3 | 0/3 |
| `custom-memory-heap-crash` | 3/3 | 3/3 | 3/3 | 3/3 |
| `db-wal-recovery` | 3/3 | 3/3 | 3/3 | 1/3 |
| `distribution-search` | 3/3 | 3/3 | 3/3 | 3/3 |

Raw trials: `bench/results/terminal-bench-jcode-20261230.json`,
`bench/results/terminal-bench-codex-20261231.json`.

## What the model receives from a card, a chat and a channel

Read from the code on 2026-12-30, not measured on a live request. A channel turn
is a Topics chat that the channels service creates and writes to.

| what | card | chat | channel | meant to differ? |
| --- | --- | --- | --- | --- |
| own instructions | role prompt on the topic (`native/server-dispatcher/src/launch.rs:514`), full context on the first turn (`launch.rs:580`), lean on a resume (`resume.rs:585`) | the topic's prompt, full unless the request says lean (`native/server-app/src/wire/chat_api/turn.rs:444`) | the service's prompt on the topic (`services/channels/src/engine.rs:1393`) | yes, each has its own role |
| user rules, project `AGENTS.md`, chat list, goal hint | rules in; goal hint out under `bridge-only` (`native/server-prompt/src/context/assemble.rs:340`) | all in (`assemble.rs:346`) | the four left out (`engine.rs:782-784`) | yes, the reason is in the code comment |
| skills and memory index | in, when not lean (`assemble.rs:346-361`) | same | same: not in the list of left-out sources | same |
| Topics tools | narrow `dispatch` profile unless the board sets `mcp: inherit` (`launch.rs:522`, `native/server-mcp/src/catalog.rs:54-65`), and no external tool fleet (`native/server-native-agent/src/session/provider.rs:865`) | every tool | every tool; side chats get none (`engine.rs:898`); guests run the Claude Code CLI behind a wall hook (`engine.rs:2752-2756`) | card: yes (`openspec/specs/muse/spec.md:80-86`); guests: yes |
| effort | the board's setting, `medium` out of the box (`native/server-tasks/src/service/query.rs:414`); `auto` asks a classifier (`launch.rs:392-407`) | topic, then session default (`native/server-app/src/wire/chat_api/topics/ports.rs:627`), then the engine's fallback, `xhigh` (`native/server-native-agent/src/host/facts.rs:80-93`) | the channel config, `medium` out of the box (`engine.rs:76-77`) | **not shown to be meant**: a chat with no setting runs higher than a card or a channel |
| model | the card's or the board's, else picked per card (`launch.rs:392-410`) | topic, then session default, then the provider's | the channel config, `claude-sonnet-5-5` out of the box (`engine.rs:70-71`) | yes, each is configurable |

## Entering a public leaderboard

Checked on 2026-12-30 and 31. **Terminal-Bench cannot be entered today; SWE-bench
Lite and Full can, by pull request.**

- Terminal-Bench 2.0: the submission repository says `SUBMISSIONS CLOSED`
  ([README](https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard)).
- The current leaderboard is Terminal-Bench 4.1, and it accepts only runs made
  by the maintainers. The open issue
  [harbor-framework/terminal-bench#1507](https://github.com/harbor-framework/terminal-bench/issues/1507)
  says "currently only accepting submissions from runs we made ourselves" and
  only floats, for later, supported non-custom agents.
- SWE-bench Verified accepts only entries with a public paper or report and an
  author at an academic institution or established lab; Lite and Full are open to
  everyone ([registry](https://github.com/SWE-bench/experiments)). The newest
  folder under `evaluation/lite/` is dated 2025-09-11, the newest under
  `evaluation/test/` (Full) 2025-12-19.

### Entering SWE-bench Lite or Full

From the registry's README; none of these steps has been run here.

1. Write a SWE-bench runner for Topics: `bench/terminal-bench/` has none. One
   submitted patch per task, no web lookup of the solutions, no use of the test
   names or hints.
2. Grade the patches with the SWE-bench harness (Docker, or `sb-cli`).
3. Publish a **public** repository with `submission.yaml`, a `README.md` and one
   folder per task (`report.json`, `patch.diff`, trajectory). The trajectory must
   be written while the task runs; a task with no folder counts as failed.
4. From a clone of the registry: `uv sync`, then
   `uv run experiments check <repo> --split lite --entry evaluation/lite/<YYYYMMDD_name>`
   (`--split test` and `evaluation/test/` for Full).
5. Push the repository with the `_stats/` the check writes, then open a pull
   request to the registry with the entry folder.

Plan cost, a transposition and not a measure (no SWE-bench task has been run
here): at the terminal-bench ceiling below, 19 weekly points over 68 trials, one
attempt per task comes to **about 85% of one account's weekly quota for Lite
(300 tasks) and about 640% for Full (2294 tasks)**, more than six weeks.

### Terminal-Bench

What can be done without anyone's approval: run 4.1 ourselves and publish the
numbers, or `harbor upload` the job (private by default). The documented command
is `harbor run -d terminal-bench/terminal-bench@4.1.0 -a <agent> -m <model> -k 5`,
on a sandbox with GPUs ([how to run](https://www.tbench.ai/run)).

Plan cost, an estimate with wide margins: for the 89 tasks of 2.0 with 5 trials
each (445 trials), **at most about 125% of one account's weekly quota**. It comes
from the run of 2026-12-23, where the weekly figure rose 19 points over 68 trials
while other work was also spending that account. 4.1 is not estimated: its tasks
are longer and none has been run here.

## Where each number comes from

Four harnesses measure, and each one has a lever that makes it go visibly wrong.
A bench nobody can watch fail is decoration.

| harness | measures | the lever |
| --- | --- | --- |
| `scripts/bench/memory.ts` | resident memory of the whole tree, per topic and per agent, against a control arm of bare `claude` processes | `--ballast-mb 20` retains 20 MB per topic in the page: the slope moved from 0.3 MB (r2 0.091) to 20.4 MB (r2 0.999) |
| `scripts/bench/latency.ts` | boot, cold topic open, board paint at 50 / 200 / 500 cards | `--stall 120` burns 120 ms per boot frame and per pointerdown: every gesture noticed it, the smallest by +588 ms |
| `scripts/bench/streaming.ts` | what one streamed chunk costs, in a 6-message thread and in a 2000-message one | `--on2 0.3` makes frame parsing cost time proportional to transcript length: the ratio went from 1.11x to 2.77x and the run exited 1 |
| `scripts/bench/ai-latency.ts` | the legs of a turn this repo owns, from Enter to the token being readable | `--stall-send`, `--stall-deliver`, `--stall-accept` |

The six baselines in the last two sections belong to gates that already run in
CI (`check:ink`, `check:drag`, `check:scroll-fluidity`, `check:route-latency`,
`check:bundle`). This command reads them, never re-judges them: a gate that goes
red is that gate's business.

## What this suite does not measure, and why

- **Agent quality, only as a small pilot.** For the native engine the success
  rate depends on this repo too, and it is measured on 20 tasks of 89, outside
  this table: see "Topics against Claude Code on terminal-bench" above.
  Through the Claude Code and Codex CLIs a task benchmark would
  measure THEM, and would move when a model ships, not when this repo changes. There is no honest way to put it in a table
  whose other rows are milliseconds of our own paint path.
- **Anything needing another vendor's binary.** The only control arm is `claude`,
  because that is the CLI this machine has. Rows for CLIs this repo cannot launch
  would be numbers copied from someone else's README, and copying those is how a
  benchmark turns into an advert.
- **The shipped Tauri shell.** The memory and latency rows use Chromium
  (Playwright) as the renderer: the WKWebView shell's children are XPC services
  reparented to pid 1, and its window cannot be driven from a script on a private
  port. The totals are Chromium totals; the slope is the product's, and the JSON
  says so on every row.
- **Linux and Windows.** The Linux path reads `Pss` from
  `/proc/<pid>/smaps_rollup`, the same field jcode sums, and it is unit-tested,
  but it has never run: this box is macOS. A `Pss` number and a `phys_footprint`
  number are two different measurements and never share a column.
- **The board feed in bytes.** `tests/integration/board-payload-weight.test.ts`
  measures it, but as a gate: it asserts the invariants and a per-task ceiling on
  a 300-task fixture and never writes a number out. Its header records the
  figures from the live database (467 real roots); this suite cannot re-run those
  and does not republish them.

## The rules of the table

1. A number nobody has measured prints as **not measured**, with the reason next
   to it. Never a blank, never a zero. A measured `0` is a different thing and
   says so.
2. Every number carries the machine and the day it was taken on. Four of the
   older baselines never wrote a machine down: those rows say `not recorded`,
   which is a gap the footer counts, not a machine.
3. Units are named per row, and a section names its metric once
   (`phys_footprint` summed over the tree, ms, us per chunk, bytes). Two metrics
   never share a column.
4. A value that is a CONSTANT by construction is marked `const`. The 320 ms on
   the first open of a chat is `LIST_REVEAL_FLOOR_MS` in `MessageList.tsx`, a
   curtain held on purpose so nobody watches the virtualiser re-anchor. The
   runner reads it out of the source at collection time so the two cannot drift.
5. No comparison against another product unless this repo can re-run that
   measurement itself.

## Watching the collector refuse

The table has to be able to say no, or its green means nothing.

```
$ bun run bench --max-age-days 0
! THIS REPORT CANNOT BE TRUSTED:
  - open a topic, WARM: measured 1 day(s) ago (2026-08-14), older than the 0 day(s) asked for. Re-run: bun run check:ink
  - entry bundle, gzipped: measured 2 day(s) ago (2026-08-13), older than the 0 day(s) asked for. Re-run: bun run check:bundle
  ...
exit 1

$ bun run bench --root /tmp/fresh-checkout
0 numbers, of which 0 were taken on a machine nobody wrote down. 41 axes declared and not measured.
! NOTHING MEASURABLE:
  Not one harness left an artefact under /tmp/fresh-checkout. Exit 2, not 1: a table of gaps is not a
  benchmark, and printing it green would say the opposite of what happened.
exit 2

$ bun run bench --require-all      # on a checkout where only the memory harness has run
! THIS REPORT CANNOT BE TRUSTED:
  - latency: test-results/bench-latency.json is absent, and --require-all was asked for. Re-run: ...
exit 1
```

Two of the four harnesses write into `test-results/`, which is gitignored, so on
a fresh clone their rows print as **not measured** until you run them. That is
the honest state and not a bug: nobody else's laptop has taken those numbers.

The rules themselves are under test in `scripts/bench/report.test.ts`
(`bun test scripts/bench/report.test.ts`), including the ones that are easiest to
lose by accident: a gap that starts printing as `0`, a number that loses its
machine, a stale row that keeps being republished.
