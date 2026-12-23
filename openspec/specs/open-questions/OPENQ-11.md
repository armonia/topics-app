### Requirement: OPENQ-11 - What a report says it waits for is pinned above its chat

At the end of every turn that ended on its own, the system SHALL compare the end of the agent's report with the questions pinned above that chat. A decision line («(…, to decide): question (recommended: yes)», in English or Italian) SHALL be pinned as an open question with its options and the agent's pick, unless the agent pinned a question of its own in that turn. The question pinned this way SHALL be replaced by a newer decision line or by a question the agent pins, and SHALL be withdrawn when a turn started by the person's own words ends without waiting any more; a machine's turn that does not name it SHALL leave it. When the report waits for the person's choice in any other form and nothing is pinned, the system SHALL ask the agent, once and under the brakes of HOOKS-04, to pin it. Cards, sub-agent chats and channel chats SHALL be left out.

#### Scenario: The wait written only in the report

- **GIVEN** a chat with no open question
- **WHEN** a turn ends with «Next move (fix, to decide): do I fix the 15 tests? (recommended: yes)»
- **THEN** that question is pinned above the chat and in the bell, with «Yes» recommended and «No»

#### Scenario: The person answers in their own words

- **GIVEN** a question pinned from a report
- **WHEN** the person writes «go ahead» in the composer and the turn ends without waiting for them
- **THEN** the question is no longer pinned

#### Scenario: A wait with no readable question

- **GIVEN** a chat with no open question
- **WHEN** a turn ends with «waiting for your answer»
- **THEN** the agent gets one marked message asking it to pin the question, and is not asked again if that turn ends the same way
