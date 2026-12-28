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
does not send them again. The resume of a turn cut by a restart SHALL send the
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
