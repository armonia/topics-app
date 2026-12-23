### Requirement: OPENQ-07 - An answer to an open question reads as question and choice, without its id

The system SHALL send the agent the answer to an open question in a fixed wording that names the question and its short id, and SHALL show the person that same message in the thread as one line «question → choice», without the id and without the wording meant for the agent.

#### Scenario: The thread shows question and choice

- **GIVEN** an open question «Which database?»
- **WHEN** the person answers «Postgres» from the deck
- **THEN** the agent receives the message with the id, and the thread shows one line «Which database? → Postgres» with no id
