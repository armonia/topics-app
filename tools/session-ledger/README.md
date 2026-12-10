# session-ledger

No task lost between sessions and harnesses (macOS). One row per coding-agent session
(Claude Code, Codex, Muse, jcode), a skeleton of any session without tool output, a compact
handoff to continue it on another harness, and an automatic sweep: every session that died on a
quota limit or an API error becomes a "Resume" card on the Topics board of its repo.

Read-only on the session files. Standard library only (Python 3). Nothing leaves the machine
except the calls to your own local Topics server.

## Commands

```
python3 ledger.py scan --from 2026-10-01 [--to 2026-10-07T12:00] --out sessions.jsonl
python3 ledger.py skeleton SESSION_ID [--width 400]
python3 ledger.py handoff SESSION_ID
python3 ledger.py sweep [--days 3] [--dry-run]
python3 ledger.py check [--days 3]
python3 ledger.py unanswered [--hours 24] [--at 'YYYY-MM-DD HH:MM']
```

- `scan`: one JSON row per session ended in the window: harness, id, working directory, class
  (`work`, `worktree`, `agent`, `tmp`), first and last request, last answer, `end_reason`
  (`ok`, `limit`, `error`, `interrupted`) and the command to resume it.
- `skeleton`: requests and answers in order, about 1/50 of the transcript.
- `handoff`: under about 2k tokens of context (first and last request, last answer, `git status`
  and recent commits) to continue the work on another harness.
- `sweep`: for each session dead on `limit` or `error` in the last N days, creates a card in
  `backlog` on the board of the repo it worked on (longest matching directory, else the repo most
  cited in the session, else the inbox board). `--dry-run` prints what it would do. The cards
  already created are remembered in `<state_dir>/carded.json`, so a session is carded once.
  Cards are created in `backlog` on purpose: without an explicit status Topics puts a card in
  `todo` and auto-dispatch starts an agent.
- `check`: exits 1 if a dead session has no live card, or a card is missing or duplicated.
- `unanswered`: see below. Exits 1 if some message is waiting, 2 if it is not configured.

`end_reason` is `interrupted` when you stopped the agent yourself (Ctrl-C, steering). Those are
never carded: it is almost always a choice, not a lost task.

## Configuration

`~/.topics/session-ledger/config.json`, or the file named by `SESSION_LEDGER_CONFIG`. The file is
optional and so is every key: a missing key keeps its default, a broken file means all defaults.

| Key | Default | Meaning |
|---|---|---|
| `state_dir` | `~/.topics/session-ledger/state` | Where `carded.json` lives. It holds board ids and card ids, keep it out of repositories. |
| `inbox_dir` | `~/.topics/session-ledger/inbox` | Fallback board for sessions that touched no repo with a board. Register it as a Topics project; never register your home directory (its path would join the file allowlist). |
| `session_dirs.claude` | `~/.claude/projects` | Claude Code transcripts (`*/<id>.jsonl`). |
| `session_dirs.codex` | `~/.codex/sessions` | Codex rollouts (`*/*/*/*.jsonl`). |
| `session_dirs.muse` | `~/.local/share/muse/sessions` | Muse sessions. |
| `session_dirs.jcode` | `~/.jcode/sessions` | jcode sessions. |
| `agent_dirs` | `[]` | Working directories of your own assistant agents. Sessions under them are class `agent` and never carded. |
| `topics.url` | `https://localhost:3333` | Local Topics server used by `sweep` and `check`. |
| `topics.ca_file` | `null` | CA certificate to trust when the server uses its own. |
| `unanswered.enabled` | `false` | Turns the unanswered-message detector on inside `sweep`. |
| `unanswered.db_path` | `null` | SQLite database of agent chat transcripts (below). |
| `unanswered.owner_sender_ids` | `[]` | Sender ids that count as you. Empty means any non-empty sender id with the owner flag. |
| `unanswered.meta_key` | `__meta` | Key of the sender metadata object inside each message. |
| `unanswered.silent_tokens` | `["NO_REPLY", "HEARTBEAT_OK"]` | Assistant texts that mean "said nothing". |
| `unanswered.grace_minutes` | `20` | How long a message may wait before it counts. |
| `unanswered.board_path` | `null` | Project path of the board for these cards; `null` means the inbox. |
| `unanswered.notify` | `true` | Also raise a macOS notification. |

Example:

```json
{
  "agent_dirs": ["~/assistant"],
  "topics": { "url": "https://localhost:3333", "ca_file": "~/.topics/ca-cert.pem" }
}
```

## Unanswered messages (optional)

A chat assistant that answers `NO_REPLY` to "are you there?" for eleven hours is a lost task too.
With `unanswered.enabled` the sweep reads a SQLite database with two tables:

- `session_windows(session_id, chat_type)`, direct chats have `chat_type = 'direct'`;
- `transcript_events(session_id, seq, event_json, created_at)`, `created_at` in milliseconds and
  `event_json` shaped as `{"message": {"role": "user" | "assistant", "content": ..., "<meta_key>":
  {"senderIsOwner": true, "senderId": "..."}}}`.

A message from the owner with no assistant text after it (silent tokens do not count) for more
than `grace_minutes` gets a card and a notification. A message without a sender id is test
traffic and never counts. A cron writing into the chat closes the wait: accepted limit.

## Schedule it (launchd)

`com.example.session-ledger-sweep.plist.example` runs `sweep` every 30 minutes (about 3 s of
scanning, no LLM). Replace `__PYTHON__`, `__LEDGER_PATH__` and `__HOME__`, create
`~/.topics/session-ledger`, copy it to `~/Library/LaunchAgents/` and bootstrap it as the comments in
the file say.

## Tests

```
cd tools/session-ledger
python3 -m pytest tests -q          # or: python3 -m unittest discover tests
```

All fixtures are synthetic and live in temporary directories; the tests never read the real home.
