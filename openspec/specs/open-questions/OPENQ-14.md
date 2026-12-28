### Requirement: OPENQ-14 - What a report says it waits for is pinned above its chat

The system SHALL compare, at the end of every turn that ended on its own, the end of the agent's report with the questions pinned above the chat. A decision line (a parenthesis ending in one of the configured markers, then the question, optionally with `recommended: yes|no`) SHALL be pinned with its options and pick, unless the agent pinned a question of its own during that turn. A pinned line SHALL be replaced by a newer line or by the agent's own question, and SHALL be withdrawn when a turn started by the person ends without waiting for anything; a turn started by the machine SHALL leave it. A wait written in any other form with nothing pinned SHALL make the server ask the agent once to pin it, where a turn-end hook can continue the turn. Card chats, sub-agent chats and channel chats SHALL be left out. The markers SHALL be a setting with a default. A sentence already answered in the chat SHALL NOT be pinned again. After a restart the server SHALL pin the waits of saved reports that never got their question.

#### Scenario: A wait written only in the report

- **GIVEN** a turn whose report ends with a decision line and no pinned question
- **WHEN** the turn ends, with or without a client connected
- **THEN** the question is pinned with its options, and it goes away when a later report of a person-started turn no longer waits

#### Scenario: The agent already asked

- **GIVEN** a turn in which the agent pinned the question with its tool
- **WHEN** the report repeats it as a decision line
- **THEN** there is one question, the agent's

#### Scenario: Answered, then restarted

- **GIVEN** a question pinned from a report and answered
- **WHEN** the server restarts, or the same sentence is written again
- **THEN** the question does not come back
