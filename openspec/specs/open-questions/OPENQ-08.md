### Requirement: OPENQ-08 - A newer list on the socket is never overwritten by an older read

The system SHALL keep, for each chat, the open questions of the latest `open-questions:updated` frame over any list read before that frame arrived, both in the chat's strip and in the bell, so that a question the agent withdrew while the first read was in flight disappears without a reload.

#### Scenario: The withdrawal beats the first read

- **GIVEN** an open question and a chat whose first read of the list is still in flight
- **WHEN** the agent withdraws the question and the read answers afterwards with the old list
- **THEN** the chat's strip and the bell stay empty
