# Lifecycle Hooks

User-declared shell commands that run on named Topics events, from a single
user-level file. The point is the one thing a rule engine inside the app can
never be: a place to put YOUR rule between the agent and the repository without
modifying Topics.

## Why a file and not a setting

The competitors that have this ship it as a file (Claude Code, Cursor, and the
`hooks.json` of Codex), and a file is what makes it scriptable, diffable and
possible to write while the app is running. There is no UI, no database column
and no settings entry: the configuration is one JSON file, and the reason a
refusal gives travels on channels the chat already draws.

The file is USER level only. A per-project `hooks.json` read from a checkout
would mean that cloning a repository is enough to run commands on the host, and
the trust prompt that would make that safe does not exist here. The payload
carries `cwd`, so a script that wants to behave differently per project decides
by itself.

## What it is NOT

The hook does not replace the permission verdict (RT-07): it runs AFTER
`decide()` has said yes, so it can only take away, never grant. It covers the
native runtime alone; the CLI providers (claude-code, codex, acp) carry their
own hook systems and are left to them. It is unrelated to the INCOMING hooks of
`server/routes/claude-hooks.ts` (CCS-02), from which it borrows only the field
names of the payload.

### Requirement: HOOKS-01 — Closed vocabulary, tolerant configuration, boot never blocked

The system SHALL read hook declarations from a single user-level file
`hooks.json` under the Topics home directory, and SHALL recognise exactly SEVEN
event names: `pre-tool`, `post-tool`, `session-start`, `turn-end`, `task-deliver`,
`worktree-create`, `node-run`. An
entry naming any other event SHALL be discarded with a named warning, and the
vocabulary SHALL be closed the way the control-tool vocabulary is closed
(CTRLTOOL-01): unknown means dropped, never guessed.

Each entry SHALL declare a shell command (`cmd`), MAY declare an optional
`timeoutMs`, and for `pre-tool` MAY declare an optional `tool` filter that
restricts the hook to one tool name. The command SHALL receive the event
payload as JSON on stdin, with the field names of the incoming hook payload
(CCS-02): `hook_event_name`, `session_id`, `cwd`, and per event `tool_name`,
`tool_input`.

A file that is absent, unreadable, not valid JSON, or not shaped as expected
SHALL mean NO HOOKS, never a failed boot: the system SHALL log one warning and
carry on. The file SHALL be re-read at every event, so that editing it takes
effect without restarting the server.

#### Scenario: A malformed file means no hooks and one warning
- **GIVEN** the user's `hooks.json` contains text that is not valid JSON
- **WHEN** the system loads the configuration
- **THEN** the parse SHALL yield zero hooks and exactly one warning
- **AND** the server SHALL start and every event SHALL proceed as if no hook existed

#### Scenario: An unknown event name is dropped and named
- **GIVEN** a configuration declaring an entry on `bogus-event`
- **WHEN** the configuration is parsed
- **THEN** that entry SHALL be discarded
- **AND** a warning SHALL name the rejected event so the author can see the typo
- **AND** the entries on the known events in the same file SHALL still load

#### Scenario: The tool filter narrows a pre-tool hook
- **GIVEN** a `pre-tool` hook declared with `tool: "bash"`
- **WHEN** the runtime is about to run a tool whose name is not `bash`
- **THEN** the hook SHALL NOT be executed

### Requirement: HOOKS-02 — A non-zero exit blocks the action, and its stderr is the reason

A hook that exits non-zero SHALL block the action it was attached to, and the
text the command wrote on stderr SHALL be the reason the human and the agent
read. Each event SHALL carry that reason on the channel its surface already
has:

- `pre-tool` SHALL block the tool call in the native runtime and SHALL return
  the reason as a tool result marked as an error, exactly as a denied
  permission does. The tool SHALL NOT run.
- `worktree-create` SHALL refuse the creation BEFORE any row is persisted, so
  that a refusal leaves no pending worktree behind (WORKTREE-01).
- `task-deliver` SHALL refuse the move to `review` with HTTP 409 and a code of
  its own, as the twin of the existing delivery refusals (KANBAN-05).
- `turn-end` SHALL NEVER block: the turn is already over. Its reason SHALL be
  appended to the conversation as an assistant line so it is read in chat.

