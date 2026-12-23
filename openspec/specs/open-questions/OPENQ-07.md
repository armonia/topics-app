### Requirement: OPENQ-07 - An answer to an open question reads as question and choice, without its id

The system SHALL send the agent the answer to an open question in a fixed wording that names the question and its short id, and SHALL show the person that same message as «question → choice», without the id and without the wording meant for the agent, in every state: waiting in the queue, being sent, stored, after a reload, and joined with other messages in one send. The question SHALL be dimmed and take two lines at most, whole on hover and on a tap; the answer SHALL never be cut. The arrow between them SHALL show only when the answer sits on the question's line, not when it goes under it. Correcting a waiting or a sent answer SHALL edit the answer alone and keep the wording for the agent. Every other place that shows the text of a message (previews, search, copy, quote, export, pinned messages, unsent notice, prompt history, chat title, checkpoint label) SHALL read it the same way.

#### Scenario: The thread shows question and choice

- **GIVEN** an open question «Which database?»
- **WHEN** the person answers «Postgres» from the deck
- **THEN** the agent receives the message with the id, and the thread shows one line «Which database? → Postgres» with no id

#### Scenario: The answer waits in the queue

- **GIVEN** a turn in flight and an answer to a question of more than 200 characters
- **WHEN** the answer waits, is corrected on two lines, is sent and the page is reloaded
- **THEN** it has the same shape and size in every state, only the answer was editable, and the agent receives the corrected answer with the id
