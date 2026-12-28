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

#### Scenario: ten messages on a busy chat
- **GIVEN** a chat with a turn running
- **WHEN** ten messages arrive with `deliverWhenIdle: true`
- **THEN** when it ends one turn starts, with ten user rows and one request to the model

#### Scenario: the same message sent again
- **GIVEN** a message waiting for its turn
- **WHEN** it is sent again under the same key
- **THEN** the answer is 202 with the same id
