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

#### Scenario: The answer to a Stop
- **GIVEN** a chat with a turn at work
- **WHEN** the route of the Stop answers
- **THEN** the provider SHALL have been told already, so that a message sent next is not stopped by it

### Requirement: TIMEDOUT-02 - A stream whose row was closed by another leaves it as it is

A row SHALL keep the answer of the stream that closed it. Another stream still open on the same
row, as after a restart, SHALL leave at its next deadline: it writes nothing on the row and tells
the provider nothing.

#### Scenario: Two streams on one row
- **GIVEN** two streams on one row, and a provider that speaks only to the second
- **WHEN** the second ends with the whole answer, and the first reaches its deadline
- **THEN** the row SHALL still hold the whole answer, and no turn SHALL be stopped

### Requirement: TIMEDOUT-03 - A turn this server follows is not picked up a second time

A request to pick a turn up again SHALL be refused while a stream of this server follows, or is
opening, a turn of that chat. Who asked, the dispatcher of a card as the boot, SHALL wait for
that turn and read its real end: it SHALL NOT count an attempt nor send the turn again. A turn
whose stream is gone with no end written is read from its row, and only `done` is a good end.
While it waits, the silence of that turn SHALL be judged as that of a turn of its own. A turn the CLI
opens by itself SHALL hold the chat too until its stream is there to see.

#### Scenario: A command's wake and the dispatcher after a restart
- **GIVEN** a card at work whose chat was opened again by the wake of a finished command
- **WHEN** the dispatcher goes to pick up the turn the restart left running
- **THEN** the provider SHALL be asked nothing, and the dispatcher SHALL end with the end of that turn

#### Scenario: The followed turn is stuck
- **GIVEN** a dispatcher that waits for a turn a wake opened, whose process is alive
- **WHEN** the turn writes nothing for the idle time of the card, and the judge finds it stuck
- **THEN** the turn SHALL be stopped, and the dispatcher SHALL end with a stall

### Requirement: TIMEDOUT-04 - A turn that never started did not end well

When the provider refuses a message, or the turn fails before it starts, its end SHALL be written as
any other, with its cause: who opened it SHALL NOT read a normal end. An end written already, such as
the Stop of a person, SHALL stay as it is.

#### Scenario: A card whose turn cannot start
- **GIVEN** a card whose provider refuses the message
- **WHEN** the dispatcher reads how the turn ended
- **THEN** it SHALL read an error with its cause, and the card SHALL NOT count as delivered
