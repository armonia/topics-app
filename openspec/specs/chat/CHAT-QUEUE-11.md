### Requirement: CHAT-QUEUE-11 — «Send now» does not stop the running turn when that turn takes messages

`GET /api/chat/steer?sessionKey=` without `id` SHALL answer `{ accepting }`:
whether the turn running on the session takes messages (CHAT-QUEUE-08). While
it does, the queue SHALL offer «send now», which hands the waiting messages to
that turn with `steer: true` and stops nothing, and beside it «stop and send»,
which stops the turn and sends. While it does not, only «stop and send» SHALL be
offered. On a touch screen each of the two SHALL be a target 44 px tall, apart
from the other.

A message handed over and not read yet SHALL stay on screen saying it is read
after the running command, with «stop and send» beside it, and SHALL NOT be
edited, removed or sent a second time by the queue. While that command still
stands in the heavy line the bubble SHALL say it has not started. «Stop and
send» SHALL wait for the stopped turn to give the message back, however long its
command takes to die, and then send it. A slash command SHALL NOT be handed to
the turn: its bubble says it leaves when the turn ends. A row the turn read
SHALL NOT make the chat read as unanswered, on screen or in its standing.

#### Scenario: Handed to the running turn
- **GIVEN** a queued message and a running turn that takes messages
- **WHEN** the person presses «send now»
- **THEN** the message is posted with `steer: true` under its queue key and the turn is not stopped
- **AND** it leaves the queue once the turn has read it

#### Scenario: Refused by the server
- **GIVEN** a queued message
- **WHEN** the steered post is refused
- **THEN** the message is back in the queue, waiting

#### Scenario: Stopped while a command is slow to die
- **GIVEN** a handed message the turn never read
- **WHEN** «stop and send» stops a turn whose command takes seconds to end
- **THEN** the message is sent once it is given back

#### Scenario: A slash command
- **GIVEN** a queued message beginning with `/` and a turn that takes messages
- **WHEN** the queue is drawn
- **THEN** «send now» is not offered for it and its bubble says why

#### Scenario: Read by the turn, then answered
- **GIVEN** a steered message the turn read and answered
- **WHEN** the turn ends
- **THEN** the chat shows no «no answer» notice and its standing does not wait for an answer
