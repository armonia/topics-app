# Topics

**A desktop workspace for the coding agents you already run** — editor, diff
viewer, terminal, browser and a task board, one topic at a time.

Agents run inside Topics instead of one process each, so
**[200 sessions answering at once fit in 162 MB of RAM](#numbers)**.

[![Download](https://img.shields.io/github/v/release/armonia/topics-app?label=download&style=for-the-badge)](https://github.com/armonia/topics-app/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-blue?style=for-the-badge)](LICENSE)
[![Platforms](https://img.shields.io/badge/macOS%20·%20Windows%20·%20Linux-lightgrey?style=for-the-badge)](https://github.com/armonia/topics-app/releases/latest)

![Topics: three topics, an agent answering](landing/public/img/readme-topics.jpg)

## What it does

**One topic per thing you are doing.** Each holds a chat, a file tree and code
editor, a Git view with diffs, a terminal and a browser. Switching topic
switches all of them at once, so you stop rebuilding context every time you
change subject.

**The browser is part of the tool, not a link that opens elsewhere.** It runs
inside the topic, an agent can drive it, and you watch the real DOM rather than
a video of it: text stays sharp and selectable, and it costs a fraction of a
pixel stream.

**Close the lid and come back.** Sessions survive a restart with their whole
scrollback, not just the last screen. Most embedded terminals lose everything
that scrolled past while you were away, which is exactly what you need when an
agent worked for twenty minutes without you.

**Go back to before it went wrong.** Long agent sessions rarely fail with an
error; they take a wrong turn that is obvious only later, after the conversation
has built on it. A checkpoint returns the session *and the working tree* to a
saved point, so undoing is not an argument with the agent about what it did.

![The board: two agents working, one waiting for review](landing/public/img/readme-board.jpg)

**Hand work to a board instead of babysitting it.** Describe a task, and an
agent picks it up with everything it needs: working directory, model, effort
level, and its own git worktree. Several agents can edit the same repository at
once because each has a real checkout on its own branch.

**Approving, landing and publishing are three buttons.** Accepting an agent's
work is not the same as merging it into main, which is not the same as pushing
it. Collapsing them into one is how code nobody read ends up on a remote.

**Your agents, your keys.** It drives the `claude-code` and `codex` CLIs you
already pay for, or talks to the APIs with your own key. No credential of ours
in the middle, no proxy: your prompts go straight to the model vendor.

## Install

Grab the [latest release](https://github.com/armonia/topics-app/releases/latest):
`.dmg` for macOS, `.exe` or `.msi` for Windows, `.deb` or `.rpm` for Linux.
Updates install on restart, after you confirm.

> **First launch on macOS.** Builds are not notarized yet, so macOS blocks them.
> Go to **System Settings → Privacy & Security → Open Anyway**. Once only.

## Free and paid

Topics runs a small server on your machine. Your topics live there, which is why
the app works with the network unplugged. Your phone on the same Wi-Fi can reach
it after a one-time six-character approval.

Getting in from *outside* your network needs a relay, and a relay is a machine
somebody has to run.

| Plan | What you get |
|---|---|
| **Free forever, no account** | Everything local, plus your home network. Unlimited topics, projects and agents. |
| **Subscription** | Reachability from anywhere, and seats for your team. |

The licence is verified offline, so a billing outage can never downgrade the
machine in front of you. An expired or unreadable token falls back to the full
free plan, never to a locked app.

<a id="numbers"></a>

## Numbers

A session is an array of messages, not a process:

| Sessions at once | All answered | Whole server | Wall clock |
|---|---|---|---|
| 8 | ✓ | | ~2 s |
| 64 | ✓ | | ~4 s |
| **200** | ✓ | **162 MB** | **5.6 s** |

At equal counts a CLI session costs 432 MB against 2.3 MB native: **190x**.

An IDE gives you one project per window, and the next window costs nearly as
much as the first. Same three repositories, same machine:

| | Each extra project |
|---|---|
| Cursor | +889 to +1039 MB |
| VS Code | +261 MB |
| **Topics** | **+0.07 MB** |

Empty, Topics is 164 MB on disk against 1.3 GB for Cursor. Loaded with 22
projects and ~1000 topics it sits at 619–745 MB.

Method, the runs that contradicted my earlier claims, and what none of this
proves: **[`bench/README.md`](bench/README.md)**.

## Privacy

Your conversations stay on your machine. No analytics, no crash reporting. The
paid relay is the one thing that routes traffic through our infrastructure, and
only if you turn it on — [PRIVACY.md](PRIVACY.md) has the detail.

Don't put Topics on the public internet. Behind Tailscale or a tunnel, add your
own authentication. Vulnerabilities: [SECURITY.md](SECURITY.md).

## For developers

<details>
<summary>Build from source</summary>

Requires [Bun](https://bun.sh/), Node.js 20+ and the
[Rust toolchain](https://rustup.rs/): chats on the built-in agent run their turns
in a Rust process (`native/turn-host`). On macOS and Linux the server builds it at
its first start (`bash scripts/ensure-turn-host.sh` does the same by hand). On
Windows, build it yourself with
`cargo build --release --manifest-path native/turn-host/Cargo.toml`. Without it
each of those turns fails in the chat and says why.

```bash
git clone https://github.com/armonia/topics-app.git
cd topics-app
bun install --frozen-lockfile
(cd client && bun install --frozen-lockfile)
bun run build:client                   # client → public/
bun run start                          # builds and starts the Rust server (needs rustup.rs), http://localhost:3333
```

`public/` is a build artefact and nothing rebuilds it on its own: after a change
under `client/src` you run the build again. While you are working on the client,
use `bun run dev:client` (Vite HMR) instead of rebuilding. Why it is not
watched: [`docs/build-watch-decision.md`](docs/build-watch-decision.md).

The desktop shell needs the [Rust toolchain](https://rustup.rs/) and embeds
`public/` at compile time, so build the client first:

```bash
cd desktop-tauri/src-tauri && cargo run   # dev
cd desktop-tauri && cargo tauri build     # installers
```

CI builds the official installers from `tauri-vX.Y.Z` tags. The pre-v2 Electron
shell lives on the `electron-archive` branch. Dev workflow:
[CONTRIBUTING.md](CONTRIBUTING.md).

</details>

<details>
<summary>Environment variables</summary>

Nothing here is required: provider, model and keys are in **Settings**, and
Settings wins over the environment. These exist for headless runs, CI and
containers. Copy `.env.example` to `.env`.

| Variable | Description | Default |
|---|---|---|
| `PORT` | Local server port | `3333` |
| `APP_DATA_DIR` | Where media, workspace and sessions live | `~/.topics` (or the legacy folder if present) |
| `SERVER_HOST` | `127.0.0.1` keeps the server on this machine only | all interfaces |
| `ANTHROPIC_API_KEY` | Only for the direct `claude` provider, not the CLI | — |
| `OPENAI_API_KEY` | Only for the direct `openai` provider | — |
| `ELEVENLABS_API_KEY` | Text-to-speech and Scribe v2 dictation | — |
| `MOONDREAM_API_KEY` | Browser vision grounding | — |
| `AI_PROVIDER` | Pins one provider | auto |
| `CLAUDE_MODEL` · `OPENAI_MODEL` | Model ids | — |
| `STT_PROVIDER` · `STT_LANGUAGE` | Dictation engine and language | `auto` |
| `TOPICS_REPLICA_STOP_COMMAND` · `TOPICS_REPLICA_START_COMMAND` | Shell commands that stop and start the replica (Litestream) of the DB around a primary switch. The stop goes through the service manager (`launchctl bootout`, `systemctl stop`), never a kill a supervisor undoes. Both empty = no replica managed | — |
| `TOPICS_REPLICA_RESTORE_COMMAND` · `TOPICS_REPLICA_AGE_SECRET` · `TOPICS_CLAIM_CHANNELS_COMMAND` | For `bun run primary claim` on a node, when the primary died without warning: the shell command that restores the latest replica to `$TOPICS_RESTORE_OUTPUT`, the secret-store name of the replica's age identity (handed to that command as `$TOPICS_REPLICA_AGE_IDENTITY`, in its environment only), and an optional command that brings the messaging service up from its latest pack. Restore empty = no claim. A primary that boots after a switch writes nothing until every paired node confirms it; when one is gone for good, end the wait from the banner in the app, `POST /api/machines/primary-hold/release` or `bun run primary release` | — |
| `TOPICS_QUIET` | `1` = quiet copy, for trials on a copy of a real DB: the server boots, serves the API and writes its own DB, and starts nothing outside itself (no resume of cut turns, chat wakes, dispatcher, scheduled cards, channels or notifications, replica, primary lease, relay or tunnel, node, GitHub or provider calls, and no cleanup outside its data dir: worktree GC, scratch and node-check checkouts, delivery and land-carry refs in the project repos, offload orphan rounds). The log lists each start it kept off (`[quiet] …`). Separately, with the primary lease configured, only the server holding it resumes cut turns | — |
| `TOPICS_QUIET_KEEP` | With `TOPICS_QUIET=1`: comma-separated fragments of a start's name (as printed in the `[quiet] …` lines) that stay ON, to profile a copy with the read-only polls alive. Never list a start that writes outside the copy | — |
| `TOPICS_ASSISTANT_AUTHOR_EMAILS` | Comma-separated author emails of AI assistants. The land re-signs a branch's commits with the repo identity when they are authored by one of these (same tree, no trailer); any other foreign author, a real person included, is still refused | `noreply@anthropic.com` |
| `TOPICS_RECURRENCE_WINDOW_DAYS` | Days a done or archived card stays the home of its recurring automation signal: the same fingerprint inside the window reopens that card with a «Ricomparso» comment instead of opening a new one. A request sent to the board API with a `fingerprint` and nothing the card has not already heard leaves it closed. `0` = a closed card is history | `7` |
| `TOPICS_CONTEXT_CEILING_TOKENS` | Context size above which a board card agent is compacted before its next turn (or told to hand long reads to a sub-agent). `0` = off | `300000` |
| `TOPICS_HEAVY_CHECK_PROBE` | Light contact command for the remote check (same `{cwd}` placeholder, no `{cmd}` needed): it only says whether the machine is reachable, exit 0 = yes. Use it when the queue command copies the whole checkout before running anything, which would never answer within the 30 s contact deadline. Empty = contact with the queue command itself | — |
| `TOPICS_HEAVY_CHECK_QUEUE` | Command template with `{cwd}` and `{cmd}` that runs a card's heavy checks (e2e, suites) on another machine. The external command owns host and credentials. A node silent for ~30 s or a failing contact runs the check locally; a check that fails on a node that answered stays failed. Empty = all local | — |
| `TOPICS_CARD_ATTEMPT_CAP` · `TOPICS_CARD_COST_CAP_USD` | Lifetime ceiling of a board card: launches, and dollars spent by its agents. Past either one the card is not launched again and goes to review with a question for a person; putting it back in Todo grants another full budget. `0` (launches) or empty (dollars) = off | `8` · off |
| `TOPICS_CLOUD_PACE_RELEASE_MINUTES` | Minutes a card pinned on the cloud may wait on the cloud's pace brake before it loses the machine and goes back to the queue for another one, with a note. `0` = at once | `10` |
| `TOPICS_COORDINATOR_FOLDERS` | Folders (comma-separated, absolute) whose sessions coordinate work for other projects. A sub-agent they launch spends the weekly budget of the project it works in, not theirs. Agent homes count already | — |
| `OFFLOAD_BIN` · `OFFLOAD_ARGS` | For `bun run test:touched`: the command that runs the selected tests on another machine (default `offload`, used only if found on the PATH; CI and `TOPICS_TEST_LOCAL=1` always run locally) and its whitespace-separated flags, which replace the default `--posix --cosa "i test toccati di Topics"`. Machines live in that command's own table, not in this repo | `offload` · `--posix …` |
| `REVIEW_PR_REPO` · `REVIEW_PR_WORKFLOW` | Repo whose new PRs get an automatic review, and the `revisione-pr` workflow file. Both empty = off | — |

**Picking the default provider.** With `AI_PROVIDER` unset your keys decide:
`ANTHROPIC_API_KEY` → `claude`, else `OPENAI_API_KEY` → `openai`, else
`claude`. That choice holds as long as it stays connected.

The order `claude-code` → `codex` → `muse` → `claude` → `openai` only picks
the *replacement* once the current default goes offline, so with an API key set
the CLIs above it never get a turn.

A pin beats connectivity. A pinned provider that is offline stays the target and
its chats never answer, which is deliberate: a pin is an instruction.

`STT_PROVIDER=auto` tries ElevenLabs Scribe v2 → OpenAI `gpt-transcribe` →
Deepgram Nova-3 → Groq Whisper turbo → local whisper.cpp, using whichever keys
you have.

</details>

## Legal

MIT licensed, provided "as is" without warranty of any kind.

Topics is an independent project by [Armonia](https://armonia.io), not
affiliated with or endorsed by Anthropic, OpenAI or ElevenLabs. It talks to
third-party services with keys you provide, under each provider's own terms. See
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

MIT © [Armonia](https://armonia.io)
