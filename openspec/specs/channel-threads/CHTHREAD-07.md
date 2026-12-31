### Requirement: CHTHREAD-07 — A finished thread is closed by itself

Born from the 30/12 report ("you have many threads open"): nobody closed the
threads of finished work, so they piled up in the sidebar. The service closes
its own after a silence, through the same queue as a close asked on request
(CHTHREAD-06), and writes nothing in the thread.

The silence is counted from the newest of the last message of the thread and
the last time it was archived or reopened. The limits are `closeIdleHours`
(24) and `closeWaitingHours` (168) of the `statusDots` configuration; 0 turns
that limit off.

#### Scenario: A finished thread is closed after a day of silence
<!-- @covers CHTHREAD-07 -->
- **GIVEN** a thread opened by one of the service's bots, with nothing at work, no job to come, no pause asked for and no question or promise open
- **WHEN** it has been silent for 24 hours
- **THEN** it SHALL be queued for closing and the service log SHALL name it with its hours of silence

#### Scenario: A thread that waits for someone is held for a week
<!-- @covers CHTHREAD-07 -->
- **GIVEN** a thread whose last answer asks something, whose last message is a person's, or with an open promise
- **WHEN** it has been silent for 25 hours
- **THEN** it SHALL stay open
- **AND** it SHALL be queued for closing after 168 hours

#### Scenario: A thread of a person or still in use is never closed
<!-- @covers CHTHREAD-07 -->
- **GIVEN** a thread opened by a person, paused on purpose, with a job to come or at work
- **WHEN** any amount of time passes in silence
- **THEN** it SHALL NOT be queued for closing

#### Scenario: A sign of life seen only now keeps it open
<!-- @covers CHTHREAD-07 -->
- **GIVEN** a thread reopened by hand with no message, or one whose cached copy predates a new message
- **WHEN** the round looks at it
- **THEN** it SHALL decide on a fresh copy and SHALL NOT close it

#### Scenario: A backlog is closed a few at a time
<!-- @covers CHTHREAD-07 -->
- **GIVEN** more than three finished threads
- **WHEN** a round runs
- **THEN** no more than three SHALL wait in the closing queue at once

#### Scenario: A thread closed for silence is used again
<!-- @covers CHTHREAD-07 -->
- **GIVEN** a thread closed by the service after a silence, not on request
- **WHEN** the same work writes again
- **THEN** the message SHALL go into that thread, which reopens, loses its ✅ and starts a new count of the silence
- **AND** a thread closed on request SHALL stay final (CHTHREAD-06)

#### Scenario: A message after the close was queued wins
<!-- @covers CHTHREAD-07 -->
- **GIVEN** a thread queued for closing after a silence
- **WHEN** someone writes in it before it is archived
- **THEN** it SHALL stay open