A hook that exits zero SHALL be silent and SHALL change nothing, with the one
exception of HOOKS-04 (a `turn-end` hook that asks on stdout for one more
turn).

#### Scenario: A hook refuses bash and the message is read in chat
- **GIVEN** a `pre-tool` hook on `bash` that writes a message on stderr and exits 1
- **WHEN** the native runtime is about to execute a `bash` tool call
- **THEN** the command SHALL NOT be executed
- **AND** the tool result SHALL carry the hook's stderr and SHALL be marked as an error

#### Scenario: The offload guard holds a whole round of gates like a type-check
- **GIVEN** the reference offload guard (`scripts/offload-guard-hook.ts`) on `pre-tool`
- **WHEN** an agent runs `bun run gates:deliver` or `bun run gates:fast`
- **THEN** above the load ceiling it SHALL be refused, and below it SHALL pass with the advice to lower its priority
- **AND** a single light check such as `check:gates-orfani` SHALL pass

#### Scenario: A refused worktree leaves no row
- **GIVEN** a `worktree-create` hook that exits non-zero
- **WHEN** a worktree creation is requested
- **THEN** the creation SHALL be refused with the hook's reason
- **AND** no worktree row SHALL have been persisted, not even in `pending`

#### Scenario: A refused delivery answers 409
- **GIVEN** a `task-deliver` hook that exits non-zero
- **WHEN** an agent moves its task to `review`
- **THEN** the request SHALL be refused with HTTP 409 and a distinct code
- **AND** the response SHALL carry the hook's reason so the agent can act on it

### Requirement: HOOKS-03 — Every hook has a ceiling, and the ceiling is not a veto

Every hook SHALL run under a time limit: `timeoutMs` when declared, a default
of 10 seconds otherwise, and never more than 60 seconds. When the limit
elapses the system SHALL kill the whole process tree of the hook, not the shell
alone.

The answer SHALL be produced by the timer itself, after a grace period, EVEN IF
no exit event ever arrives: killing is a request, not a guarantee, and a runner
that waits for the death it asked for hands a turn to any command that ignores
the signal.

A hook stopped by its ceiling SHALL NOT count as a refusal: the action
proceeds, and the system SHALL log one warning. A veto is something a command
said, and a command that ran out of time said nothing.

#### Scenario: A slow hook does not hold the turn past its ceiling
- **GIVEN** a hook whose command sleeps far longer than its `timeoutMs`
- **WHEN** the event fires
- **THEN** the runner SHALL answer within a small multiple of `timeoutMs`, not of the sleep
- **AND** the answer SHALL be "not blocked"

#### Scenario: A hook that cannot be started is not a refusal
- **GIVEN** a hook whose command cannot be spawned at all
- **WHEN** the event fires
- **THEN** the action SHALL proceed
- **AND** the failure SHALL be logged, never turned into a block

### Requirement: HOOKS-04 — A turn-end hook can ask the agent to carry on

A `turn-end` hook that exits zero and prints on stdout exactly one JSON object
with `"decision": "block"` and a non-empty string `"reason"` SHALL make the
system send `reason` to the same chat as the next turn, so the agent continues
with its whole context and tools (the contract of Claude Code's Stop hook).
Anything else on stdout SHALL keep the behaviour of HOOKS-02; a non-zero exit
SHALL keep writing its stderr in the chat; any other event SHALL ignore the
request. When several `turn-end` hooks are declared, every one of them SHALL run
and what they ask SHALL go as ONE turn, the texts joined in declaration order;
the row SHALL be marked `endOfWork` when one of the hooks that asked declares
it. A non-zero exit before any request SHALL stop the chain; after a request it
SHALL be logged and what was asked SHALL still be sent.

The continuation SHALL go through the chat route, the same door the goal loop
uses, never through a second path to the provider. Its row SHALL be a `user`
row marked with a `hook-nudge` block carrying the consecutive attempt, so the
transcript draws one compact service line and never shows the person saying
it; the row SHALL count as the machine's everywhere a `goal-nudge` does
(prompt numbering, sidebar preview, person usage, board column).

The block SHALL also name the hook that asked (the file its command runs) and
carry `endOfWork` when that entry declares `"endOfWork": true`: the turn it asks
for closes the work, and it is the only one the automatic archive takes for it
(TOPIC-DONE-01). The field SHALL default to false, SHALL be ignored with a
warning on any other event, and no hook SHALL be recognised by its name or text.

The payload of `turn-end` SHALL carry `stop_hook_active`, true when a chain of
hook continuations is already running in the session. The system SHALL honour
at most 3 hook continuations per round, counted on the stored rows (the count
survives a restart), and SHALL NOT send a request past that: it logs it and
keeps it owed. A round
opens with the last row the person typed or the last new event from outside the
chat: another chat's message, a wake (a command's end, a card's outcome, a mail
wait, a scheduled job) or a sub-agent's result. Goal loop continuations,
resumes (a resent copy of an event included) and the board's own envelopes
SHALL NOT open a round: they neither count nor reset it. Since a continued
turn can itself cause the next outside event, the system SHALL also honour at
most 10 hook continuations since the last row the person typed (relayed by a
channel or steered in included): past that no outside event SHALL open a round,
`stop_hook_active` SHALL stay true and only the person opens one again. It
SHALL NOT continue, and SHALL log why:
- a turn that did not end on its own (stopped, failed, discarded) or that left
  a question waiting on the person;
