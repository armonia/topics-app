### Requirement: CHTHREAD-06 — A thread closed on request stays closed

Discord reopens an archived thread as soon as a message lands in it. Born from
20/12, when the «Chiuso.» written one second after `thread chiudi` reopened the
thread, and from 26/12, when an automatic notice reopened it again.

#### Scenario: A close asked during a turn happens after the answer
<!-- @covers CHTHREAD-06 -->
- **GIVEN** a turn at work in a Discord thread
- **WHEN** it runs `thread chiudi` and then writes its answer
- **THEN** the answer SHALL be delivered before the thread is archived
- **AND** the thread SHALL stay archived after the delivery

#### Scenario: An automatic message does not reopen a closed thread
<!-- @covers CHTHREAD-06 -->
- **GIVEN** a thread closed on request and still archived
- **WHEN** the service posts a message in it
- **THEN** the message SHALL be delivered and the thread archived again
- **AND** a thread a person has written in since SHALL be left open
