### Requirement: THREAD-08 — A card waiting on an unanswered question says so once

A card left in progress on a question its person has not answered SHALL NOT be resumed, and SHALL carry exactly one service note saying it is waiting for that answer, however many reconcile passes find it there and however far apart they run. The note SHALL NOT claim a server restart, because the periodic pass reaches the card as well as the boot. A note written with the earlier wording, which did claim one, SHALL be replaced too, so copies already piled in a thread collapse into the single current row. A human rejection the agent has not read SHALL still resume the card.

#### Scenario: boots and polls on an open question
- **GIVEN** a card in progress whose session holds an unanswered question, with several old-wording notes in its thread
- **WHEN** three boots and three periodic passes run, 35 minutes apart
- **THEN** the thread SHALL hold one waiting note, which does not mention a restart
- **AND** the card SHALL stay in progress

> Tests: `server/services/task-dispatcher-held-resume-quiet.test.ts`, `native/server-dispatcher/src/restart_test.rs`, `native/server-app/src/wire/dispatcher/host_ports/tests.rs`.