- a turn that is no longer the chat's last row when the hook answers (machine
  notices written after it, such as a goal's stop line, do not count);
- a native sub-agent's chat (its parent drives it);
- a turn end for which the goal loop really bought a turn (continuation or
  tool-budget resume): one turn per turn end, the goal loop decides first and
  the hook's request waits for its outcome. A goal met, capped or stalled
  leaves that end to the hook.
A refusal of the route (a 409: another turn holds the session) SHALL mean not
sent, logged. A request not sent because the chat moved on, because the goal
loop bought the turn, because the route refused it, because a ceiling was
reached, or because it was dropped while it waited for room on the machine
SHALL stay owed to the chat and SHALL be sent at the first turn end where the
brakes allow it, saying it comes from an earlier turn, whether or not a hook
asks there. What is owed SHALL be kept hook by hook: only when the same hook
asks again, or a new request already says the same words, SHALL the owed one
give way and the log SHALL say why. What is owed lives in memory: a
restart forgets it. No failure of the continuation SHALL touch the turn that ended.
A `hook-nudge` mark SHALL travel to a resent copy of its row (Retry, resume)
only while nobody answered that row, never onto a message the person typed
with the same words after an answer.

#### Scenario: Only the declared hook closes the work
- **GIVEN** two `turn-end` hooks, one with `"endOfWork": true`
- **WHEN** each asks for one more turn in its own chat
- **THEN** both rows SHALL name their hook and only the declared one's SHALL carry `endOfWork`

#### Scenario: A hook asks to continue and the chat gets one marked turn
- **GIVEN** a `turn-end` hook that exits 0 printing `{"decision":"block","reason":"run the retrospective"}`
- **WHEN** a native turn ends on its own
- **THEN** exactly one `user` row with content `run the retrospective` and the block `hook-nudge` (attempt 1) SHALL be written through the chat route
- **AND** the next turn's hook payload SHALL carry `stop_hook_active: true`

#### Scenario: A request dropped because the chat moved on arrives at the next turn end
- **GIVEN** a `turn-end` hook that asks once and answers after a newer turn has started
- **WHEN** that newer turn ends on its own
- **THEN** the request SHALL be sent then, saying it comes from an earlier turn

#### Scenario: A request that yielded to the goal loop arrives after the goal's turn
- **GIVEN** a `turn-end` hook that asks once on an end the goal loop continues
- **WHEN** the goal's turn ends and the goal is met
- **THEN** the request SHALL be sent then

#### Scenario: An owed request gives way to a newer one of the same hook
- **GIVEN** an owed request of a hook
- **WHEN** the same hook asks again at the next turn end
- **THEN** only the new request SHALL be sent and the log SHALL say why

#### Scenario: Two hooks ask at the same turn end
- **GIVEN** two `turn-end` hooks that both ask to continue
- **WHEN** a turn ends on its own
- **THEN** both SHALL run and one row SHALL carry both texts

#### Scenario: A hook that asks again replaces only its own owed request
- **GIVEN** owed requests of two hooks
- **WHEN** one of them asks again
- **THEN** the turn SHALL carry the other's owed text and the new one

