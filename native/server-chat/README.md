# server-chat

Turns, messages and resume of the chat: the `chat` entry of
`openspec/changes/server-on-rust/ownership.json` (99 files, 16583 lines of
TypeScript) translated to Rust. A library with no transport and no routes;
nothing runs until someone wires it.

`src/api.rs` is the public surface, `src/ports/` what it needs from other crates.
A file `a-b.ts` is the module `a_b` (with `shared_` for `shared/`), in one of
`src/turn`, `src/resume`, `src/external`, `src/checks`.

```
cargo build --release --manifest-path native/server-chat/Cargo.toml
cargo test --manifest-path native/server-chat/Cargo.toml
bun test ./native/server-chat/parity/
```

## What is not (entirely) here

94 files are ported (some with timers or neighbours behind a port), 3 in part,
2 left, none found dead.

| file | state | why |
| --- | --- | --- |
| `server/boot/headless-turns.ts` | part | arming the stall watch, the judge call and `isToolRunning` belong to `StallWatch`, written by whoever wires |
| `shared/open-questions.ts` | part | `joinOpenQuestionParts` and the socket type are the client's |
| `shared/permission-decision.ts` | part | labels, `PERMISSION_CHOICES`, `summarizeToolInput` are the client's |
| `shared/parked-question.ts` | left | only the client imports it |
| `server/lib/external-sessions-worker.ts` | left | only moves a scan to a Bun `Worker`; a thread does it here |

Also left in Bun: the census worker functions of `external-sessions.ts`
(`server.ts` calls its selftest), `chatFind`/`mergeLiveHits` (client),
`sendBrowserWsMessage` (a JSON send), test-only resets.

Timers and process singletons are the caller's: stale tick (and
`onStaleTickChange`), `startTopicsCheck`/`startTopicsCheckDaily` with their one
run at a time, `getSessionConsumption`, the turn deadline.

## Before wiring

- `side_question` deletes a throwaway topic from **every** table. The writer
  that refuses tables Rust does not own will refuse it: give it to Bun, or
  decide the owner first.
- Other tables written: `messages`, `task_comments`, `open_questions`,
  `chat_forks`, `chat_tool_limits`, `chat_move_grants`, `ui_state`
  (`topic-browser:*` keys), `global_orchestrator_sessions`,
  `topics_check_samples`, `topics_check_daily`. `tasks`, `projects` and
  `resend_counts` go through ports.
- The persist throttle must write what it holds before the database closes
  (`onBeforeDatabaseClose` in Bun), or the last window of text is lost.
- `block-persist-throttle.ts` and `routes/reattachMerge.ts` are in no entry of
  `ownership.json` and are ports here. Parity fakes the throttle and does **not**
  prove the reattach merge.
- `ResumeHost::send` must keep reading the response body even if its receiver is
  dropped, or the turn dies. `resume_interrupted_turns` blocks.
- `chat_turn_origin::ChatOrigin` and `turn_gate::TurnOrigin` are two types.

## Bun defects, reproduced

- `steerLeftByHost` called twice with the same orphan message sends it twice.
- `noteSteerMessage` adds `messageId` to a `failed` message too.
- If the forced write inside `stop()` fails, the writer stays armed.
- The stale sweeper's notice says "3 minutes" also when it closes for `frozen`
  (10) or `hung` (30).
- `questionToProse` expands `$&`, `$$`, ``$` `` and `$'` found in the question.
- The 600 unit cut of a question can split an emoji.
- In a fork, a `null` line of the transcript throws; `transcript-fork` counts
  its offset on decoded text; `claudeTranscriptCandidates("")` resolves the
  working directory of the process.
- The daily cap of investigations counts the UTC day, the daily reading the
  local one.
- A project name is cut at `/` only, so a Windows path stays whole.
- `TOPICS_MCP_OUTPUT_TOKENS=12abc` reads 12.

## Where Rust differs from Bun

- A lone UTF-16 surrogate in stored JSON is read by `JSON.parse` and refused by
  `serde_json`: such a row is left untouched, and its chat is not resumed.
- A date without a zone is read as UTC (JavaScript: local time).
- A title cut at 80 units drops a half surrogate pair.
- The checkout sweep orders names alphabetically (Bun: `readdir` order), so with
  the cap per run the removed set can differ.
- Outside Unix the transcript keeper compares size and mtime only.
