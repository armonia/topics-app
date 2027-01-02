### Requirement: TIMEDOUT-01 - A turn that is being prepared is not a turn that timed out

While the native engine makes the checkout of a chat and reads its history, the turn SHALL count
as alive, for fifteen minutes at most: the silence of the first two minutes SHALL NOT write
«Response timed out» on its row. A Stop pressed meanwhile SHALL be kept, and the turn SHALL NOT
start afterwards.

#### Scenario: A checkout slower than two minutes
- **GIVEN** a message sent to a chat whose checkout is still being made
- **WHEN** the silence of the stream passes its grace window
- **THEN** the turn SHALL be extended, and SHALL answer once the checkout is ready

#### Scenario: Stop while the checkout is being made
- **GIVEN** the same chat
- **WHEN** the person presses Stop
- **THEN** no turn SHALL start, and the next message SHALL start one

#### Scenario: Another message before the checkout is ready
- **GIVEN** the same chat, stopped while its checkout is still being made
- **WHEN** the person writes another message
- **THEN** that message SHALL be answered: the Stop was for the one before

### Requirement: TIMEDOUT-02 - A stream whose row was closed by another leaves it as it is

A row SHALL keep the answer of the stream that closed it. Another stream still open on the same
row, as after a restart, SHALL leave at its next deadline: it writes nothing on the row and tells
the provider nothing.

#### Scenario: Two streams on one row
- **GIVEN** two streams on one row, and a provider that speaks only to the second
- **WHEN** the second ends with the whole answer, and the first reaches its deadline
- **THEN** the row SHALL still hold the whole answer, and no turn SHALL be stopped
