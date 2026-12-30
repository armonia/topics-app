### Requirement: THREAD-09 — A card held by the dispatch switch says so in one row

A card in progress whose session is kept because dispatch is off SHALL carry at most one service note saying so, however many times the server restarts while the switch stays off. "Said once" held in memory is not enough, because a restart forgets it: the note SHALL take a slot in the thread. The card SHALL NOT be resumed while the switch is off.

#### Scenario: restarts with the switch off
- **GIVEN** a card in progress with a resumable session and dispatch off
- **WHEN** the server restarts three times, 35 minutes apart
- **THEN** the thread SHALL hold one dispatch-off note
- **AND** no turn SHALL start

> Tests: `server/services/task-dispatcher-held-resume-quiet.test.ts`, `native/server-dispatcher/src/restart_test.rs`.
