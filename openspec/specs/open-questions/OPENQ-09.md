### Requirement: OPENQ-09 - An open question closes with the arrival of its answer

The system SHALL close an open question when the server stores the message that answers it, in the same step and with no further request from the client, and SHALL announce the new list to every window. An answer the server has not stored SHALL leave the question open; while it waits in a window's queue behind a running turn, that window SHALL hide the question from the deck and from the bell, and SHALL show it again if the message is taken back. The answer to an open question SHALL never be delivered as the answer to a question that stops the agent. An agent SHALL be able to withdraw a question by the short id its chat shows.

#### Scenario: The turn started by the answer never ends

- **GIVEN** an open question
- **WHEN** the person answers it and the turn that starts runs for hours, through a restart of the server or a reload of the page
- **THEN** the question is closed since the answer was stored, and it does not come back

#### Scenario: An answer that never left

- **GIVEN** an open question answered while the agent works
- **WHEN** the person removes the queued message before it is sent
- **THEN** the question is on the deck again

#### Scenario: Answered while the agent is working

- **GIVEN** an open question and a turn in flight
- **WHEN** the person answers and the window queues the message behind that turn
- **THEN** the question stays open on the server until the message is stored, and once the turn ends the message is in the chat, it reaches the agent and the question closes

#### Scenario: Answered as a steer into the running turn

- **GIVEN** an open question and a turn that takes steered messages
- **WHEN** the person answers with a steer
- **THEN** the question closes only when the answer is stored: when the turn takes it, or, if it never does, when it goes as a turn of its own
