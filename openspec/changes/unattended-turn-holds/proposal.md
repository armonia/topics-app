## Why

SUBAGENT-33 stopped a woken turn from parking on `ask_user_question`, but the same
wait, with the turn open and every other agent's message answered 409
`stream_in_flight`, still came from three other places: a goal or hook nudge sent after
a woken turn (not marked), a CLI permission request (`approval_prompt`, a panel held up
to its two-hour TTL), and the confirmation before `send_mail` or a `google_call` write
(up to four hours of legs). The CLI runtime's own question already went through the
shared `ask-user` leg and was covered.

## What Changes

- A nudge inherits the mark of the turn it continues: `answersWakeRow` skips nudge rows
  when it looks for the row a turn answers, and the stream setup asks it for nudges too.
- The permission leg answers `cancelled` on an unattended turn, after rules and free mode.
- The outbound gate refuses a confirmation on an unattended turn before any hold, comment
  or panel: nothing is sent.

## Impact

`server/lib/chat-turn-origin.ts`, `server/lib/user-row-marks.ts`,
`server/routes/chat-stream-setup.ts`, `server/routes/permission.ts`,
`server/lib/outbound-gate.ts`, `server/routes/outbound.ts`. Test:
`server/routes/chat.unattended-holds.test.ts`.
