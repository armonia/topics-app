### Requirement: OPENQ-11 - A free answer being written is never lost

The system SHALL keep the text of the «Other» field of an open question, saved on every change under the question's id, across reloads, restarts and changes of chat. It SHALL remove it only when the server has confirmed the send; a failed send SHALL leave the text in the field. The same question shown in two places SHALL show the same text, and a question answered or withdrawn SHALL leave no draft behind.

#### Scenario: A restart in the middle of an answer

- **GIVEN** an open question with half a free answer typed
- **WHEN** the page is reloaded, or the person changes chat and comes back
- **THEN** the field holds the same text

#### Scenario: The send fails, then succeeds

- **GIVEN** a free answer in the field
- **WHEN** the send fails, and later one is confirmed
- **THEN** the text stays after the failure and is gone after the confirmation

#### Scenario: The question is withdrawn

- **GIVEN** a draft under an open question
- **WHEN** the agent withdraws the question
- **THEN** the draft is removed