#### Scenario: An outside event opens a new round
- **GIVEN** a chat with one hook continuation after the person's message
- **WHEN** the chat is then woken by a sub-agent's result
- **THEN** the hook chain SHALL count 0 and the next payload SHALL carry `stop_hook_active: false`

#### Scenario: A goal nudge does not open a new round
- **GIVEN** a chat with one hook continuation after the person's message
- **WHEN** the goal loop then sends a continuation
- **THEN** the hook chain SHALL still count 1

#### Scenario: Outside events cannot keep a hook going for ever
- **GIVEN** a `turn-end` hook that asks at every turn and a sub-agent's result after each continuation
- **WHEN** the two alternate 12 times after the person's message
- **THEN** 10 hook continuations SHALL be written and no more
- **AND** the person's next message SHALL open a new round

#### Scenario: A hook that always asks stops at the ceiling
- **GIVEN** a `turn-end` hook that asks to continue at every turn
- **WHEN** three hook continuations have run in a row
- **THEN** the fourth request SHALL NOT be sent, the log SHALL say so, and no fourth row SHALL be written
- **AND** it SHALL be sent at the first turn end after the person writes again

### Requirement: HOOKS-05 — A pre-tool hook can rewrite the tool's input
A `pre-tool` hook that exits 0 printing one JSON object with
`hookSpecificOutput.updatedInput` (an object) SHALL make the tool run with that
input, and the next `pre-tool` hook SHALL read it as `tool_input`. Topics SHALL
run `pre-tool` hooks with `TOPICS_HOOK_REWRITE=1` in their environment. Any
other stdout SHALL leave the input unchanged. The permission verdict SHALL be
taken on the original input.

#### Scenario: The offload guard puts the browser preload in front of a node command
- **GIVEN** a `pre-tool` hook that prints `{"hookSpecificOutput":{"updatedInput":{"command":"export NODE_OPTIONS=--require=/p.cjs\nnode shot.mjs"}}}`
- **WHEN** a native agent runs `bash` with `node shot.mjs`
- **THEN** the command executed SHALL be the rewritten one

### Requirement: HOOKS-06 — post-tool and session-start can add context, and are off until declared
A `post-tool` hook (after a native tool ran) and a `session-start` hook (first
turn of a session) that exit 0 printing one JSON object with
`hookSpecificOutput.additionalContext` SHALL hand that text to the model:
appended to the tool result, or to the first message of the session. Neither
SHALL be able to veto: a non-zero exit SHALL only leave a warning. `tool` MAY
filter `post-tool`, with several names joined by `|`. With no such entry in
`hooks.json` nothing SHALL run. Two reference scripts ship in `scripts/hooks/`
(`session-neighbours.ts`, `delegate-guard.ts`); neither is enabled by default.

#### Scenario: The delegate reminder reaches the model through post-tool
- **GIVEN** a `post-tool` hook on `Agent|Task|Workflow` running `delegate-guard.ts`
- **WHEN** the agent spawns a generic sub-agent
- **THEN** the runner SHALL return an `additionalContext` naming the delegate type

#### Scenario: Session neighbours reach a new session through session-start
- **GIVEN** a `session-start` hook running `session-neighbours.ts` and another recent session in the same repo
- **WHEN** a session starts
- **THEN** the runner SHALL return an `additionalContext` listing that session

### Requirement: HOOKS-07 — A jcode final report that says "you can close it" while naming an open item is fed back to the model
jcode's `turn_end` is an observer and cannot block, so the close-claim hook
(`scripts/close-claim-guard-hook.ts`) SHALL store a warning for the session when
the final text (`JCODE_HOOK_LAST_ASSISTANT_TEXT`, else `JCODE_HOOK_PAYLOAD`)
contains a close claim and a named wait or unproven item, and SHALL print it once
on `post_tool_feedback` so it reaches the model on its next tool call. A report
that says "do not close it", or names nothing open, SHALL leave nothing.

#### Scenario: A close claim with a named wait is fed back once
- **GIVEN** a `turn_end` whose text says a card is "non atterrata" and ends with "Puoi chiuderla"
- **WHEN** the next `post_tool_feedback` event of that session runs
- **THEN** its stdout SHALL carry the warning, and a second event SHALL print nothing
