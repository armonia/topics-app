### Requirement: CHAT-QUEUE-10 — The messages waiting for a chat go in one turn, each once

The messages waiting for a chat (held until idle, not read by the running turn,
held under the machine ceiling) SHALL enter the chat's next turn together: one
row each, in order of arrival, and one request to the model. A turn SHALL NOT
start over another one of the same chat: from the gate to the registered stream
the chat is taken. A 202 means the message was taken: sent again while it waits
(same `clientMessageId`, or the same sender and text when there is none) it
SHALL get the same id and no second row. A message that asked for another model
or provider waits for its own turn, and a command, an answer to a question, a
scheduled job and a turn-end nudge are never carried by another turn.

A message answered with 202 as waiting SHALL survive a restart of the server.
A turn that takes waiting messages holds them until the model speaks: if the
server stops, or the turn is refused or fails before that, the next turn SHALL
carry all of them again, on the rows already written. A turn the person stops
does not send them again. A steered message the turn had not read when the person
pressed Stop is not one the turn holds: it stays in line for the next turn
(CHAT-QUEUE-08). The resume of a turn cut by a restart SHALL send the
person's message on its own row, never on a copy. Two messages with the same
words and different keys are two messages.

#### Scenario: ten messages on a busy chat
- **GIVEN** a chat with a turn running
- **WHEN** ten messages arrive with `deliverWhenIdle: true`
- **THEN** when it ends one turn starts, with ten user rows and one request to the model

#### Scenario: the same message sent again
- **GIVEN** a message waiting for its turn
- **WHEN** it is sent again under the same key
- **THEN** the answer is 202 with the same id

#### Scenario: the server is killed before the model answers
- **GIVEN** ten waiting messages
- **WHEN** the server is killed before the send, after their rows are written, or before the first piece of the answer
- **THEN** after the restart the model reads all ten and the chat holds ten rows, not one less and not one more

#### Scenario: a turn cut by the restart
- **GIVEN** a message with a key whose answer was cut by the restart
- **WHEN** the server resumes it
- **THEN** the chat holds one row of the person

A message the project pause or the machine ceiling held SHALL be on disk until
the chat has it. When it comes due while the chat is busy it SHALL join the
chat's line, however long the turn lasts: no count of tries drops it. While a
turn is open on the chat (a stream, or the turn ledger) it SHALL NOT be posted:
the end of the turn is the signal, a timer only looks again, and the held
messages of one chat are sent one at a time. A goal
nudge, a command and an answer to a question, which no other turn may carry,
SHALL wait for the chat with no limit. A message to a sub-agent held by the pause
SHALL wait while the child is busy, and a refusal that will not end by itself
SHALL be told to the parent with the words.

A message with words that the project pause holds SHALL have its row in the chat
from the moment it is held, shown with the reason (project paused), and
`read_chat_messages` SHALL say the same. It SHALL stay in the chat's line: the
next turn a person opens SHALL carry it with their message, once, and when the
project goes on it SHALL NOT start a second turn. A turn that asks for another
model or provider, or one that a person writes while a turn is already running,
MAY leave it to a later turn. A goal nudge, a resumed turn and a command held by
the pause get no row and are carried by no other turn.

A waiting message sent again that meets the machine ceiling SHALL stay in the
chat's line while the ceiling holds it, so that one turn still takes them all.
Once a turn carries it, `GET /api/chat/steer` SHALL say `taken` with its row,
also when that turn is the message's own: its sender waits on that answer.

#### Scenario: a held message starts its own turn
- **GIVEN** a message answered 202 because the machine was full
- **WHEN** a place frees and it starts a turn
- **THEN** its status is `taken`, with the id of its row, and no longer `pending`

#### Scenario: a person writes in a chat the pause holds a message for
- **GIVEN** an agent's message held by the paused project of a chat
- **WHEN** a person writes in that chat
- **THEN** their turn reads both, the chat holds one row each, and the held message is not sent again

#### Scenario: a held message is visible across a restart
- **GIVEN** a message held by the project pause
- **WHEN** the server is started again and a person writes in the chat
- **THEN** their turn reads it on the row already written

#### Scenario: a full machine when the chat gets free
- **GIVEN** five messages waiting on a busy chat and no place under the machine ceiling
- **WHEN** the chat's turn ends and, later, a place frees
- **THEN** one turn starts, with the five in order of arrival, each once

#### Scenario: a held message meets a chat busy for long
- **GIVEN** a message held by the project pause or by the machine ceiling
- **WHEN** it comes due while its chat runs a turn longer than thirty seconds
- **THEN** it is delivered at the turn's end, once, from whoever sent it

#### Scenario: many held messages and a turn that lasts
- **GIVEN** twenty-two held messages of one chat
- **WHEN** they come due while a turn is open
- **THEN** none is posted until the turn ends, and then one at a time

#### Scenario: a steer the engine cannot take
- **GIVEN** a steered message to send again and an engine that is not there
- **WHEN** no turn is open on the chat
- **THEN** the tries are spaced by the timer, a few in ten seconds

#### Scenario: the server dies after a held answer
- **GIVEN** a message answered `202` with `project_paused`
- **WHEN** the server is killed and started again, and the project goes on
- **THEN** the chat holds the message once

A message answered with 202 SHALL be on disk before the answer, a message
steered into the running turn until the model reads it: when the disk does not
take it the answer is a 503 (`waiting_not_saved`) and nothing is said to be
taken. A message that gets no key from its sender SHALL get one before its copy
is written. A 5xx, an engine that is not there or a route that throws say nothing
about the message: it SHALL be tried again, at a slower pace, with no limit.
After five other refusals its status SHALL say it failed and the copy SHALL stay
for the chat's next turn. The note on what a message mentions SHALL be worked
out for each message with its own author, before messages are merged.

#### Scenario: a paused message with no key and a killed server
- **GIVEN** a message with no `clientMessageId` held by the project pause
- **WHEN** the server is killed after its turn has started, and started again
- **THEN** the chat holds the message once

#### Scenario: a steered message and a killed server
- **GIVEN** a message answered `202` as steered and not read yet
- **WHEN** the server is killed and started again
- **THEN** it is sent in a turn of its own, once

#### Scenario: the engine is away for more than a minute
- **WHEN** a held message cannot be taken for longer than the quick tries last
- **THEN** it is delivered when the engine is back

#### Scenario: the disk refuses the line
- **WHEN** a message for a busy chat cannot be written
- **THEN** the answer is 503 and not 202

A restart of the server alone leaves the agent CLI alive with what it was given.
A message written to its stdin SHALL be kept with the uuid it was written under:
the server that adopts the turn SHALL read `command_lifecycle` under it, in the
replayed stretch too, and on `started` SHALL write its row and drop the copy. At
the turn's end it SHALL take back what is left (`cancel_async_message`) and only
then send it. The saved line SHALL be sent once the server knows which turns
survived, never over one of them. The row of a waiting message and its link with
the line SHALL be one write.

#### Scenario: the CLI reads a steered message after the server is back
- **GIVEN** a message steered into a turn and lying in the CLI's queue
- **WHEN** the server alone is killed, started again, and the CLI then reads it
- **THEN** it reaches the model once and the chat holds one row

#### Scenario: the CLI never reads it
- **GIVEN** the same message, not read when the adopted turn ends
- **THEN** it is taken back from the CLI and sent in a turn of its own, once

#### Scenario: a saved message behind a surviving turn
- **GIVEN** a message waiting for a chat whose turn survives the restart
- **WHEN** the server is back, its bridge slow to answer
- **THEN** no turn starts for it until the surviving one ends
